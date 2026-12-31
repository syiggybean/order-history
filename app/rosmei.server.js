import { runBulkQuery } from "./bulk.server";
import { TIME_ZONE, errorMessage } from "./preorders.server";

// ---------------------------------------------------------------------------
// Rosmei report (Reporting → Rosmei): for a chosen date and time range, the
// units sold of every variant of the active Rosmei listings, with each
// variant's on hand and available now (all locations added together).
//
//   listings   ← products whose vendor is "Rosmei" (or the vendor typed on
//                the page) and whose status is Active, read in one bulk scan
//   units      ← every order placed in the range (store time), minus test
//                orders: Orders = units as ordered; Refunds = units refunded,
//                removed or cancelled since; Units sold = Orders − Refunds
//                (what's still on the orders)
//   on hand / available ← Shopify's inventory now
//
// It runs in the background (two Shopify scans); the page asks how it's doing.
// ---------------------------------------------------------------------------

export class RosmeiError extends Error {}

export const DEFAULT_VENDOR = "Rosmei";

// "2026-12-01T09:30" in store time → Date (UTC)
export function storeTimeToUtc(local, tz = TIME_ZONE) {
  const m = String(local ?? "").match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/);
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00"] = m;
  const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi);
  // The zone's offset at that moment (twice, for the hour around a clock change)
  const offset = (t) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
        .formatToParts(new Date(t))
        .map((x) => [x.type, x.value]),
    );
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - t;
  };
  let t = asUtc - offset(asUtc);
  t = asUtc - offset(t);
  return new Date(t);
}

const VARIANTS = `{
  productVariants {
    edges {
      node {
        id
        title
        sku
        inventoryItem {
          tracked
          inventoryLevels {
            edges {
              node {
                location { name }
                quantities(names: ["on_hand", "available"]) { name quantity }
              }
            }
          }
        }
        product { id title handle vendor status }
      }
    }
  }
}`;

const ordersQuery = (fromIso, toIso) => `{
  orders(query: "created_at:>='${fromIso}' AND created_at:<'${toIso}'") {
    edges {
      node {
        id
        test
        cancelledAt
        lineItems {
          edges {
            node {
              quantity
              currentQuantity
              variant { id }
              product { id }
            }
          }
        }
      }
    }
  }
}`;

const jobs = new Map(); // shop -> job (the latest)

export const rosmeiStatus = (shop) => jobs.get(shop) ?? null;

export function startRosmei(shop, admin, { from, to, vendor }) {
  const cur = jobs.get(shop);
  if (cur?.state === "running") throw new RosmeiError("A Rosmei report is already being made. It'll be ready in a moment.");
  const start = storeTimeToUtc(from);
  const end = storeTimeToUtc(to);
  if (!start || !end) throw new RosmeiError("Choose a start and an end date.");
  if (end <= start) throw new RosmeiError("The end has to be after the start.");
  const v = String(vendor ?? "").trim() || DEFAULT_VENDOR;
  const job = { state: "running", step: "Starting", from, to, vendor: v, startedAt: new Date().toISOString(), rows: null, error: null };
  jobs.set(shop, job);
  buildRosmei(admin, { start, end, vendor: v }, (s) => (job.step = s))
    .then((r) => Object.assign(job, { state: "done", step: "Done", finishedAt: new Date().toISOString(), ...r }))
    .catch((e) => {
      job.state = "failed";
      job.error = errorMessage(e);
      console.error(`[rosmei] ${shop}:`, job.error);
    });
  return job;
}

export async function buildRosmei(admin, { start, end, vendor }, step = () => {}) {
  const want = vendor.trim().toLowerCase();
  // 1. The active listings and their stock
  step(`Reading ${vendor} listings and stock from Shopify`);
  const lines = await runBulkQuery(admin, VARIANTS, { label: "Listings read", onProgress: step });
  const rows = new Map(); // variant id -> row
  const products = new Set();
  for (const v of lines) {
    if (v.__parentId) continue;
    const p = v.product;
    if (!p?.id || String(p.vendor ?? "").trim().toLowerCase() !== want || String(p.status).toUpperCase() !== "ACTIVE") continue;
    products.add(p.id);
    rows.set(v.id, {
      variantId: v.id,
      productId: p.id,
      product: p.title,
      handle: p.handle ?? null,
      variant: v.title === "Default Title" ? null : v.title,
      sku: v.sku || null,
      tracked: v.inventoryItem?.tracked !== false,
      ordered: 0,
      refunded: 0,
      sold: 0,
      onHand: 0,
      available: 0,
      locations: [],
    });
  }
  for (const l of lines) {
    if (!l.__parentId || !Array.isArray(l.quantities)) continue;
    const row = rows.get(l.__parentId);
    if (!row) continue;
    const q = (name) => Number(l.quantities.find((x) => x.name === name)?.quantity ?? 0) || 0;
    row.onHand += q("on_hand");
    row.available += q("available");
    row.locations.push({ name: l.location?.name ?? "Location", onHand: q("on_hand"), available: q("available") });
  }
  if (!rows.size) return { rows: [], products: 0, orders: 0, note: `No active listings with the vendor "${vendor}" were found.` };

  // 2. Orders placed in the range
  step("Reading orders from Shopify");
  const olines = await runBulkQuery(admin, ordersQuery(start.toISOString(), end.toISOString()), { label: "Orders read", onProgress: step });
  const orders = new Map(); // order id -> { test, cancelled }
  for (const o of olines) if (!o.__parentId) orders.set(o.id, { test: Boolean(o.test), cancelled: Boolean(o.cancelledAt) });
  const withRosmei = new Set();
  for (const li of olines) {
    if (!li.__parentId || li.quantity == null) continue;
    const o = orders.get(li.__parentId);
    if (!o || o.test) continue;
    const row = li.variant?.id ? rows.get(li.variant.id) : null;
    if (!row) continue;
    const ordered = Number(li.quantity) || 0;
    const kept = o.cancelled ? 0 : Math.min(ordered, Math.max(0, Number(li.currentQuantity ?? li.quantity) || 0));
    row.ordered += ordered;
    row.sold += kept;
    row.refunded += ordered - kept;
    withRosmei.add(li.__parentId);
  }
  const list = [...rows.values()].sort((a, b) => a.product.localeCompare(b.product) || String(a.variant ?? "").localeCompare(String(b.variant ?? ""), undefined, { numeric: true }));
  return { rows: list, products: products.size, orders: withRosmei.size, ordersScanned: orders.size };
}
