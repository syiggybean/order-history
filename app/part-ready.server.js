import db from "./db.server";
import { DEFAULT_RECIPIENTS, parseRecipients } from "./channel-alerts.server";
import { mailConfigured, mailFrom, sendNow } from "./mailer.server";
import { dayInStore, errorMessage } from "./preorders.server";
import { ShippingError, linesOf } from "./shipping.server";

// ---------------------------------------------------------------------------
// "Part can ship now": shipments waiting on a pre-order that also hold items
// in stock (shipping.server works these out as partReady). International
// orders end up like this because their rates are named the same in every
// shipping profile, so Shopify doesn't split them by profile.
//
// - Split: the in-stock items move into their own Shopify shipment, which then
//   shows on Ready to ship (the box planner's split, one box per part)
// - A daily email lists them for the chosen people
// ---------------------------------------------------------------------------

const json = (s, d) => {
  try {
    return s ? JSON.parse(s) : d;
  } catch {
    return d;
  }
};

export async function splitReadyPart(shop, admin, shipmentId, user) {
  const s = await db.shipment.findFirst({ where: { shop, id: Number(shipmentId) } });
  if (!s) throw new ShippingError("That shipment couldn't be found. Reload the page.");
  const ready = json(s.partReady, null);
  if (s.state !== "waiting" || !ready?.length) throw new ShippingError(`${s.orderName} has nothing that can ship on its own right now. Reload the page.`);
  const now = new Map(ready.map((r) => [String(r.foLineItemId), r.quantity]));
  const lines = linesOf(s);
  const box1 = [];
  const box2 = [];
  for (const l of lines) {
    const q = Math.min(now.get(String(l.foLineItemId)) ?? 0, l.quantity);
    if (q > 0) box1.push({ shipmentId: s.id, id: l.foLineItemId, quantity: q });
    if (l.quantity - q > 0) box2.push({ shipmentId: s.id, id: l.foLineItemId, quantity: l.quantity - q });
  }
  if (!box1.length || !box2.length) throw new ShippingError(`${s.orderName} has nothing to split. Reload the page.`);
  const { saveBoxes } = await import("./merge.server");
  const r = await saveBoxes(shop, admin, { customerId: s.customerId ?? "", boxes: [{ items: box1 }, { items: box2 }] }, user);
  return { orderName: s.orderName, items: ready.map((x) => `${x.quantity} × ${x.title}`), ...r };
}

// ---------------------------------------------------------------------------
// The daily email
// ---------------------------------------------------------------------------

export async function getPartReadySettings(shop) {
  return db.partReadySettings.upsert({ where: { shop }, create: { shop, recipients: DEFAULT_RECIPIENTS }, update: {} });
}

export const partReadyView = (s) => ({
  enabled: s.enabled,
  recipients: s.recipients,
  internationalOnly: s.internationalOnly,
  sendHour: s.sendHour,
  lastSentAt: s.lastSentAt?.toISOString() ?? null,
  lastError: s.lastError ?? null,
  mailReady: mailConfigured(),
});

export async function savePartReadySettings(shop, { enabled, recipients, internationalOnly, sendHour }) {
  const { list, bad } = parseRecipients(recipients);
  if (bad.length) throw new ShippingError(`Not an email address: ${bad.join(", ")}`);
  if (enabled && !list.length) throw new ShippingError("Add at least one email address, or turn the email off.");
  const hour = Math.round(Number(sendHour));
  await getPartReadySettings(shop);
  const s = await db.partReadySettings.update({
    where: { shop },
    data: { enabled: Boolean(enabled), recipients: list.join(", "), internationalOnly: Boolean(internationalOnly), sendHour: hour >= 0 && hour <= 23 ? hour : 8 },
  });
  return partReadyView(s);
}

const esc = (x) => String(x ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export async function partReadyList(shop, { internationalOnly = true } = {}) {
  const rows = await db.shipment.findMany({
    where: { shop, state: "waiting", partReady: { not: null }, ...(internationalOnly ? { NOT: { country: "US" } } : {}) },
    orderBy: { orderCreatedAt: "asc" },
    take: 500,
  });
  return rows.map((s) => ({
    id: s.id,
    orderId: s.orderId,
    orderName: s.orderName,
    customerName: s.customerName,
    country: s.country,
    orderCreatedAt: s.orderCreatedAt,
    ready: json(s.partReady, []),
    waiting: s.waitingReason,
  }));
}

export function composePartReady(shop, rows, appUrl = null) {
  const store = shop.replace(/\.myshopify\.com$/, "");
  const n = rows.length;
  const subject = n === 1 ? `${rows[0].orderName} is waiting on a pre-order but has items that can ship now` : `${n} orders waiting on pre-orders have items that can ship now`;
  const orderLink = (r) => `https://admin.shopify.com/store/${store}/orders/${String(r.orderId).split("/").pop()}`;
  const list = appUrl ?? `https://admin.shopify.com/store/${store}/apps`;
  const text = [
    `${n === 1 ? "This order is" : `These ${n} orders are`} waiting on a pre-order but also ${n === 1 ? "has" : "have"} items in stock that could ship now:`,
    "",
    ...rows.map((r) => `- ${r.orderName} · ${r.customerName ?? ""} · ${r.country ?? ""}\n  Can ship now: ${r.ready.map((x) => `${x.quantity} × ${x.title}`).join(", ")}\n  Waiting: ${r.waiting ?? ""}`),
    "",
    'In MonkeyBean: Shipping → Waiting → "Part can ship now", where Split sends the in-stock items on their own.',
  ].join("\n");
  const td = 'style="padding:6px 10px;border-bottom:1px solid #eee;vertical-align:top"';
  const html = `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.45;color:#1a1a1a">
<p>${n === 1 ? "This order is" : `These ${n} orders are`} waiting on a pre-order but also ${n === 1 ? "has" : "have"} items in stock that could ship now.</p>
<table style="border-collapse:collapse;font-size:14px">
<tr><th ${td} align="left">Order</th><th ${td} align="left">Ship to</th><th ${td} align="left">Can ship now</th><th ${td} align="left">Waiting on</th></tr>
${rows
  .map(
    (r) =>
      `<tr><td ${td}><a href="${esc(orderLink(r))}" style="color:#005bd3">${esc(r.orderName)}</a><br><span style="color:#666;font-size:12px">${esc(r.customerName ?? "")}</span></td><td ${td}>${esc(r.country ?? "")}</td><td ${td}>${r.ready.map((x) => `${esc(x.quantity)} × ${esc(x.title)}`).join("<br>")}</td><td ${td}>${esc(String(r.waiting ?? "").replace(/^Pre-order: /, ""))}</td></tr>`,
  )
  .join("\n")}
</table>
<p style="color:#555">In MonkeyBean: <a href="${esc(list)}" style="color:#005bd3">Shipping → Waiting → "Part can ship now"</a>. Split sends the in-stock items on their own; the rest keeps waiting.</p>
</div>`;
  return { subject, text, html };
}

// Once a day, at the chosen hour (store time); nothing is sent when there's nothing to say
export async function sendPartReady(shop, { now = new Date(), send = sendNow, force = false } = {}) {
  const s = await getPartReadySettings(shop);
  if (!s.enabled && !force) return { skipped: "off" };
  const day = dayInStore(now);
  const hour = Number(new Date(now).toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }));
  if (!force && (s.lastSentDay === day || hour < s.sendHour)) return { skipped: "not yet" };
  const { list } = parseRecipients(s.recipients);
  if (!list.length) return { skipped: "no recipients" };
  const rows = await partReadyList(shop, { internationalOnly: s.internationalOnly });
  if (!rows.length) {
    if (!force) await db.partReadySettings.update({ where: { shop }, data: { lastSentDay: day } });
    return { sent: 0 };
  }
  try {
    await send({ from: mailFrom("MonkeyBean"), to: list.join(", "), ...composePartReady(shop, rows) });
  } catch (e) {
    await db.partReadySettings.update({ where: { shop }, data: { lastError: errorMessage(e).slice(0, 500) } });
    return { error: errorMessage(e) };
  }
  await db.partReadySettings.update({ where: { shop }, data: { lastSentDay: force ? s.lastSentDay : day, lastSentAt: now, lastError: null } });
  return { sent: rows.length };
}

if (!globalThis.__partReadyTimer && process.env.NODE_ENV !== "test") {
  const tick = async () => {
    const sessions = await db.session.findMany({ where: { isOnline: false }, select: { shop: true } });
    for (const shop of new Set(sessions.map((x) => x.shop))) {
      if (String(shop).endsWith("::sandbox")) continue;
      await sendPartReady(shop).catch((e) => console.error(`[part ready] ${shop}:`, errorMessage(e)));
    }
  };
  globalThis.__partReadyTimer = setInterval(() => tick().catch(() => {}), 10 * 60 * 1000);
}
