import db from "./db.server";
import { gql } from "./preorders.server";
import { ShippingError, freebieLinesOf, isSandboxShop, kick, linesOf, logEvent, onAfterRun, onOrdersSynced, releaseHold, syncOrder } from "./shipping.server";

// ---------------------------------------------------------------------------
// Order Merge: open orders for the same customer and address shipped in one box.
//
// - The main order (left on the Order Merge tab) goes in whole; the person picks
//   which items of the other orders go with it.
// - The main shipment carries those items (mergedLines), so they're on its pick
//   list, packing slip and pack bench; the other orders stay out of batches
//   (mergedInto) until the box ships.
// - Its label is bought on the main order in Shopify as usual. When that order has
//   shipped, the app fulfills the chosen items of the other orders with the same
//   tracking number, and Shopify emails each customer.
// - Orders in Shopify stay separate (payments, refunds and reports untouched).
// ---------------------------------------------------------------------------

const json = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};
const itemKey = (l) => l.variantId ?? `title:${l.title}|${l.variantTitle ?? ""}`;

const ADDRESSES = `#graphql
  query ($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Order { id shippingAddress { address1 address2 city zip provinceCode countryCodeV2 formatted(withName: false, withCompany: true) } }
    }
  }`;

const norm = (t) => String(t ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Same place written two ways ("123 Main Street, Apt 4" / "123 main st #4", ZIP+4 or not)
// gives the same key
const WORDS = {
  street: "st", avenue: "ave", av: "ave", road: "rd", drive: "dr", boulevard: "blvd", lane: "ln", court: "ct", place: "pl", circle: "cir",
  highway: "hwy", parkway: "pkwy", terrace: "ter", square: "sq", trail: "trl", way: "wy",
  north: "n", south: "s", east: "e", west: "w", northeast: "ne", northwest: "nw", southeast: "se", southwest: "sw",
  apartment: "apt", unit: "apt", suite: "apt", ste: "apt", number: "apt", no: "apt", floor: "fl", building: "bldg",
};
const streetKey = (a) =>
  norm(`${a.address1 ?? ""} ${a.address2 ?? ""}`.replace(/#/g, " apt "))
    .split(" ")
    .map((w) => WORDS[w] ?? w)
    .filter((w, i, all) => !(w === "apt" && all[i + 1] === "apt"))
    .join(" ");
const addressKey = (a) =>
  a ? [streetKey(a), norm(a.city), String(a.zip ?? "").replace(/\s+/g, "").slice(0, 5).toLowerCase(), norm(a.provinceCode), norm(a.countryCodeV2)].join("|") : null;

const viewForMerge = (s) => ({
  id: s.id,
  orderId: s.orderId,
  orderName: s.orderName,
  orderNumber: s.orderId.split("/").pop(),
  orderCreatedAt: s.orderCreatedAt.toISOString(),
  part: s.partCount > 1 ? `${s.partIndex} of ${s.partCount}` : null,
  state: s.state,
  waitingReason: s.waitingReason,
  releaseDay: s.releaseDay ?? null,
  shippingMethod: s.shippingMethod,
  customerName: s.customerName,
  lines: linesOf(s).map((l) => ({
    id: l.foLineItemId,
    key: itemKey(l),
    title: l.title,
    variantTitle: l.variantTitle,
    sku: l.sku,
    imageUrl: l.imageUrl,
    quantity: l.quantity,
  })),
});

// Groups of open orders (ready, waiting, or in a batch but not packed yet) for
// the same customer and address, with at least one ready to ship. Oldest first.
// Order addresses for a few minutes, so opening the tab again doesn't ask
// Shopify again (an address changed in MonkeyBean clears its entry)
const ADDRESS_TTL = 10 * 60 * 1000;
const addressCache = new Map(); // order id -> { at, address }
export const forgetOrderAddress = (orderId) => addressCache.delete(orderId);

async function orderAddresses(admin, orderIds) {
  const out = new Map();
  const now = Date.now();
  const need = [];
  for (const id of orderIds) {
    const c = addressCache.get(id);
    if (c && now - c.at < ADDRESS_TTL) out.set(id, c.address);
    else need.push(id);
  }
  const chunks = [];
  for (let i = 0; i < need.length; i += 100) chunks.push(need.slice(i, i + 100));
  // The chunks at the same time, not one after another
  const results = await Promise.all(chunks.map((ids) => gql(admin, ADDRESSES, { ids })));
  for (const data of results)
    for (const n of data?.nodes ?? [])
      if (n?.id) {
        out.set(n.id, n.shippingAddress ?? null);
        if (n.shippingAddress) addressCache.set(n.id, { at: now, address: n.shippingAddress });
      }
  if (addressCache.size > 20000) for (const [k, v] of addressCache) if (now - v.at >= ADDRESS_TTL) addressCache.delete(k);
  return out;
}

export async function mergeCandidates(shop, admin, { limit = 60 } = {}) {
  const t0 = Date.now();
  const replannable = (await db.batch.findMany({ where: { shop, status: { in: REPLAN_BATCH } }, select: { id: true } })).map((b) => b.id);
  const where = {
    shop,
    mergeGroupId: null,
    customerId: { not: null },
    OR: [{ state: { in: ["waiting", "ready"] }, batchId: null }, ...(replannable.length ? [{ state: "batched", batchId: { in: replannable } }] : [])],
  };
  // First just who and which orders (light), then the full rows of the customers shown
  const light = await db.shipment.findMany({ where, select: { id: true, customerId: true, orderId: true, state: true }, orderBy: [{ orderCreatedAt: "asc" }, { id: "asc" }], take: 20000 });
  const byCustomer = new Map();
  for (const s of light) byCustomer.set(s.customerId, [...(byCustomer.get(s.customerId) ?? []), s]);
  const chosen = [...byCustomer.values()]
    .filter((g) => new Set(g.map((s) => s.orderId)).size > 1 && g.some((s) => s.state === "ready" || s.state === "batched"))
    .slice(0, limit);
  const full = chosen.length ? await db.shipment.findMany({ where: { id: { in: chosen.flat().map((s) => s.id) } }, orderBy: [{ orderCreatedAt: "asc" }, { id: "asc" }] }) : [];
  const byId = new Map(full.map((s) => [s.id, s]));
  const groups = chosen.map((g) => g.map((s) => byId.get(s.id)).filter(Boolean));
  const t1 = Date.now();

  // Their addresses (needs Shopify's customer data access; without it, by customer only)
  const orderIds = [...new Set(groups.flat().map((s) => s.orderId))];
  let addr = new Map();
  let addressesChecked = true;
  try {
    if (isSandboxShop(shop)) throw new Error("sandbox");
    addr = await orderAddresses(admin, orderIds);
    // No addresses at all back: Shopify isn't sharing them (customer data access)
    if (orderIds.length && !addr.size) addressesChecked = false;
  } catch {
    addressesChecked = false;
  }
  const t2 = Date.now();
  if (t2 - t0 > 1500) console.log(`[merge] ${shop}: combine list took ${t2 - t0}ms (database ${t1 - t0}ms for ${light.length} shipments, Shopify addresses ${t2 - t1}ms for ${orderIds.length} orders)`);
  const out = [];
  for (const g of groups) {
    const byAddress = new Map();
    for (const s of g) {
      const a = addr.get(s.orderId) ?? null;
      const k = addressesChecked ? addressKey(a) ?? `none:${s.orderId}` : "unchecked";
      const x = byAddress.get(k) ?? { address: a?.formatted ?? null, shipments: [] };
      x.shipments.push(s);
      byAddress.set(k, x);
    }
    for (const [k, x] of byAddress) {
      if (new Set(x.shipments.map((s) => s.orderId)).size < 2 || !x.shipments.some((s) => s.state === "ready" || s.state === "batched")) continue;
      out.push({
        customerId: g[0].customerId,
        key: `${g[0].customerId}|${k}`,
        customerName: x.shipments[0].customerName,
        address: x.address,
        shipments: x.shipments.map(viewForMerge),
      });
    }
  }
  return { groups: out, addressesChecked };
}

// Merges that haven't shipped yet (and recent ones), for the tab
export async function listMerges(shop) {
  const rows = await db.mergeGroup.findMany({ where: { shop, status: { in: ["open", "shipped", "cancelled"] } }, orderBy: { id: "desc" }, take: 50 });
  const mains = await db.shipment.findMany({ where: { id: { in: rows.map((r) => r.mainShipmentId) } }, select: { id: true, state: true, batchId: true, orderId: true } });
  const byId = new Map(mains.map((m) => [m.id, m]));
  return rows.map((g) => {
    const m = byId.get(g.mainShipmentId);
    return {
      id: g.id,
      status: g.status,
      mainOrderName: g.mainOrderName,
      mainOrderId: m?.orderId ?? null,
      mainState: m?.state ?? null,
      batchId: m?.batchId ?? null,
      method: g.method,
      error: g.error,
      createdBy: g.createdBy,
      createdAt: g.createdAt.toISOString(),
      shippedAt: g.shippedAt?.toISOString() ?? null,
      riders: json(g.riders, []).map((r) => ({ orderName: r.orderName, items: r.lines.reduce((n, l) => n + l.quantity, 0), done: Boolean(r.done), lines: r.lines.map((l) => ({ title: l.title, variantTitle: l.variantTitle, quantity: l.quantity })) })),
      canUndo: g.status === "open" && Boolean(m) && (m.state === "ready" || m.state === "waiting" || m.state === "batched"),
    };
  });
}

// main: the shipment that goes in whole (must be ready, not in a batch).
// riders: [{ shipmentId, lineIds: [fulfillment order line item ids] }]. method: the box's shipping method.
export async function createMerge(shop, { mainShipmentId, riders, method = null }, user) {
  const main = await db.shipment.findFirst({ where: { shop, id: Number(mainShipmentId) } });
  if (!main) throw new ShippingError("That order couldn't be found. Refresh the page.");
  if (main.state !== "ready" || main.batchId) throw new ShippingError(`${main.orderName} has to be ready to ship and not in a batch yet to be the main order.`);
  if (main.mergeGroupId) throw new ShippingError(`${main.orderName} is already in a merge.`);
  const chosen = (riders ?? []).filter((r) => r?.lineIds?.length);
  if (!chosen.length) throw new ShippingError("Tick at least one item from another order to put in the box.");
  const riderRows = [];
  for (const r of chosen) {
    const s = await db.shipment.findFirst({ where: { shop, id: Number(r.shipmentId) } });
    if (!s || !["waiting", "ready"].includes(s.state) || s.batchId) throw new ShippingError(`${s?.orderName ?? "An order"} is no longer open and unbatched. Refresh the page.`);
    if (s.mergeGroupId) throw new ShippingError(`${s.orderName} is already in a merge.`);
    if (s.id === main.id || s.orderId === main.orderId) throw new ShippingError("Pick items from other orders.");
    if (!s.customerId || s.customerId !== main.customerId) throw new ShippingError(`${s.orderName} is for a different customer.`);
    const want = new Set(r.lineIds.map(String));
    const lines = linesOf(s).filter((l) => want.has(String(l.foLineItemId)));
    if (lines.length !== want.size) throw new ShippingError(`Some items of ${s.orderName} changed. Refresh the page.`);
    riderRows.push({ s, lines });
  }
  // Riders' free gifts go in the shared box too
  const mergedLines = riderRows.flatMap(({ s, lines }) => [...lines, ...freebieLinesOf(s)].map((l) => ({ ...l, fromOrderName: s.orderName, fromShipmentId: s.id })));
  const ridersJson = riderRows.map(({ s, lines }) => ({ shipmentId: s.id, orderId: s.orderId, orderName: s.orderName, fulfillmentOrderId: s.fulfillmentOrderId, lines, done: false }));
  const group = await db.mergeGroup.create({
    data: { shop, mainShipmentId: main.id, mainOrderName: main.orderName, method: method ? String(method).slice(0, 120) : null, riders: JSON.stringify(ridersJson), createdBy: user?.name ?? null },
  });
  // Claim them (if someone else got there first, undo)
  const m = await db.shipment.updateMany({
    where: { id: main.id, state: "ready", batchId: null, mergeGroupId: null },
    data: { mergeGroupId: group.id, mergedLines: JSON.stringify(mergedLines), mergeMethod: group.method },
  });
  const r = await db.shipment.updateMany({
    where: { id: { in: riderRows.map(({ s }) => s.id) }, state: { in: ["waiting", "ready"] }, batchId: null, mergeGroupId: null },
    data: { mergeGroupId: group.id, mergedInto: main.orderName },
  });
  if (!m.count || r.count !== riderRows.length) {
    await db.shipment.updateMany({ where: { mergeGroupId: group.id }, data: { mergeGroupId: null, mergedLines: null, mergedInto: null, mergeMethod: null } });
    await db.mergeGroup.update({ where: { id: group.id }, data: { status: "undone", error: "Changed while merging" } });
    throw new ShippingError("One of these orders changed a moment ago. Refresh and try again.");
  }
  const items = mergedLines.reduce((n, l) => n + l.quantity, 0);
  await logEvent(shop, {
    shipmentId: main.id,
    orderName: main.orderName,
    type: "orders_merged",
    detail: `${main.orderName} ships with ${items} item${items === 1 ? "" : "s"} from ${riderRows.map(({ s }) => s.orderName).join(", ")}${group.method ? ` · ${group.method}` : ""}`,
    user,
  });
  return { id: group.id, mainOrderName: main.orderName, items };
}

// Undo a merge before its box is packed
export async function undoMerge(shop, groupId, user) {
  const g = await db.mergeGroup.findFirst({ where: { shop, id: Number(groupId) } });
  if (!g || g.status !== "open") throw new ShippingError("That merge is already finished.");
  const main = await db.shipment.findFirst({ where: { id: g.mainShipmentId } });
  if (main && !["ready", "waiting", "batched"].includes(main.state)) throw new ShippingError(`${g.mainOrderName} is already packed; it ships as one box now.`);
  await db.shipment.updateMany({ where: { mergeGroupId: g.id }, data: { mergeGroupId: null, mergedLines: null, mergedInto: null, mergeMethod: null } });
  await db.mergeGroup.update({ where: { id: g.id }, data: { status: "undone" } });
  await logEvent(shop, { shipmentId: g.mainShipmentId, orderName: g.mainOrderName, type: "orders_unmerged", detail: `${g.mainOrderName}: the other orders' items ship on their own again`, user });
  kick(shop);
}

// ---------------------------------------------------------------------------
// Box planner: a customer's open orders, arranged into boxes any way the person
// likes (ready or not). An order whose items go into several boxes is split in
// Shopify (one fulfillment order per box); a box with several orders becomes a
// merge (label on one of them, the others fulfilled with its tracking).
// ---------------------------------------------------------------------------

const PLANNABLE = ["waiting", "ready"];
// A box in one of these batches, not packed yet, can be re-planned: it comes
// out of its batch and the new box goes into whichever batch is chosen
const REPLAN_BATCH = ["open", "picking", "picked", "packing"];

// Shipments' batches: id -> { id, tag, name, status }
async function batchesOf(rows) {
  const ids = [...new Set(rows.map((s) => s.batchId).filter(Boolean))];
  if (!ids.length) return new Map();
  const bs = await db.batch.findMany({ where: { id: { in: ids } }, select: { id: true, tag: true, name: true, status: true } });
  return new Map(bs.map((b) => [b.id, b]));
}
// Open or ready, or in a batch that hasn't got to packing it
const plannableIn = (batches) => (s) =>
  PLANNABLE.includes(s.state) ? !s.batchId : s.state === "batched" && REPLAN_BATCH.includes(batches.get(s.batchId)?.status);
const batchView = (b) => (b ? { id: b.id, tag: b.tag, name: b.name ?? null, status: b.status } : null);

// Customers by name (or an order number), with their open and recent orders counted
export async function searchCustomers(shop, q) {
  const text = String(q ?? "").trim();
  if (text.length < 2) return [];
  const num = text.replace(/^#/, "");
  const rows = await db.shipment.findMany({
    where: {
      shop,
      customerId: { not: null },
      OR: [{ customerName: { contains: text, mode: "insensitive" } }, ...(/^\d+$/.test(num) ? [{ orderName: `#${num}` }, { orderName: num }] : [])],
    },
    select: { customerId: true, customerName: true, orderId: true, state: true, orderCreatedAt: true },
    orderBy: { orderCreatedAt: "desc" },
    take: 2000,
  });
  const by = new Map();
  for (const r of rows) {
    const c = by.get(r.customerId) ?? { customerId: r.customerId, name: r.customerName, open: new Set(), orders: new Set(), lastOrderAt: r.orderCreatedAt.toISOString() };
    c.orders.add(r.orderId);
    if (PLANNABLE.includes(r.state) || ["batched", "packed", "labeling"].includes(r.state)) c.open.add(r.orderId);
    by.set(r.customerId, c);
  }
  return [...by.values()]
    .map((c) => ({ customerId: c.customerId, name: c.name, openOrders: c.open.size, orders: c.orders.size, lastOrderAt: c.lastOrderAt }))
    .sort((a, b) => b.openOrders - a.openOrders || b.lastOrderAt.localeCompare(a.lastOrderAt))
    .slice(0, 20);
}

const planLine = (s, l) => ({
  shipmentId: s.id,
  id: l.foLineItemId,
  key: itemKey(l),
  title: l.title,
  variantTitle: l.variantTitle,
  sku: l.sku,
  imageUrl: l.imageUrl,
  quantity: l.quantity,
});

// One customer: their open shipments (as boxes today), what can't be changed, and history
export async function customerPlan(shop, admin, customerId) {
  const all = await db.shipment.findMany({ where: { shop, customerId: String(customerId) }, orderBy: [{ orderCreatedAt: "asc" }, { id: "asc" }] });
  if (!all.length) return null;
  const batchOf = await batchesOf(all);
  const canPlan = plannableIn(batchOf);
  const open = all.filter(canPlan);
  const groups = await db.mergeGroup.findMany({ where: { shop, status: "open", mainShipmentId: { in: all.map((s) => s.id) } } });
  const groupOf = new Map(groups.map((g) => [g.id, g]));
  // Merges whose box is already packed (or its batch is past packing) can't be re-planned here
  const lockedGroups = new Set(groups.filter((g) => all.find((s) => s.id === g.mainShipmentId && !canPlan(s))).map((g) => g.id));
  const plannable = open.filter((s) => !(s.mergeGroupId && lockedGroups.has(s.mergeGroupId)));

  // Addresses, so boxes don't mix two addresses
  const addr = new Map();
  let addressesChecked = false;
  if (!isSandboxShop(shop) && plannable.length) {
    try {
      const ids = [...new Set(plannable.map((s) => s.orderId))];
      for (let i = 0; i < ids.length; i += 100) {
        const data = await gql(admin, ADDRESSES, { ids: ids.slice(i, i + 100) });
        for (const n of data?.nodes ?? []) if (n?.id) addr.set(n.id, n.shippingAddress ?? null);
      }
      addressesChecked = addr.size > 0;
    } catch {
      addressesChecked = false;
    }
  }

  // Today's boxes: each shipment on its own, merges together
  const boxes = [];
  const boxOfGroup = new Map();
  for (const s of plannable) {
    if (s.mergeGroupId && groupOf.has(s.mergeGroupId)) {
      if (!boxOfGroup.has(s.mergeGroupId)) {
        boxOfGroup.set(s.mergeGroupId, boxes.length);
        const g = groupOf.get(s.mergeGroupId);
        const main = all.find((x) => x.id === g.mainShipmentId);
        boxes.push({ lines: [], labelShipmentId: g.mainShipmentId, method: g.method ?? null, mergeId: g.id, batchId: main?.batchId ?? null });
      }
      // The box's own items (not the copies it carries for the others)
      boxes[boxOfGroup.get(s.mergeGroupId)].lines.push(...linesOf(s).map((l) => planLine(s, l)));
    } else boxes.push({ lines: linesOf(s).map((l) => planLine(s, l)), labelShipmentId: s.id, method: s.shippingMethod ?? null, mergeId: null, batchId: s.batchId ?? null });
  }
  const orders = new Map();
  for (const s of plannable) {
    const a = addr.get(s.orderId) ?? null;
    orders.set(s.id, {
      shipmentId: s.id,
      orderId: s.orderId,
      orderName: s.orderName,
      orderNumber: s.orderId.split("/").pop(),
      orderCreatedAt: s.orderCreatedAt.toISOString(),
      state: s.state,
      waitingReason: s.waitingReason,
      releaseDay: s.releaseDay ?? null,
      shippingMethod: s.shippingMethod,
      otherHold: s.otherHold,
      batch: batchView(batchOf.get(s.batchId)),
      address: a?.formatted ?? null,
      addressKey: addressesChecked ? addressKey(a) : null,
    });
  }
  const inWork = all.filter((s) => !plannable.includes(s) && (["batched", "packed", "labeling"].includes(s.state) || (PLANNABLE.includes(s.state) && s.batchId) || (s.mergeGroupId && lockedGroups.has(s.mergeGroupId))));
  const history = all
    .filter((s) => ["shipped", "closed"].includes(s.state))
    .sort((a, b) => b.orderCreatedAt - a.orderCreatedAt)
    .slice(0, 15);
  const brief = (s) => ({
    shipmentId: s.id,
    orderId: s.orderId,
    orderName: s.orderName,
    orderNumber: s.orderId.split("/").pop(),
    orderCreatedAt: s.orderCreatedAt.toISOString(),
    state: s.state,
    reason: s.waitingReason,
    batch: batchView(batchOf.get(s.batchId)),
    closedAt: s.closedAt?.toISOString() ?? null,
    items: linesOf(s).map((l) => ({ title: l.title, variantTitle: l.variantTitle, quantity: l.quantity })),
  });
  // Batches a box can go into: open ones with room, and the ones these orders are in now
  const { openBatches } = await import("./batches.server");
  const choices = new Map((await openBatches(shop)).map((b) => [b.id, { id: b.id, tag: b.tag, name: b.name ?? null, status: b.status, room: b.room, repick: Boolean(b.repick) }]));
  for (const s of plannable) {
    const b = batchOf.get(s.batchId);
    if (b && !choices.has(b.id)) choices.set(b.id, { ...batchView(b), room: 0, repick: false });
  }
  return {
    customerId: String(customerId),
    name: all[0].customerName,
    batches: [...choices.values()].sort((a, b) => a.id - b.id),
    addressesChecked,
    orders: [...orders.values()],
    boxes,
    inWork: inWork.map(brief),
    history: history.map(brief),
  };
}

const SPLIT = `#graphql
  mutation ($splits: [FulfillmentOrderSplitInput!]!) {
    fulfillmentOrderSplit(fulfillmentOrderSplits: $splits) {
      fulfillmentOrderSplits {
        fulfillmentOrder { id lineItems(first: 50) { nodes { id remainingQuantity lineItem { id } } } }
        remainingFulfillmentOrder { id lineItems(first: 50) { nodes { id remainingQuantity lineItem { id } } } }
      }
      userErrors { field message }
    }
  }`;

// The fulfillment order as Shopify has it now: its line item ids change when
// Shopify reworks it (an order edit, a merge, a hold), and the app's copy only
// catches up at the next sync
const FO_NOW = `#graphql
  query MergeFoNow($id: ID!) {
    fulfillmentOrder(id: $id) { id status lineItems(first: 100) { nodes { id remainingQuantity lineItem { id } } } }
  }`;

const sameContents = (fo, want) => {
  const have = new Map();
  for (const n of fo?.lineItems?.nodes ?? []) if (n.remainingQuantity > 0) have.set(n.lineItem?.id, (have.get(n.lineItem?.id) ?? 0) + n.remainingQuantity);
  if (have.size !== want.size) return false;
  for (const [k, q] of want) if (have.get(k) !== q) return false;
  return true;
};

// boxes: [{ items: [{ shipmentId, id (fulfillment order line item), quantity }], labelShipmentId, method }]
// Every item of every shipment in the plan must be in exactly one box.
export async function saveBoxes(shop, admin, { customerId, boxes }, user) {
  const plan = (boxes ?? []).map((b) => ({ ...b, items: (b.items ?? []).filter((i) => Number(i.quantity) > 0) })).filter((b) => b.items.length);
  if (!plan.length) throw new ShippingError("Put the items in at least one box.");
  const ids = [...new Set(plan.flatMap((b) => b.items.map((i) => Number(i.shipmentId))))];
  let ships = await db.shipment.findMany({ where: { shop, id: { in: ids } } });
  if (ships.length !== ids.length) throw new ShippingError("Some of these orders changed. Reload the customer.");
  const batchOf = await batchesOf(ships);
  const canPlan = plannableIn(batchOf);
  for (const s of ships) {
    if ((s.customerId ?? "") !== String(customerId ?? "")) throw new ShippingError(`${s.orderName} is for a different customer.`);
    if (!canPlan(s)) throw new ShippingError(`${s.orderName} is packed or on its way already. Reload the customer.`);
    if (s.otherHold) throw new ShippingError(`${s.orderName} is on hold in Shopify (${s.otherHold}). Release that hold first.`);
  }
  // The batch each box goes into (null: none, it goes back to the Ready list)
  const wantBatch = plan.map((b) => (b.batchId ? Number(b.batchId) : null));
  const targets = await db.batch.findMany({ where: { shop, id: { in: [...new Set(wantBatch.filter(Boolean))] } } });
  for (const [i, bid] of wantBatch.entries()) {
    if (!bid) continue;
    const t = targets.find((x) => x.id === bid);
    if (!t || !REPLAN_BATCH.includes(t.status)) throw new ShippingError(`Box ${i + 1}: that batch has moved on and can't take boxes. Pick another.`);
  }
  // Every item placed once, in full
  for (const s of ships) {
    for (const l of linesOf(s)) {
      const placed = plan.flatMap((b) => b.items).filter((i) => Number(i.shipmentId) === s.id && String(i.id) === String(l.foLineItemId)).reduce((n, i) => n + Number(i.quantity), 0);
      if (placed !== l.quantity) throw new ShippingError(`${l.quantity} × ${l.title} (${s.orderName}): put all of them in boxes (${placed} placed).`);
    }
  }
  // One address per box (when Shopify shares addresses)
  if (!isSandboxShop(shop)) {
    const orderIds = [...new Set(ships.map((s) => s.orderId))];
    const addr = new Map();
    try {
      for (let i = 0; i < orderIds.length; i += 100) {
        const data = await gql(admin, ADDRESSES, { ids: orderIds.slice(i, i + 100) });
        for (const n of data?.nodes ?? []) if (n?.id) addr.set(n.id, addressKey(n.shippingAddress));
      }
    } catch {
      // not shared: the page warned about it
    }
    for (const [i, b] of plan.entries()) {
      const keys = new Set(b.items.map((it) => addr.get(ships.find((s) => s.id === Number(it.shipmentId)).orderId)).filter(Boolean));
      if (keys.size > 1 && !b.sameAddress) throw new ShippingError(`Box ${i + 1} has orders going to different addresses.`);
    }
  }

  // Boxes that stay exactly as they are (one whole order, same batch): left alone,
  // so a box already being picked isn't disturbed
  const boxOfShip = new Map();
  for (const [bi, b] of plan.entries()) for (const it of b.items) boxOfShip.set(Number(it.shipmentId), [...new Set([...(boxOfShip.get(Number(it.shipmentId)) ?? []), bi])]);
  const untouched = new Set();
  const keptGroups = new Set();
  for (const [bi, b] of plan.entries()) {
    const sids = [...new Set(b.items.map((it) => Number(it.shipmentId)))];
    const rows = sids.map((sid) => ships.find((x) => x.id === sid));
    if (rows.some((r) => (boxOfShip.get(r.id) ?? []).length !== 1)) continue; // split across boxes
    if (rows.length === 1) {
      if (!rows[0].mergeGroupId && (wantBatch[bi] ?? null) === (rows[0].batchId ?? null)) untouched.add(rows[0].id);
      continue;
    }
    // The same merged box as before: same orders, label, method and batch
    const gid = rows[0].mergeGroupId;
    if (!gid || rows.some((r) => r.mergeGroupId !== gid)) continue;
    const g = await db.mergeGroup.findFirst({ where: { shop, id: gid, status: "open" } });
    const members = await db.shipment.findMany({ where: { shop, mergeGroupId: gid }, select: { id: true } });
    const main = rows.find((r) => r.id === g?.mainShipmentId);
    if (
      g &&
      main &&
      members.length === sids.length &&
      members.every((m) => sids.includes(m.id)) &&
      Number(b.labelShipmentId) === g.mainShipmentId &&
      (b.method ?? null) === (g.method ?? null) &&
      (wantBatch[bi] ?? null) === (main.batchId ?? null)
    ) {
      keptGroups.add(gid);
      for (const r of rows) untouched.add(r.id);
    }
  }
  // Everything else in a batch comes out first; its new box goes in below
  const { addToBatch, removeFromBatch } = await import("./batches.server");
  const leaving = new Map();
  for (const s of ships) if (s.batchId && !untouched.has(s.id)) leaving.set(s.batchId, [...(leaving.get(s.batchId) ?? []), s.id]);
  // A merge whose box is in a batch: its other orders come out with it
  for (const s of ships) if (s.mergeGroupId && s.batchId && !untouched.has(s.id)) {
    const others = await db.shipment.findMany({ where: { shop, mergeGroupId: s.mergeGroupId, batchId: { not: null }, id: { notIn: ids } } });
    for (const o of others) leaving.set(o.batchId, [...(leaving.get(o.batchId) ?? []), o.id]);
  }
  const takenOut = [];
  for (const [bid, sids] of leaving) {
    const r = await removeFromBatch(shop, bid, sids, user);
    if (r.skipped?.length) throw new ShippingError(`Couldn't take ${r.skipped.join(", ")} out of ${batchOf.get(bid)?.tag ?? "its batch"}. Reload the customer.`);
    takenOut.push(...sids);
  }
  if (takenOut.length) ships = await db.shipment.findMany({ where: { shop, id: { in: ids } } });

  // Merges being re-planned: undone first (the plan says how they ship now)
  const oldGroups = [...new Set(ships.map((s) => s.mergeGroupId).filter((g) => g && !keptGroups.has(g)))];
  for (const gid of oldGroups) {
    const g = await db.mergeGroup.findFirst({ where: { shop, id: gid, status: "open" } });
    if (!g) continue;
    await db.shipment.updateMany({ where: { mergeGroupId: g.id }, data: { mergeGroupId: null, mergedLines: null, mergedInto: null, mergeMethod: null } });
    await db.mergeGroup.update({ where: { id: g.id }, data: { status: "undone" } });
  }

  // Split shipments whose items go into more than one box
  const sandbox = isSandboxShop(shop);
  const foOf = new Map(); // `${boxIndex}:${shipmentId}` -> fulfillment order id
  const splitOrders = new Set();
  const notes = [];
  for (const s of ships) {
    const parts = plan
      .map((b, bi) => ({ bi, items: b.items.filter((i) => Number(i.shipmentId) === s.id) }))
      .filter((p) => p.items.length);
    if (parts.length === 1) {
      foOf.set(`${parts[0].bi}:${s.id}`, s.fulfillmentOrderId);
      continue;
    }
    const lines = linesOf(s);
    const lineItemOf = new Map(lines.map((l) => [String(l.foLineItemId), l.lineItemId]));
    if (sandbox) {
      // Practice copy: split in the app only
      for (const [n, p] of parts.entries()) {
        const want = p.items.map((i) => ({ ...lines.find((l) => String(l.foLineItemId) === String(i.id)), quantity: Number(i.quantity) }));
        if (n === 0) {
          await db.shipment.update({ where: { id: s.id }, data: { lines: JSON.stringify(want), units: want.reduce((a, l) => a + l.quantity, 0) } });
          foOf.set(`${p.bi}:${s.id}`, s.fulfillmentOrderId);
        } else {
          const foId = `${s.fulfillmentOrderId}-split-${Date.now()}-${n}`;
          const { id: _id, createdAt: _c, updatedAt: _u, mergeGroupId: _m, mergedLines: _ml, mergedInto: _mi, mergeMethod: _mm, ...rest } = s;
          await db.shipment.create({ data: { ...rest, fulfillmentOrderId: foId, lines: JSON.stringify(want), units: want.reduce((a, l) => a + l.quantity, 0) } });
          foOf.set(`${p.bi}:${s.id}`, foId);
        }
      }
    } else {
      if (s.appHoldId) {
        await releaseHold(admin, s);
        await db.shipment.update({ where: { id: s.id }, data: { appHoldId: null } });
      }
      // Its line item ids fresh from Shopify (the order's line items are the stable key)
      const now = (await gql(admin, FO_NOW, { id: s.fulfillmentOrderId }))?.fulfillmentOrder;
      const nowIds = new Map((now?.lineItems?.nodes ?? []).filter((n) => n.remainingQuantity > 0).map((n) => [n.lineItem?.id, n.id]));
      const missing = [...new Set(parts.flatMap((p) => p.items.map((i) => lineItemOf.get(String(i.id)))))].filter((li) => !li || !nowIds.has(li));
      if (!now || !["OPEN", "SCHEDULED", "ON_HOLD"].includes(now.status) || missing.length) {
        await syncOrder(shop, admin, s.orderId);
        throw new ShippingError(`${s.orderName} changed in Shopify since the app last looked. The app has caught up now: reload the customer and save again.`);
      }
      // Split one part off at a time; the last part keeps what's left
      let current = { id: s.fulfillmentOrderId, ids: nowIds };
      for (const p of parts.slice(1)) {
        const want = new Map();
        for (const i of p.items) {
          const li = lineItemOf.get(String(i.id));
          want.set(li, (want.get(li) ?? 0) + Number(i.quantity));
        }
        const data = await gql(admin, SPLIT, {
          splits: [{ fulfillmentOrderId: current.id, fulfillmentOrderLineItems: [...want].map(([li, q]) => ({ id: current.ids.get(li), quantity: q })) }],
        });
        const errs = data?.fulfillmentOrderSplit?.userErrors ?? [];
        const r = data?.fulfillmentOrderSplit?.fulfillmentOrderSplits?.[0];
        if (errs.length || !r) throw new ShippingError(`Shopify couldn't split ${s.orderName}: ${errs.map((e) => e.message).join("; ") || "no answer"}`);
        const pair = [r.fulfillmentOrder, r.remainingFulfillmentOrder].filter(Boolean);
        const mine = pair.find((fo) => sameContents(fo, want)) ?? r.fulfillmentOrder;
        const rest = pair.find((fo) => fo.id !== mine.id) ?? r.remainingFulfillmentOrder;
        foOf.set(`${p.bi}:${s.id}`, mine.id);
        current = { id: rest.id, ids: new Map((rest.lineItems?.nodes ?? []).map((n) => [n.lineItem?.id, n.id])) };
      }
      foOf.set(`${parts[0].bi}:${s.id}`, current.id);
      splitOrders.add(s.orderId);
    }
    notes.push(`${s.orderName} split into ${parts.length}`);
  }
  for (const orderId of splitOrders) await syncOrder(shop, admin, orderId);

  // Boxes with more than one shipment: merged (label on the chosen order)
  const merged = [];
  for (const [bi, b] of plan.entries()) {
    const sids = [...new Set(b.items.map((i) => Number(i.shipmentId)))];
    const foIds = sids.map((sid) => foOf.get(`${bi}:${sid}`));
    const rows = await db.shipment.findMany({ where: { shop, fulfillmentOrderId: { in: foIds } } });
    if (rows.length !== foIds.length) throw new ShippingError(`Box ${bi + 1}: Shopify's split didn't come back as expected. Reload the customer and check it.`);
    if (rows.length < 2 || sids.every((sid) => untouched.has(sid))) continue;
    const labelFo = b.labelShipmentId ? foOf.get(`${bi}:${Number(b.labelShipmentId)}`) : null;
    const main = rows.find((r) => r.fulfillmentOrderId === labelFo) ?? rows.find((r) => r.state === "ready") ?? rows[0];
    const riders = rows.filter((r) => r.id !== main.id);
    const mergedLines = riders.flatMap((r) => [...linesOf(r), ...freebieLinesOf(r)].map((l) => ({ ...l, fromOrderName: r.orderName, fromShipmentId: r.id })));
    const g = await db.mergeGroup.create({
      data: {
        shop,
        mainShipmentId: main.id,
        mainOrderName: main.orderName,
        method: b.method ? String(b.method).slice(0, 120) : null,
        riders: JSON.stringify(riders.map((r) => ({ shipmentId: r.id, orderId: r.orderId, orderName: r.orderName, fulfillmentOrderId: r.fulfillmentOrderId, lines: linesOf(r), done: false }))),
        createdBy: user?.name ?? null,
      },
    });
    await db.shipment.update({ where: { id: main.id }, data: { mergeGroupId: g.id, mergedLines: JSON.stringify(mergedLines), mergeMethod: g.method } });
    await db.shipment.updateMany({ where: { id: { in: riders.map((r) => r.id) } }, data: { mergeGroupId: g.id, mergedInto: main.orderName } });
    merged.push(`${main.orderName} + ${riders.map((r) => r.orderName).join(", ")}`);
  }
  // Each changed box into its chosen batch (the label order: a merged box's
  // other orders stay out of batches, as always)
  const batched = [];
  const batchNotes = [];
  for (const [bi, b] of plan.entries()) {
    const bid = wantBatch[bi];
    const sids = [...new Set(b.items.map((i) => Number(i.shipmentId)))];
    if (!bid || (sids.length === 1 && untouched.has(sids[0]))) continue;
    const foIds = sids.map((sid) => foOf.get(`${bi}:${sid}`));
    const rows = await db.shipment.findMany({ where: { shop, fulfillmentOrderId: { in: foIds } } });
    const main = rows.find((r) => !r.mergedInto) ?? rows[0];
    const tag = targets.find((t) => t.id === bid)?.tag ?? "the batch";
    if (!main) continue;
    if (main.state !== "ready") {
      batchNotes.push(`Box ${bi + 1} (${main.orderName}) isn't ready, so it's waiting on the Ready list instead of ${tag}`);
      continue;
    }
    try {
      const r = await addToBatch(shop, { ids: [main.id], target: bid }, user);
      if (r.added) batched.push({ box: bi + 1, orderName: main.orderName, tag, repick: Boolean(r.batches?.[0]?.repick) });
      else batchNotes.push(`Box ${bi + 1} (${main.orderName}) couldn't go into ${tag}; it's on the Ready list`);
    } catch (e) {
      batchNotes.push(`Box ${bi + 1} (${main.orderName}) is on the Ready list: ${e?.message ?? e}`);
    }
  }

  await logEvent(shop, {
    orderName: ships[0].orderName,
    type: "boxes_planned",
    detail: `${ships[0].customerName ?? "Customer"}: ${plan.length} box${plan.length === 1 ? "" : "es"}${notes.length ? ` · ${notes.join(", ")}` : ""}${merged.length ? ` · together: ${merged.join("; ")}` : ""}`,
    user,
  });
  kick(shop, 500);
  return {
    boxes: plan.length,
    splits: notes,
    merged,
    batched: batched.map((x) => `Box ${x.box} (${x.orderName}) → ${x.tag}${x.repick ? " (back to picking for it)" : ""}`),
    batchNotes,
    takenOut: takenOut.length,
  };
}

const TRACKING = `#graphql
  query ($id: ID!) {
    fulfillmentOrder(id: $id) { id status fulfillments(first: 5) { nodes { id trackingInfo { company number url } } } }
  }`;

const FULFILL = `#graphql
  mutation ($fulfillment: FulfillmentInput!) {
    fulfillmentCreate(fulfillment: $fulfillment) {
      fulfillment { id status }
      userErrors { field message }
    }
  }`;

// After each refresh: merged boxes whose main order has shipped → fulfill the other
// orders' items with the same tracking. Main order cancelled → the merge ends.
// groupIds: just these boxes (when one's label has just been bought)
export async function shipMergedBoxes(shop, admin, { groupIds = null } = {}) {
  const open = await db.mergeGroup.findMany({ where: { shop, status: "open", ...(groupIds ? { id: { in: groupIds } } : {}) } });
  const done = [];
  for (const g of open) {
    const main = await db.shipment.findFirst({ where: { id: g.mainShipmentId } });
    if (!main || main.state === "closed") {
      await db.shipment.updateMany({ where: { mergeGroupId: g.id }, data: { mergeGroupId: null, mergedInto: null } });
      await db.mergeGroup.update({ where: { id: g.id }, data: { status: "cancelled", error: `${g.mainOrderName} was cancelled or closed in Shopify` } });
      await logEvent(shop, { orderName: g.mainOrderName, type: "orders_unmerged", detail: `${g.mainOrderName} was cancelled or closed: the other orders ship on their own`, user: { name: null } });
      continue;
    }
    if (main.state !== "shipped") continue;
    const sandbox = isSandboxShop(shop);
    let tracking = null;
    if (!sandbox) {
      const data = await gql(admin, TRACKING, { id: main.fulfillmentOrderId }).catch(() => null);
      const t = (data?.fulfillmentOrder?.fulfillments?.nodes ?? []).flatMap((f) => f.trackingInfo ?? []).find((x) => x?.number);
      tracking = t ? { company: t.company ?? undefined, number: t.number, url: t.url ?? undefined } : null;
    }
    const riders = json(g.riders, []);
    const errors = [];
    for (const r of riders) {
      if (r.done) continue;
      const s = await db.shipment.findFirst({ where: { id: r.shipmentId } });
      try {
        // Already fulfilled another way (e.g. marked shipped by hand in Shopify): nothing to send
        const fo = !sandbox ? await gql(admin, TRACKING, { id: r.fulfillmentOrderId }).catch(() => null) : null;
        const already = s?.state === "shipped" || fo?.fulfillmentOrder?.status === "CLOSED";
        if (!sandbox && s && !already) {
          if (s.appHoldId) await releaseHold(admin, s);
          const res = await gql(admin, FULFILL, {
            fulfillment: {
              lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: r.fulfillmentOrderId, fulfillmentOrderLineItems: r.lines.map((l) => ({ id: l.foLineItemId, quantity: l.quantity })) }],
              notifyCustomer: true,
              ...(tracking ? { trackingInfo: tracking } : {}),
            },
          });
          const errs = res?.fulfillmentCreate?.userErrors ?? [];
          if (errs.length || !res?.fulfillmentCreate?.fulfillment) throw new Error(errs.map((e) => e.message).join("; ") || "Shopify didn't make the fulfillment");
        }
        r.done = true;
        // What's left of that order ships on its own (or it's all gone)
        if (s) {
          const shippedIds = new Set(r.lines.map((l) => String(l.foLineItemId)));
          const left = linesOf(s)
            .map((l) => (shippedIds.has(String(l.foLineItemId)) ? { ...l, quantity: l.quantity - (r.lines.find((x) => String(x.foLineItemId) === String(l.foLineItemId))?.quantity ?? 0) } : l))
            .filter((l) => l.quantity > 0);
          await db.shipment.update({
            where: { id: s.id },
            data: left.length
              ? { mergeGroupId: null, mergedInto: null, appHoldId: null, lines: JSON.stringify(left), units: left.reduce((n, l) => n + l.quantity, 0) }
              : { mergeGroupId: null, mergedInto: null, appHoldId: null, state: "shipped", closedAt: new Date(), waitingReason: `Shipped in ${g.mainOrderName}'s box` },
          });
        }
        await logEvent(shop, {
          shipmentId: r.shipmentId,
          orderName: r.orderName,
          type: "merged_shipped",
          detail: `${r.lines.reduce((n, l) => n + l.quantity, 0)} item(s) shipped in ${g.mainOrderName}'s box${tracking?.number ? ` · tracking ${tracking.number}` : ""}`,
          // Sent automatically once the main box shipped: credit whoever shipped it
          user: { name: main.labelBoughtBy ?? main.packedBy ?? null },
        });
      } catch (e) {
        errors.push(`${r.orderName}: ${e.message}`);
      }
    }
    const allDone = riders.every((r) => r.done);
    await db.mergeGroup.update({
      where: { id: g.id },
      data: { riders: JSON.stringify(riders), status: allDone ? "shipped" : "open", shippedAt: allDone ? new Date() : null, error: errors.length ? errors.join(" · ").slice(0, 500) : null },
    });
    if (allDone) done.push(g.id);
  }
  if (done.length) kick(shop);
  return { shipped: done };
}

onAfterRun(async (shop, admin, step) => {
  step("Merged boxes");
  await shipMergedBoxes(shop, admin);
});

// Straight after Shopify says an order changed: a merged box whose main order
// just shipped sends the others' items at once (not after the next full read)
onOrdersSynced(async (shop, admin, orderIds) => {
  const groups = await db.shipment.findMany({
    where: { shop, orderId: { in: orderIds }, mergeGroupId: { not: null }, mergedInto: null, state: "shipped" },
    select: { mergeGroupId: true },
  });
  if (groups.length) await shipMergedBoxes(shop, admin, { groupIds: [...new Set(groups.map((g) => g.mergeGroupId))] });
});

// "Ship outside a batch": check Shopify now for that order (label bought?), and
// send a merged box's other orders if so
export async function checkShipped(shop, admin, shipmentId) {
  const s = await db.shipment.findFirst({ where: { shop, id: Number(shipmentId) } });
  if (!s) throw new ShippingError("That shipment isn't here any more.");
  await syncOrder(shop, admin, s.orderId);
  const fresh = await db.shipment.findUnique({ where: { id: s.id } });
  let merged = [];
  if (fresh?.state === "shipped" && fresh.mergeGroupId && !fresh.mergedInto) {
    const g = await db.mergeGroup.findUnique({ where: { id: fresh.mergeGroupId } });
    await shipMergedBoxes(shop, admin, { groupIds: [fresh.mergeGroupId] });
    merged = json(g?.riders, []).map((r) => r.orderName);
  }
  return { shipped: fresh?.state === "shipped", state: fresh?.state ?? "closed", merged };
}
