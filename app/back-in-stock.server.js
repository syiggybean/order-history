// "Email me when available": sign-ups on sold-out products, and the one email
// when the item is back.
//
// Customers sign up on the product page (the "Back in stock" theme embed shows
// the form whenever the chosen variant is sold out). Each sign-up waits for
// that variant (or any variant, without one) to be buyable again with at least
// the "back in stock" minimum on hand (Wishlists settings), then gets one email
// through the usual email queue (tracked, with an unsubscribe link). Pre-orders
// are separate: their countdown block has its own sign-up.
//
// Checked when Shopify reports stock moving (inventory webhook, gathered for a
// few seconds) and every 30 minutes as a backstop.
import db from "./db.server";
import { unauthenticated } from "./shopify.server";
import { errorMessage, gql } from "./preorders.server";
import { RESTOCK_KIND, RESTOCK_SIGNUP_KIND, createCampaign, storeUrl } from "./preorder-notify.server";

const PENDING = { wantsRestock: true, restockNotifiedAt: null, unsubscribedAt: null, purchasedAt: null };

const ITEMS = `#graphql
  query RestockItems($ids: [ID!]!) {
    nodes(ids: $ids) { ... on InventoryItem { id variant { id product { id } } } }
  }`;
const PRODUCTS = `#graphql
  query RestockProducts($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product {
        id title handle status
        featuredMedia { preview { image { url(transform: { maxWidth: 600 }) } } }
        variants(first: 100) { nodes { id title availableForSale inventoryQuantity inventoryItem { tracked } } }
      }
    }
  }`;

async function settingsOf(shop) {
  const s = await db.wishlistSettings.findUnique({ where: { shop } });
  return { on: s ? s.restockSignups !== false : true, minStock: s?.minStock ?? 1 };
}

// Pure: is this variant back (buyable, with enough on hand when tracked)?
export function variantBack(v, minStock = 1) {
  if (!v?.availableForSale) return false;
  if (v.inventoryItem?.tracked === false) return true;
  return Number(v.inventoryQuantity ?? 0) >= Math.max(1, minStock);
}

// Looks at products with people waiting and emails the ones whose item is back
export async function checkProducts(shop, admin, productIds) {
  const ids = [...new Set(productIds)].filter(Boolean);
  if (!ids.length) return { emailed: 0, products: [] };
  const { on, minStock } = await settingsOf(shop);
  if (!on) return { emailed: 0, products: [] };
  let emailed = 0;
  const products = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const waiting = await db.notifySubscriber.findMany({ where: { shop, productId: { in: chunk }, ...PENDING } });
    if (!waiting.length) continue;
    const data = await gql(admin, PRODUCTS, { ids: [...new Set(waiting.map((w) => w.productId))] });
    for (const p of data?.nodes ?? []) {
      if (!p?.id || p.status !== "ACTIVE") continue;
      const variants = p.variants?.nodes ?? [];
      const back = new Set(variants.filter((v) => variantBack(v, minStock)).map((v) => v.id));
      if (!back.size) continue;
      const ready = waiting.filter((w) => w.productId === p.id && (w.restockVariantId ? back.has(w.restockVariantId) : true));
      if (!ready.length) continue;
      // Claim them first: overlapping checks can't email anyone twice
      const claimed = [];
      for (const w of ready) {
        const r = await db.notifySubscriber.updateMany({ where: { id: w.id, ...PENDING }, data: { restockNotifiedAt: new Date() } });
        if (r.count) claimed.push(w);
      }
      if (!claimed.length) continue;
      // Someone who just got the wishlist "back in stock" email for it doesn't need a second one
      const recent = await db.emailSend.findMany({
        where: { shop, productId: p.id, kind: RESTOCK_KIND, email: { in: claimed.map((w) => w.email) }, createdAt: { gte: new Date(Date.now() - 86400000) } },
        select: { email: true },
      });
      const skip = new Set(recent.map((r) => r.email));
      const send = claimed.filter((w) => !skip.has(w.email));
      if (!send.length) continue;
      const base = (await storeUrl(shop, admin)).replace(/\/$/, "");
      // One email per variant group, linking straight to that variant
      const groups = new Map();
      for (const w of send) {
        const key = w.restockVariantId ?? "";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(w.email);
      }
      for (const [variantId, emails] of groups) {
        const v = variants.find((x) => x.id === variantId);
        const title = v && v.title !== "Default Title" ? `${p.title} – ${v.title}` : p.title;
        await createCampaign(shop, {
          productId: p.id,
          kind: RESTOCK_SIGNUP_KIND,
          dedupeKey: `restock-signup:${p.id}:${variantId || "any"}:${Date.now()}`,
          product: { title, imageUrl: p.featuredMedia?.preview?.image?.url ?? null },
          productUrl: `${base}/products/${p.handle}${variantId ? `?variant=${variantId.split("/").pop()}` : ""}`,
          onlyEmails: emails,
        });
        emailed += emails.length;
      }
      products.push(p.id);
    }
  }
  return { emailed, products };
}

// Inventory items that moved → their products, if anyone is waiting on them
export async function checkInventoryItems(shop, inventoryItemIds, admin = null) {
  const any = await db.notifySubscriber.findFirst({ where: { shop, ...PENDING }, select: { id: true } });
  if (!any || !inventoryItemIds.length) return { emailed: 0 };
  admin = admin ?? (await unauthenticated.admin(shop)).admin;
  const productIds = new Set();
  for (let i = 0; i < inventoryItemIds.length; i += 100) {
    const d = await gql(admin, ITEMS, { ids: inventoryItemIds.slice(i, i + 100) });
    for (const n of d?.nodes ?? []) if (n?.variant?.product?.id) productIds.add(n.variant.product.id);
  }
  return checkProducts(shop, admin, [...productIds]);
}

const pending = new Map(); // shop -> Set(inventory item gid)
const timers = new Map();
export function restockStockMoved(shop, inventoryItemId, ms = 15000) {
  if (!inventoryItemId) return;
  const id = String(inventoryItemId).startsWith("gid://") ? String(inventoryItemId) : `gid://shopify/InventoryItem/${inventoryItemId}`;
  if (!pending.has(shop)) pending.set(shop, new Set());
  pending.get(shop).add(id);
  if (timers.has(shop)) return;
  timers.set(
    shop,
    setTimeout(() => {
      timers.delete(shop);
      const items = [...(pending.get(shop) ?? [])];
      pending.delete(shop);
      checkInventoryItems(shop, items).catch((e) => console.error("[restock] stock check:", errorMessage(e)));
    }, ms),
  );
}

// Every product someone is waiting on (the backstop)
export async function sweep(shop, admin = null) {
  const rows = await db.notifySubscriber.findMany({ where: { shop, ...PENDING }, distinct: ["productId"], select: { productId: true }, take: 500 });
  if (!rows.length) return { emailed: 0 };
  admin = admin ?? (await unauthenticated.admin(shop)).admin;
  return checkProducts(shop, admin, rows.map((r) => r.productId));
}

// For the Wishlists page: who's waiting on what
export async function restockSignupStats(shop, admin = null, { take = 15 } = {}) {
  const [waiting, sent, top] = await Promise.all([
    db.notifySubscriber.count({ where: { shop, ...PENDING } }),
    db.emailSend.count({ where: { shop, kind: RESTOCK_SIGNUP_KIND, status: "sent" } }),
    db.notifySubscriber.groupBy({ by: ["productId"], where: { shop, ...PENDING }, _count: { _all: true }, orderBy: { _count: { productId: "desc" } }, take }),
  ]);
  const ids = top.map((t) => t.productId);
  const known = ids.length ? await db.wishlistProduct.findMany({ where: { shop, productId: { in: ids } } }) : [];
  let titles = new Map(known.filter((k) => k.title).map((k) => [k.productId, { title: k.title, handle: k.handle, imageUrl: k.imageUrl }]));
  const missing = ids.filter((id) => !titles.has(id));
  if (missing.length && admin) {
    try {
      const d = await gql(admin, PRODUCTS, { ids: missing });
      for (const p of d?.nodes ?? []) if (p?.id) titles.set(p.id, { title: p.title, handle: p.handle, imageUrl: p.featuredMedia?.preview?.image?.url ?? null });
    } catch (e) {
      console.error("[restock] titles:", errorMessage(e));
    }
  }
  return {
    waiting,
    sent,
    top: top.map((t) => ({ productId: t.productId, count: t._count._all, ...(titles.get(t.productId) ?? { title: null, handle: null, imageUrl: null }) })),
  };
}

if (!globalThis.__restockSweep && process.env.NODE_ENV !== "test") {
  globalThis.__restockSweep = setInterval(async () => {
    try {
      const shops = await db.notifySubscriber.findMany({ where: PENDING, distinct: ["shop"], select: { shop: true } });
      for (const { shop } of shops) await sweep(shop).catch((e) => console.error(`[restock] sweep ${shop}:`, errorMessage(e)));
    } catch (e) {
      console.error("[restock] sweep:", errorMessage(e));
    }
  }, 30 * 60 * 1000);
}
