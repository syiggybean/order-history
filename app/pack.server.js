import db from "./db.server";
import { ShippingError, boxLinesOf, getShippingSettings, isSandboxShop, kick, linesOf, logEvent, noticeOf, shipmentOrder, staffKeyOf, syncOrder } from "./shipping.server";
import { gql } from "./preorders.server";

// ---------------------------------------------------------------------------
// Packing: one box (shipment) at a time, every item scanned.
//
// - Opens from a picked batch. Packers work oldest order first, or scan the
//   barcode on a packing slip ("43712" or "43712-2" for part 2) to jump to it.
// - A note or address correction must be acknowledged at the bench before the
//   first scan, every time.
// - Wrong items and extra units are refused. When every unit is scanned the
//   shipment is Packed; when every shipment is, the batch is Packed.
// - Someone with "Override scan mismatches" can pack without a full scan, with a reason.
// ---------------------------------------------------------------------------

const json = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};
const norm = (s) => String(s ?? "").trim().toLowerCase();
const itemKey = (l) => l.variantId ?? `title:${l.title}|${l.variantTitle ?? ""}`;
const label = (l) => `${l.title}${l.variantTitle ? ` – ${l.variantTitle}` : ""}`;
const PACKABLE = ["picked", "packing", "packed", "done"];

async function batchFor(shop, batchId) {
  const b = await db.batch.findFirst({ where: { shop, id: Number(batchId) } });
  if (!b) throw new ShippingError("That batch couldn't be found.");
  return b;
}

const flagsFor = async (shop, orderIds) => {
  if (!orderIds.length) return new Map();
  const rows = await db.orderFlag.findMany({ where: { shop, status: "open", orderId: { in: orderIds } } });
  const m = new Map();
  for (const f of rows) m.set(f.orderId, [...(m.get(f.orderId) ?? []), { id: f.id, reason: f.reason, note: f.note, by: f.createdBy }]);
  return m;
};

function viewBox(s, flags, bins) {
  const packed = json(s.packed, {});
  const lines = boxLinesOf(s).map((l) => {
    const key = itemKey(l);
    return {
      key,
      title: l.title,
      variantTitle: l.variantTitle,
      sku: l.sku,
      barcode: l.barcode,
      imageUrl: l.imageUrl,
      productId: l.productId,
      qty: l.quantity,
      scanned: Math.min(packed[key] ?? 0, l.quantity),
      bin: bins?.get(l.variantId) ?? null,
      from: l.from ?? null,
      freebie: Boolean(l.freebie),
    };
  });
  const units = lines.reduce((n, l) => n + l.qty, 0);
  const scanned = lines.reduce((n, l) => n + l.scanned, 0);
  const notice = noticeOf(s);
  return {
    // Order Merge: the other orders whose items are in this box, and its shipping method
    mergedWith: [...new Set(json(s.mergedLines, []).map((l) => l.fromOrderName))],
    mergeMethod: s.mergeMethod ?? null,
    id: s.id,
    orderId: s.orderId,
    orderName: s.orderName,
    orderNumber: s.orderId.split("/").pop(),
    part: s.partCount > 1 ? `${s.partIndex} of ${s.partCount}` : null,
    partIndex: s.partIndex,
    orderCreatedAt: s.orderCreatedAt.toISOString(),
    customerName: s.customerName,
    shippingMethod: s.shippingMethod,
    country: s.country,
    province: s.province,
    state: s.state,
    packedAt: s.packedAt?.toISOString() ?? null,
    packedBy: s.packedBy,
    packOverride: s.packOverride,
    pkg: packageOf(s),
    lines,
    units,
    scanned,
    notice,
    // Acknowledged at the bench for the current version of the notice?
    packAcked: !notice || s.packAckKey === s.noticeKey,
    flags: flags?.get(s.orderId) ?? [],
    stockFlag: s.flag,
    hazmat: Boolean(s.hazmat),
    label: labelViewOf(s),
  };
}

const labelViewOf = (s) => ({
  status: s.labelStatus ?? null,
  error: s.labelError ?? null,
  tracking: json(s.labelTracking, []),
  boughtAt: s.labelBoughtAt?.toISOString() ?? null,
  boughtBy: s.labelBoughtBy ?? null,
  printedAt: s.labelPrintedAt?.toISOString() ?? null,
  early: Boolean(s.labelEarly),
  inApp: Boolean(s.labelId),
});

async function binsFor(shop, shipments) {
  const ids = [...new Set(shipments.flatMap((s) => boxLinesOf(s).map((l) => l.variantId)).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await db.productBin.findMany({ where: { shop, variantId: { in: ids } } });
  return new Map(rows.map((r) => [r.variantId, r.bin]));
}

// ---------------------------------------------------------------------------
// Packages: box and weight entered at the bench. Shopify doesn't let apps fill
// in its label page, so they're shown next to the label button to copy over.
// ---------------------------------------------------------------------------

export const WEIGHT_UNITS = ["lb", "oz", "kg", "g"];
export const DIM_UNITS = ["in", "cm"];
export const PACKAGE_STEPS = ["off", "ask", "required"];
const MAX_WEIGHT = { lb: 150, oz: 2400, kg: 70, g: 70000 };

export function packageOf(s) {
  if (s.pkgWeight == null && !s.pkgBox && s.pkgLength == null) return null;
  return {
    weight: s.pkgWeight,
    weightUnit: s.pkgWeightUnit,
    box: s.pkgBox,
    l: s.pkgLength,
    w: s.pkgWidth,
    h: s.pkgHeight,
    dimUnit: s.pkgDimUnit,
    at: s.pkgAt?.toISOString() ?? null,
    by: s.pkgBy,
  };
}

export const boxesOf = (settings) =>
  json(settings.boxes, [])
    .filter((b) => b && b.name)
    .map((b) => ({ id: String(b.id), name: String(b.name), l: Number(b.l) || null, w: Number(b.w) || null, h: Number(b.h) || null, wt: Number(b.wt) > 0 ? Number(b.wt) : null }));

export function packageSettingsOf(settings) {
  return {
    step: PACKAGE_STEPS.includes(settings.packageStep) ? settings.packageStep : "ask",
    weightUnit: WEIGHT_UNITS.includes(settings.weightUnit) ? settings.weightUnit : "lb",
    dimUnit: DIM_UNITS.includes(settings.dimUnit) ? settings.dimUnit : "in",
    boxes: boxesOf(settings),
    packedTag: settings.packedTag !== false,
    labelBoxId: settings.labelBoxId ?? null,
    labelNotify: settings.labelNotify !== false,
  };
}

const num = (v) => {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? n : NaN;
};

// Saves the box and weight for a packed shipment
export async function savePackage(shop, batchId, shipmentId, input, user) {
  const { b, s } = await loadBox(shop, batchId, shipmentId);
  if (s.state === "batched") throw new ShippingError(`Finish packing ${s.orderName} first.`);
  if (s.state === "shipped" || s.state === "closed") throw new ShippingError(`${s.orderName} has already shipped.`);
  const cfg = packageSettingsOf(await getShippingSettings(shop));
  const weight = num(input.weight);
  if (weight !== null && (Number.isNaN(weight) || weight <= 0 || weight > MAX_WEIGHT[cfg.weightUnit]))
    throw new ShippingError(`Enter the weight in ${cfg.weightUnit}, e.g. ${cfg.weightUnit === "lb" ? "1.4" : cfg.weightUnit === "kg" ? "0.6" : "22"}.`);
  if (cfg.step === "required" && weight === null) throw new ShippingError("Enter the weight.");
  let box = null;
  let dims = [null, null, null];
  const preset = input.boxId ? cfg.boxes.find((x) => x.id === String(input.boxId)) : null;
  if (preset) {
    box = preset.name;
    dims = [preset.l, preset.w, preset.h];
  } else {
    dims = [num(input.l), num(input.w), num(input.h)];
    if (dims.some((d) => d !== null && (Number.isNaN(d) || d <= 0 || d > 500))) throw new ShippingError("Enter the box size as three numbers, e.g. 12 × 9 × 3.");
    if (dims.some((d) => d !== null) && dims.some((d) => d === null)) throw new ShippingError("Enter all three box sides, or none.");
    box = String(input.boxName ?? "").trim().slice(0, 60) || null;
  }
  if (weight === null && !box && dims[0] === null) throw new ShippingError("Enter a weight or choose a box.");
  const data = {
    pkgWeight: weight,
    pkgWeightUnit: weight !== null ? cfg.weightUnit : null,
    pkgBox: box,
    pkgLength: dims[0],
    pkgWidth: dims[1],
    pkgHeight: dims[2],
    pkgDimUnit: dims[0] !== null ? cfg.dimUnit : null,
    pkgAt: new Date(),
    pkgBy: user?.name ?? null,
  };
  const saved = await db.shipment.update({ where: { id: s.id }, data });
  await logEvent(shop, {
    shipmentId: s.id,
    batchId: b.id,
    orderName: s.orderName,
    type: "package",
    detail: describePackage(packageOf(saved)),
    user,
  });
  return { ok: true, id: s.id, pkg: packageOf(saved) };
}

export async function savePackageSettings(shop, input, user) {
  const step = PACKAGE_STEPS.includes(input.step) ? input.step : null;
  const weightUnit = WEIGHT_UNITS.includes(input.weightUnit) ? input.weightUnit : null;
  const dimUnit = DIM_UNITS.includes(input.dimUnit) ? input.dimUnit : null;
  if (!step || !weightUnit || !dimUnit) throw new ShippingError("Choose a package setting and units.");
  let boxes = [];
  try {
    boxes = JSON.parse(String(input.boxes ?? "[]"));
  } catch {
    throw new ShippingError("The box list couldn't be read.");
  }
  if (!Array.isArray(boxes) || boxes.length > 50) throw new ShippingError("Up to 50 boxes.");
  const clean = [];
  for (const [i, x] of boxes.entries()) {
    const name = String(x?.name ?? "").trim().slice(0, 60);
    const d = [num(x?.l), num(x?.w), num(x?.h)];
    if (!name && d.every((v) => v === null)) continue;
    if (!name) throw new ShippingError(`Box ${i + 1} needs a name.`);
    if (d.some((v) => v === null || Number.isNaN(v) || v <= 0 || v > 500)) throw new ShippingError(`Enter all three sizes for "${name}".`);
    const wt = num(x?.wt);
    if (wt !== null && (Number.isNaN(wt) || wt < 0 || wt > 100)) throw new ShippingError(`Enter the empty weight of "${name}" as a number, or leave it blank.`);
    clean.push({ id: String(x?.id || `b${Date.now().toString(36)}${i}`), name, l: d[0], w: d[1], h: d[2], wt });
  }
  const before = await getShippingSettings(shop);
  const labelBoxId = input.labelBoxId && clean.some((x) => x.id === String(input.labelBoxId)) ? String(input.labelBoxId) : null;
  const labelNotify = input.labelNotify === undefined ? before.labelNotify !== false : Boolean(input.labelNotify);
  await db.shippingSettings.update({
    where: { shop },
    data: { packageStep: step, weightUnit, dimUnit, boxes: JSON.stringify(clean), packedTag: Boolean(input.packedTag), labelBoxId, labelNotify },
  });
  await logEvent(shop, { type: "package_settings", detail: `${step}, ${weightUnit}/${dimUnit}, ${clean.length} box${clean.length === 1 ? "" : "es"}${input.packedTag ? ", Packed tag on" : ", Packed tag off"}`, user });
  if (before.packedTag !== Boolean(input.packedTag)) kick(shop, 2000);
  return packageSettingsOf({ packageStep: step, weightUnit, dimUnit, boxes: JSON.stringify(clean), packedTag: Boolean(input.packedTag), labelBoxId, labelNotify });
}

const trim = (n) => String(Math.round(n * 100) / 100);
export function describePackage(p) {
  if (!p) return "";
  const dims = p.l != null ? `${trim(p.l)} × ${trim(p.w)} × ${trim(p.h)} ${p.dimUnit}` : null;
  return [p.box, dims, p.weight != null ? `${trim(p.weight)} ${p.weightUnit}` : null].filter(Boolean).join(" · ");
}

// Shopify's order list with this batch's packed, not yet shipped orders, ready
// to select all and "Create shipping labels"
export const bulkLabelQuery = (tag) => `tag:${tag} tag:${PACKED_TAG} -fulfillment_status:shipped`;
export const PACKED_TAG = "Packed";

const itemsText = (s) =>
  boxLinesOf(s)
    .map((l) => `${l.quantity} × ${l.title}${l.variantTitle ? ` – ${l.variantTitle}` : ""}${l.sku ? ` (${l.sku})` : ""}`)
    .join(", ");

// The pack bench for a batch: the queue, oldest order first
export async function packQueue(shop, batchId, { debug = false } = {}) {
  const b = await batchFor(shop, batchId);
  const rows = await db.shipment.findMany({
    where: { batchId: b.id, state: { in: ["batched", "packed", "labeling", "shipped"] } },
    orderBy: shipmentOrder("oldest"),
  });
  const [flags, bins] = await Promise.all([flagsFor(shop, [...new Set(rows.map((r) => r.orderId))]), binsFor(shop, rows)]);
  const boxes = rows.map((s) => {
    const v = viewBox(s, flags, bins);
    if (!b.flow) return v;
    // Flow mode: how far each package's pick has got
    const p = json(s.flowPicked, {});
    return { ...v, flowPicked: s.flowPickedAt || s.state !== "batched" ? v.units : v.lines.reduce((n, l) => n + Math.min(p[l.key] ?? 0, l.qty), 0) };
  });
  const settings = await getShippingSettings(shop);
  const toLabel = rows.filter((r) => r.state === "packed" || r.state === "labeling");
  // Same items in every box? (bulk labels make sense then: one package, one weight)
  const contents = (s) =>
    boxLinesOf(s)
      .map((l) => `${itemKey(l)}×${l.quantity}`)
      .sort()
      .join("|");
  // Boxes that differ from the usual contents (named so the packer knows which to check)
  const tally = new Map();
  for (const r of rows) tally.set(contents(r), (tally.get(contents(r)) ?? 0) + 1);
  const usual = [...tally.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
  const different = rows.filter((r) => contents(r) !== usual && r.state !== "shipped" && r.labelStatus !== "bought");
  const identical = rows.length > 0 && different.length === 0;
  // Everything that stops buying this batch's labels in bulk on Shopify's page
  const tagging = settings.packedTag !== false;
  const pending = tagging ? toLabel.filter((r) => !r.packTagged).length : 0;
  const unpacked = rows.filter((r) => r.state === "batched");
  const ref = (r) => ({ id: r.id, orderName: r.orderName, orderId: r.orderId, orderNumber: r.orderId.split("/").pop(), part: r.partCount > 1 ? `${r.partIndex} of ${r.partCount}` : null });
  const flagged = toLabel
    .filter((r) => r.labelStatus !== "bought")
    .map((r) => ({ r, n: noticeOf(r) }))
    .filter(({ n }) => n?.address && !n.kept);
  const reasons = [
    flagged.length && {
      code: "address",
      count: flagged.length,
      orders: flagged.map(({ r, n }) => ({ ...ref(r), level: n.address.level, address: n.address.address ?? [] })),
    },
    unpacked.length && { code: "unpacked", count: unpacked.length, orders: unpacked.slice(0, 10).map(ref) },
    !identical && different.length && {
      code: "mixed",
      count: different.length,
      usualItems: usual != null ? itemsText(rows.find((r) => contents(r) === usual)) : null,
      orders: different.slice(0, 10).map((r) => ({ ...ref(r), items: itemsText(r) })),
    },
    !tagging && { code: "tagsOff" },
    pending > 0 && { code: "tagging", count: pending },
  ].filter(Boolean);
  // Debug: every check and every order that fails one, with the raw values behind it
  const debugInfo = debug
    ? {
        checks: [
          { name: "Every box packed (state not 'batched')", pass: unpacked.length === 0, value: `${rows.length - unpacked.length}/${rows.length}` },
          { name: "Same items in every box", pass: identical, value: `${tally.size} different contents` },
          { name: "Packed tag setting on", pass: tagging, value: String(settings.packedTag) },
          { name: "Packed orders tagged in Shopify (packTagged)", pass: pending === 0, value: `${toLabel.filter((r) => r.packTagged).length}/${toLabel.length}` },
          { name: "No flagged address left (not fixed or kept)", pass: flagged.length === 0, value: String(flagged.length) },
          { name: "Something left to label", pass: toLabel.length > 0, value: String(toLabel.length) },
        ],
        query: bulkLabelQuery(b.tag),
        orders: rows
          .map((r) => {
            const n = noticeOf(r);
            const why = [
              r.state === "batched" && "not packed",
              contents(r) !== usual && r.state !== "shipped" && r.labelStatus !== "bought" && "different items",
              tagging && ["packed", "labeling"].includes(r.state) && !r.packTagged && "no Packed tag yet",
              n?.address && !n.kept && ["packed", "labeling"].includes(r.state) && r.labelStatus !== "bought" && `address ${n.address.level}`,
            ].filter(Boolean);
            return why.length
              ? { ...ref(r), why, state: r.state, packTagged: r.packTagged, tagError: r.tagError ?? null, labelStatus: r.labelStatus ?? null, contents: contents(r), holdError: r.holdError ?? null }
              : null;
          })
          .filter(Boolean),
        usualContents: usual ?? null,
      }
    : null;
  // Limited Quantity hazmat boxes buy their label from Stamps.com
  const hazmat = rows.some((r) => r.hazmat) ? await (await import("./hazmat.server")).hazmatStatus(shop) : null;
  return {
    pkg: packageSettingsOf(settings),
    hazmat,
    debug: debugInfo,
    bulk: {
      reasons,
      query: bulkLabelQuery(b.tag),
      ready: toLabel.filter((r) => r.packTagged).length,
      pending: settings.packedTag === false ? 0 : toLabel.filter((r) => !r.packTagged).length,
      tagging: settings.packedTag !== false,
      // Without the Packed tag: the batch's unshipped orders (fine once all of it is packed)
      batchQuery: `tag:${b.tag} -fulfillment_status:shipped`,
      toLabel: toLabel.length,
      identical,
      different: different.length,
      differentNames: different.slice(0, 5).map((r) => r.orderName),
      complete: rows.length > 0 && rows.every((r) => r.state !== "batched"),
      // In-app labels for the whole batch
      unlabelled: rows.filter((r) => ["batched", "packed"].includes(r.state) && r.labelStatus !== "bought").length,
      labelled: rows.filter((r) => r.labelStatus === "bought").length,
    },
    batch: { id: b.id, tag: b.tag, name: b.name, status: b.status, number: b.number, source: b.source, flow: Boolean(b.flow), assignees: json(b.assignees, []), packStartedAt: b.packStartedAt?.toISOString() ?? null, packDoneAt: b.packDoneAt?.toISOString() ?? null },
    boxes,
    totals: { shipments: boxes.length, packed: boxes.filter((x) => x.state !== "batched").length },
    canPack: packable(b),
  };
}

// Flow mode batches are worked package by package from the start: no batch pick first
const packable = (b) => PACKABLE.includes(b.status) || (b.flow && FLOW_OPEN.includes(b.status));
const FLOW_OPEN = ["open", "picking"];

async function loadBox(shop, batchId, shipmentId) {
  const b = await batchFor(shop, batchId);
  if (!packable(b)) throw new ShippingError(`${b.tag} needs to be picked before packing.`);
  const s = await db.shipment.findFirst({ where: { shop, id: Number(shipmentId), batchId: b.id } });
  if (!s) throw new ShippingError(`That shipment isn't in ${b.tag}.`);
  return { b, s };
}

// Scan on the queue screen: an order barcode from the packing slip ("43712" / "#43712" / "43712-2")
export async function findBox(shop, batchId, code) {
  const b = await batchFor(shop, batchId);
  const m = /^#?\s*(\d+)(?:\s*[-/]\s*(\d+))?$/.exec(String(code ?? "").trim());
  if (!m) return { ok: false, error: `${code} isn't an order number. Scan the barcode on the packing slip.` };
  const rows = await db.shipment.findMany({
    where: { batchId: b.id, orderName: { in: [`#${m[1]}`, m[1]] }, state: { in: ["batched", "packed"] } },
    orderBy: { partIndex: "asc" },
  });
  const pick = m[2] ? rows.find((r) => r.partIndex === Number(m[2])) : rows.find((r) => r.state === "batched") ?? rows[0];
  if (!pick) return { ok: false, error: `Order ${m[1]}${m[2] ? ` part ${m[2]}` : ""} isn't in ${b.tag}.` };
  return { ok: true, id: pick.id };
}

export async function getBox(shop, batchId, shipmentId) {
  const { b, s } = await loadBox(shop, batchId, shipmentId);
  const [flags, bins] = await Promise.all([flagsFor(shop, [s.orderId]), binsFor(shop, [s])]);
  const v = viewBox(s, flags, bins);
  if (!b.flow) return v;
  // Flow mode: what's been picked for this package, item by item
  const picked = json(s.flowPicked, {});
  return {
    ...v,
    flow: { pickedAt: s.flowPickedAt?.toISOString() ?? null },
    lines: v.lines.map((l) => ({ ...l, picked: s.flowPickedAt || s.state !== "batched" ? l.qty : Math.min(picked[l.key] ?? 0, l.qty) })),
  };
}

async function startPackingBatch(b) {
  if (b.status === "picked") await db.batch.update({ where: { id: b.id }, data: { status: "packing", packStartedAt: b.packStartedAt ?? new Date() } });
}

// When every shipment in the batch is packed, the batch is Packed (and back again if one is unpacked)
async function settleBatch(b) {
  const left = await db.shipment.count({ where: { batchId: b.id, state: "batched" } });
  const fresh = await db.batch.findUnique({ where: { id: b.id } });
  // Every box labelled and shipped: the batch is done
  const unshipped = await db.shipment.count({ where: { batchId: b.id, state: { in: ["batched", "packed", "labeling"] } } });
  const shipped = await db.shipment.count({ where: { batchId: b.id, state: "shipped" } });
  if (!unshipped && shipped && ["packing", "packed", "shipping"].includes(fresh.status)) {
    await db.batch.update({ where: { id: b.id }, data: { status: "done", packDoneAt: fresh.packDoneAt ?? new Date() } });
    return;
  }
  if (!left && fresh.status === "packing") await db.batch.update({ where: { id: b.id }, data: { status: "packed", packDoneAt: new Date() } });
  if (left && fresh.status === "packed") await db.batch.update({ where: { id: b.id }, data: { status: "packing", packDoneAt: null } });
}

async function markPacked(shop, b, s, user, override = null) {
  // Its label was bought before packing (Shopify already fulfilled it): packed = on its way
  const preLabelled = s.labelStatus === "bought" && s.labelEarly;
  await db.shipment.update({
    where: { id: s.id },
    data: { state: preLabelled ? "shipped" : "packed", packedAt: new Date(), packedBy: user?.name ?? null, packOverride: override, ...(preLabelled ? { closedAt: new Date() } : {}) },
  });
  await logEvent(shop, {
    shipmentId: s.id,
    batchId: b.id,
    orderName: s.orderName,
    type: override ? "packed_override" : "packed",
    detail: override ? `${b.tag}: packed without a full scan (${override})` : `${b.tag}: every item scanned`,
    user,
  });
  await settleBatch(b);
  // Puts the "Packed" tag on the order soon, for buying labels in bulk
  kick(shop, 3000);
}

// A scan at the bench: one unit of an item in this box
// via: "barcode" (scanner or camera) or "visual" (the pack camera matched a photo; code is "line:<item key>")
// holdForSeal: the pack camera is recording, so the last scan doesn't finish the
// box; the packer seals it on camera and then presses "Packing complete" (sealBox)
export async function packScan(shop, batchId, shipmentId, code, user, { via = "barcode", holdForSeal = false } = {}) {
  const { b, s } = await loadBox(shop, batchId, shipmentId);
  if (s.state !== "batched") return { ok: false, error: `${s.orderName} is already packed.` };
  if (s.noticeKey && s.packAckKey !== s.noticeKey) return { ok: false, needsAck: true, error: "Read and acknowledge the note / address change first." };
  const c = norm(code);
  if (!c) return { ok: false, error: "Nothing scanned." };
  // An order barcode instead of an item: the packer wants another box
  if (/^#?\d+(?:-\d+)?$/.test(c) && !boxLinesOf(s).some((l) => norm(l.barcode) === c || norm(l.sku) === c)) {
    const found = await findBox(shop, batchId, code);
    if (found.ok && found.id !== s.id) return { ok: false, switchTo: found.id, error: `That's another order's slip.` };
  }
  const lines = boxLinesOf(s);
  const packed = json(s.packed, {});
  // The pack camera matched a photo to one of the box's items (no barcode)
  const byKey = c.startsWith("line:") ? String(code).trim().slice(5) : null;
  const matches = byKey ? lines.filter((l) => itemKey(l) === byKey) : lines.filter((l) => norm(l.barcode) === c || norm(l.sku) === c);
  if (byKey && !matches.length) return { ok: false, code, error: `That item isn't in ${s.orderName}.` };
  // Tapping instead of scanning is only for free gifts with nothing to scan
  if (via === "tap" && !matches.every((l) => l.freebie && !l.barcode && !l.sku)) return { ok: false, code, error: "Scan that item." };
  if (!matches.length) return { ok: false, code, error: `${code} isn't in ${s.orderName}. Don't pack it.` };
  // Flow mode, step 1: until every item is off the shelf, a scan is a pick
  if (b.flow && !s.flowPickedAt) return flowPick(shop, b, s, lines, matches, code, user);
  const line = matches.find((l) => (packed[itemKey(l)] ?? 0) < l.quantity) ?? matches[0];
  const key = itemKey(line);
  if ((packed[key] ?? 0) >= line.quantity) return { ok: false, code, key, error: `Already have all ${line.quantity} × ${label(line)} for ${s.orderName}.` };

  await startPackingBatch(b);
  // Save the count; retried if two scans land at once
  let saved = null;
  let row = s;
  for (let attempt = 0; attempt < 6 && !saved; attempt++) {
    const counts = json(row.packed, {});
    if ((counts[key] ?? 0) >= line.quantity) return { ok: false, code, key, error: `Already have all ${line.quantity} × ${label(line)} for ${s.orderName}.` };
    counts[key] = (counts[key] ?? 0) + 1;
    const r = await db.shipment.updateMany({ where: { id: s.id, updatedAt: row.updatedAt, state: "batched" }, data: { packed: JSON.stringify(counts) } });
    if (r.count) saved = counts;
    else row = await db.shipment.findUnique({ where: { id: s.id } });
  }
  if (!saved) throw new ShippingError("Couldn't save that scan; please scan again.");
  const complete = lines.every((l) => (saved[itemKey(l)] ?? 0) >= l.quantity);
  if (via === "visual")
    await logEvent(shop, { shipmentId: s.id, batchId: b.id, orderName: s.orderName, type: "pack_visual", detail: `${label(line)}: matched by photo on the pack camera (no barcode)`, user });
  if (complete && holdForSeal) return { ok: true, code, key, scanned: saved[key], qty: line.quantity, title: label(line), complete: false, readyToSeal: true, via };
  if (complete) await markPacked(shop, b, s, user);
  const packedAt = complete ? (await db.shipment.findUnique({ where: { id: s.id }, select: { packedAt: true } }))?.packedAt : null;
  return { ok: true, code, key, scanned: saved[key], qty: line.quantity, title: label(line), complete, via, packedAt: packedAt?.toISOString() ?? null };
}

// ---------------------------------------------------------------------------
// Flow mode: one package at a time, pick → pack → label
// ---------------------------------------------------------------------------

// A flow batch is under way from its first pick: it goes straight to packing
async function startFlow(b) {
  if (FLOW_OPEN.includes(b.status)) await db.batch.update({ where: { id: b.id }, data: { status: "packing", packStartedAt: b.packStartedAt ?? new Date() } });
}

async function flowPick(shop, b, s, lines, matches, code, user) {
  const line = matches.find((l) => (json(s.flowPicked, {})[itemKey(l)] ?? 0) < l.quantity) ?? matches[0];
  const key = itemKey(line);
  let saved = null;
  let row = s;
  for (let attempt = 0; attempt < 6 && !saved; attempt++) {
    const counts = json(row.flowPicked, {});
    if ((counts[key] ?? 0) >= line.quantity) return { ok: false, code, key, flowStep: "pick", error: `Already picked all ${line.quantity} × ${label(line)} for ${s.orderName}.` };
    counts[key] = (counts[key] ?? 0) + 1;
    const r = await db.shipment.updateMany({ where: { id: s.id, updatedAt: row.updatedAt, state: "batched", flowPickedAt: null }, data: { flowPicked: JSON.stringify(counts) } });
    if (r.count) saved = counts;
    else row = await db.shipment.findUnique({ where: { id: s.id } });
  }
  if (!saved) throw new ShippingError("Couldn't save that scan; please scan again.");
  await startFlow(b);
  const pickComplete = lines.every((l) => (saved[itemKey(l)] ?? 0) >= l.quantity);
  if (pickComplete) {
    await db.shipment.update({ where: { id: s.id }, data: { flowPickedAt: new Date() } });
    await logEvent(shop, { shipmentId: s.id, batchId: b.id, orderName: s.orderName, type: "flow_picked", detail: `${b.tag}: every item picked (Flow mode)`, user });
  }
  return { ok: true, code, key, flowStep: "pick", picked: saved[key], qty: line.quantity, title: label(line), pickComplete, complete: false };
}

// Picked the package's items without scanning each (a leader's call, like Override)
export async function flowPickAll(shop, batchId, shipmentId, user) {
  const { b, s } = await loadBox(shop, batchId, shipmentId);
  if (!b.flow) throw new ShippingError(`${b.tag} isn't in Flow mode.`);
  if (s.state !== "batched" || s.flowPickedAt) return { ok: true };
  const counts = Object.fromEntries(boxLinesOf(s).map((l) => [itemKey(l), l.quantity]));
  await db.shipment.update({ where: { id: s.id }, data: { flowPicked: JSON.stringify(counts), flowPickedAt: new Date() } });
  await startFlow(b);
  await logEvent(shop, { shipmentId: s.id, batchId: b.id, orderName: s.orderName, type: "flow_picked", detail: `${b.tag}: marked picked without scanning (Flow mode)`, user });
  return { ok: true };
}

// Turns Flow mode on (before any picking) or off (before any package is started)
export async function setFlowMode(shop, batchId, on, user) {
  const b = await batchFor(shop, batchId);
  const want = Boolean(on);
  if (b.flow === want) return { ok: true, flow: want };
  if (want) {
    const picked = Object.values(json(b.picked, {})).some((n) => n > 0);
    if (b.status !== "open" || picked)
      throw new ShippingError(`${b.tag} has started the usual way (${b.status === "open" ? "items picked" : b.status}). Flow mode can only be turned on before picking starts.`);
  } else {
    const started = await db.shipment.count({ where: { batchId: b.id, OR: [{ flowPicked: { not: null } }, { state: { in: ["packed", "labeling", "shipped"] } }] } });
    if (started)
      throw new ShippingError(`${started} package${started === 1 ? " has" : "s have"} been started in Flow mode, so ${b.tag} stays in it. Finish them here (or unpack them) first.`);
  }
  await db.batch.update({ where: { id: b.id }, data: { flow: want, ...(want ? {} : { status: "open", packStartedAt: null }) } });
  await logEvent(shop, { batchId: b.id, type: want ? "flow_on" : "flow_off", detail: `${b.tag}: Flow mode ${want ? "on (pick, pack and label each package in turn)" : "off (back to the usual pick list)"}`, user });
  return { ok: true, flow: want };
}

// "Packing complete": every item is scanned and the box is sealed (on camera)
export async function sealBox(shop, batchId, shipmentId, user) {
  const { b, s } = await loadBox(shop, batchId, shipmentId);
  if (s.state !== "batched") return { ok: false, error: `${s.orderName} is already packed.` };
  if (b.flow && !s.flowPickedAt) return { ok: false, error: "Pick every item for this package first." };
  if (s.noticeKey && s.packAckKey !== s.noticeKey) return { ok: false, needsAck: true, error: "Read and acknowledge the note / address change first." };
  const counts = json(s.packed, {});
  const missing = boxLinesOf(s).filter((l) => (counts[itemKey(l)] ?? 0) < l.quantity);
  if (missing.length) return { ok: false, error: `Scan every item first: ${missing.map(label).join(", ")} still to scan.` };
  await startPackingBatch(b);
  await markPacked(shop, b, s, user);
  const fresh = await db.shipment.findUnique({ where: { id: s.id }, select: { packedAt: true } });
  return { ok: true, complete: true, sealed: true, packedAt: fresh?.packedAt?.toISOString() ?? null };
}

// Leaders: mark a whole batch picked and packed at once (no scanning), with a reason.
// Every package still to pack is marked packed; a label bought before packing means
// it's shipped. Labels are bought afterwards as usual.
export async function completeBatch(shop, batchId, reason, user) {
  const b = await batchFor(shop, batchId);
  if (!["open", "picking", "picked", "packing"].includes(b.status)) throw new ShippingError(`${b.tag} is already packed.`);
  const why = String(reason ?? "").trim().slice(0, 280);
  if (!why) throw new ShippingError('Give a reason, e.g. "Packed by hand during the stocktake".');
  const rows = await db.shipment.findMany({ where: { shop, batchId: b.id, state: "batched" } });
  if (!rows.length && ["picked", "packing"].includes(b.status)) throw new ShippingError(`${b.tag} has nothing left to pack.`);
  const who = user?.name ?? "A lead";
  const now = new Date();
  let picked = false;
  if (["open", "picking"].includes(b.status)) {
    // Everything counts as picked
    const counts = {};
    for (const s of await db.shipment.findMany({ where: { shop, batchId: b.id, state: { in: ["batched", "packed", "labeling", "shipped"] } } }))
      for (const l of boxLinesOf(s)) counts[itemKey(l)] = (counts[itemKey(l)] ?? 0) + l.quantity;
    await db.batch.update({ where: { id: b.id }, data: { status: "picked", picked: JSON.stringify(counts), pickStartedAt: b.pickStartedAt ?? now, pickedAt: now, pickedBy: who } });
    picked = true;
  }
  const fresh = await db.batch.findUnique({ where: { id: b.id } });
  await startPackingBatch(fresh);
  const note = `${who}: marked packed with the whole batch (${why})`;
  const early = rows.filter((s) => s.labelStatus === "bought" && s.labelEarly).map((s) => s.id);
  const rest = rows.filter((s) => !early.includes(s.id)).map((s) => s.id);
  // Full counts, so the pack bench shows every item in
  for (const s of rows) {
    const counts = {};
    for (const l of boxLinesOf(s)) counts[itemKey(l)] = (counts[itemKey(l)] ?? 0) + l.quantity;
    await db.shipment.update({ where: { id: s.id }, data: { packed: JSON.stringify(counts) } });
  }
  if (rest.length) await db.shipment.updateMany({ where: { id: { in: rest }, state: "batched" }, data: { state: "packed", packedAt: now, packedBy: who, packOverride: note } });
  if (early.length) await db.shipment.updateMany({ where: { id: { in: early }, state: "batched" }, data: { state: "shipped", closedAt: now, packedAt: now, packedBy: who, packOverride: note } });
  await logEvent(shop, {
    batchId: b.id,
    type: "batch_completed",
    detail: `${b.tag}: ${picked ? "marked picked and " : ""}${rows.length} package${rows.length === 1 ? "" : "s"} marked packed without scanning (${why})`,
    user,
  });
  await settleBatch(await db.batch.findUnique({ where: { id: b.id } }));
  kick(shop, 3000);
  return { picked, packed: rows.length };
}

// Pack without a full scan (damaged barcode, item swapped with the customer's OK...)
export async function overridePack(shop, batchId, shipmentId, reason, user) {
  const { b, s } = await loadBox(shop, batchId, shipmentId);
  if (s.state !== "batched") throw new ShippingError(`${s.orderName} is already packed.`);
  if (s.noticeKey && s.packAckKey !== s.noticeKey) throw new ShippingError("Read and acknowledge the note / address change first.");
  const why = String(reason ?? "").trim();
  if (!why) throw new ShippingError('Give a reason, e.g. "Barcode damaged, checked by eye".');
  await startPackingBatch(b);
  await markPacked(shop, b, s, user, `${user?.name ?? "Staff"}: ${why.slice(0, 280)}`);
  return { ok: true };
}

// Start the box again: counts cleared, back to "to pack", notice must be acknowledged again
export async function unpack(shop, batchId, shipmentId, user) {
  const { b, s } = await loadBox(shop, batchId, shipmentId);
  if (!["batched", "packed"].includes(s.state)) throw new ShippingError(`${s.orderName} has moved on from packing.`);
  await db.shipment.update({
    where: { id: s.id },
    data: {
      state: "batched", packed: null, packedAt: null, packedBy: null, packOverride: null, packAckKey: null,
      pkgWeight: null, pkgWeightUnit: null, pkgBox: null, pkgLength: null, pkgWidth: null, pkgHeight: null, pkgDimUnit: null, pkgAt: null, pkgBy: null,
    },
  });
  await logEvent(shop, { shipmentId: s.id, batchId: b.id, orderName: s.orderName, type: "unpacked", detail: b.tag, user });
  await settleBatch(b);
  kick(shop, 3000); // takes the "Packed" tag back off
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Labels, one box at a time: the packer buys the label on the order's Shopify
// page (apps can't buy Shopify Shipping labels). When that window closes we
// re-read the order: a bought label fulfils it, so the box becomes Shipped.
// ---------------------------------------------------------------------------

const FO_TRACKING = `#graphql
  query ($id: ID!) {
    fulfillmentOrder(id: $id) {
      id
      status
      fulfillments(first: 10) { nodes { createdAt status trackingInfo(first: 5) { company number url } } }
    }
  }`;

export async function labelCheck(shop, admin, batchId, shipmentId) {
  const { b, s } = await loadBox(shop, batchId, shipmentId);
  if (isSandboxShop(shop)) return { ok: true, shipped: false, sandbox: true };
  await syncOrder(shop, admin, s.orderId);
  const fresh = await db.shipment.findUnique({ where: { id: s.id } });
  let tracking = [];
  let voided = 0;
  let labels = 0;
  if (fresh.state === "shipped" && fresh.mergeGroupId && !fresh.mergedInto) {
    // A merged box: the other orders' items go out on this label's tracking now
    const { shipMergedBoxes } = await import("./merge.server");
    await shipMergedBoxes(shop, admin, { groupIds: [fresh.mergeGroupId] }).catch((e) => console.error("[pack] merged box:", e?.message ?? e));
  }
  if (fresh.state === "shipped") {
    const justNow = s.state !== "shipped";
    const data = await gql(admin, FO_TRACKING, { id: s.fulfillmentOrderId }).catch(() => null);
    // Only this box's label: an order shipped in parts (e.g. in-stock items in
    // May, the pre-order now) keeps the earlier shipments on the same
    // fulfillment order. Those were created before this box was packed.
    const nodes = data?.fulfillmentOrder?.fulfillments?.nodes ?? [];
    const since = fresh.packedAt ?? s.packedAt;
    const cutoff = since ? new Date(since).getTime() - 10 * 60 * 1000 : null;
    let all = cutoff === null ? nodes : nodes.filter((f) => Date.parse(f.createdAt) >= cutoff);
    // No packing time to go by (or the label predates it): just the newest shipment
    const newest = () => [...nodes].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 1);
    if (cutoff === null && all.length > 1) all = newest();
    if (!all.length && nodes.length) all = newest();
    // Voided labels leave a cancelled fulfillment behind: not a label that's going out
    const live = all.filter((f) => !["CANCELLED", "ERROR", "FAILURE"].includes(f.status));
    tracking = live.flatMap((f) => f.trackingInfo ?? []).filter((t) => t.number);
    voided = all.length - live.length;
    // More than one live shipment with tracking: probably paid for two labels
    labels = live.filter((f) => (f.trackingInfo ?? []).some((t) => t.number)).length;
    if (justNow) await logEvent(shop, {
      shipmentId: s.id,
      batchId: b.id,
      orderName: s.orderName,
      type: "label_bought",
      detail:
        (tracking.length ? tracking.map((t) => `${t.company ?? ""} ${t.number}`.trim()).join(", ") : "Fulfilled in Shopify") +
        (labels > 1 ? ` (${labels} labels on this order)` : ""),
    });
    await settleBatch(b);
  }
  return { ok: true, shipped: fresh.state === "shipped", state: fresh.state, tracking, labels, voided };
}

// ---------------------------------------------------------------------------
// Packing slips
// ---------------------------------------------------------------------------

const SLIP_ADDRESSES = `#graphql
  query ($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Order { id shippingAddress { validationResultSummary formatted(withName: true, withCompany: true) } }
    }
  }`;

// Slips for some shipments of a batch (all of it when ids is empty), queue order
export async function packingSlips(shop, admin, batchId, ids = []) {
  const b = await batchFor(shop, batchId);
  const rows = await db.shipment.findMany({
    where: { batchId: b.id, state: { in: ["batched", "packed", "labeling", "shipped"] }, ...(ids.length ? { id: { in: ids.map(Number) } } : {}) },
    orderBy: shipmentOrder("oldest"),
  });
  const bins = await binsFor(shop, rows);
  // Ship-to addresses need Shopify's customer-data approval; slips still print without them
  const addr = new Map();
  if (admin) {
    const orderIds = [...new Set(rows.map((r) => r.orderId))];
    for (let i = 0; i < orderIds.length; i += 50) {
      try {
        const res = await admin.graphql(SLIP_ADDRESSES, { variables: { ids: orderIds.slice(i, i + 50) } });
        const data = (await res.json())?.data;
        for (const n of data?.nodes ?? []) if (n?.id) addr.set(n.id, n.shippingAddress ?? null);
      } catch {
        break;
      }
    }
  }
  return {
    batch: { id: b.id, tag: b.tag, name: b.name },
    slips: rows.map((s) => {
      const a = addr.get(s.orderId);
      const n = noticeOf(s);
      return {
        id: s.id,
        orderName: s.orderName,
        barcode: `${s.orderName.replace(/^#/, "")}${s.partCount > 1 ? `-${s.partIndex}` : ""}`,
        part: s.partCount > 1 ? `${s.partIndex} of ${s.partCount}` : null,
        orderCreatedAt: s.orderCreatedAt.toISOString(),
        customerName: s.customerName,
        shippingMethod: s.mergeMethod ?? s.shippingMethod,
        shipTo: a?.formatted?.length
          ? a.formatted
          : n?.shipTo?.length
            ? n.shipTo
            : [s.customerName, [s.province, s.country].filter(Boolean).join(", ")].filter(Boolean),
        note: n?.note ?? s.orderNote ?? null,
        addressWarning: ["WARNING", "ERROR"].includes(a?.validationResultSummary) ? a.validationResultSummary : (n?.address?.level ?? null),
        lines: boxLinesOf(s).map((l) => ({ title: l.title, variantTitle: l.variantTitle, qty: l.quantity, sku: l.sku, bin: bins.get(l.variantId) ?? null, from: l.from ?? null, freebie: Boolean(l.freebie) })),
        mergedWith: [...new Set(json(s.mergedLines, []).map((l) => l.fromOrderName))],
        hazmat: Boolean(s.hazmat),
      };
    }),
  };
}

export { staffKeyOf };

// Someone allowed to buy bulk labels anyway did, despite these reasons: on the record
export async function logBulkLabelOverride(shop, batchId, user) {
  const q = await packQueue(shop, batchId);
  const what = q.bulk.reasons.map((r) => BULK_REASON_TEXT[r.code]?.(r) ?? r.code).join("; ");
  await logEvent(shop, { batchId: q.batch.id, type: "bulk_labels_override", detail: `${q.batch.tag}: bulk labels opened anyway${what ? ` (${what})` : ""}`, user });
  return { reasons: q.bulk.reasons.length };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export const BULK_REASON_TEXT = {
  address: (r) => `${plural(r.count, "address", "addresses")} flagged by Shopify`,
  unpacked: (r) => `${plural(r.count, "box", "boxes")} not packed`,
  mixed: (r) => `${plural(r.count, "box holds", "boxes hold")} different items`,
  tagsOff: () => "Packed tag off",
  tagging: (r) => `${plural(r.count, "order", "orders")} still being tagged`,
};
