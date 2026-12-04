import crypto from "node:crypto";
import db from "./db.server";
import { ShippingError, getShippingSettings, hazmatTagOf, isSandboxShop, logEvent, releaseHold } from "./shipping.server";
import { labelConfig, packageFor } from "./labels.server";
import { errorMessage, gql } from "./preorders.server";
import { accessToken, errorText, stampsApi, stampsEnv } from "./stamps.server";

// ---------------------------------------------------------------------------
// Limited Quantity hazmat (perfume, nail polish, aerosols…)
//
// - Products tagged hazmat-ltdqty (the tag is a Shipping setting) flag every
//   box holding them (refreshReadiness sets Shipment.hazmat).
// - Shopify Shipping can't sell hazmat labels, so these boxes get their USPS
//   Ground Advantage label from the Stamps.com account, declared as hazardous
//   materials. The order is then fulfilled in Shopify with that tracking.
// - The Limited Quantity mark (the black-and-white diamond) prints as its own
//   label: reduced size on 4 × 6, full 100 mm on Letter.
// ---------------------------------------------------------------------------

const REQUEST_MS = 45_000;
const SERVICE = "usps_ground_advantage";
const WEIGHT = { lb: "pound", oz: "ounce", kg: "kilogram", g: "gram" };
const DIM = { in: "inch", cm: "centimeter" };
const storeDay = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
const json = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

const ADDRESS = `#graphql
  query HazmatAddress($id: ID!) {
    order(id: $id) {
      id
      email
      shippingAddress { name company address1 address2 city provinceCode zip countryCodeV2 phone }
    }
  }`;

const FULFILL = `#graphql
  mutation HazmatFulfil($f: FulfillmentInput!) {
    fulfillmentCreate(fulfillment: $f) {
      fulfillment { id status }
      userErrors { field message }
    }
  }`;

const trackUrl = (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(n)}`;

// What the pack bench needs to know about hazmat labels here
export async function hazmatStatus(shop) {
  const c = await db.stampsConnection.findUnique({ where: { shop } });
  const settings = await getShippingSettings(shop);
  return {
    tag: hazmatTagOf(settings),
    stampsConnected: Boolean(c?.refreshToken && c.env === stampsEnv()),
    stampsEnv: stampsEnv(),
    fromZip: c?.fromZip ?? null,
  };
}

// The request body for Stamps.com: USPS Ground Advantage, declared hazardous
export function stampsLabelBody(s, from, to, pkg) {
  const p = {
    packaging_type: "package",
    weight: Number(pkg.weight.value),
    weight_unit: WEIGHT[pkg.weight.unit] ?? "pound",
  };
  if (pkg.box?.l > 0) Object.assign(p, { length: Number(pkg.box.l), width: Number(pkg.box.w), height: Number(pkg.box.h), dimension_unit: DIM[pkg.box.dimUnit] ?? "inch" });
  return {
    from_address: {
      company_name: from.fromName ?? undefined,
      address_line1: from.fromLine1 ?? undefined,
      city: from.fromCity ?? undefined,
      state_province: from.fromState ?? undefined,
      postal_code: from.fromZip,
      country_code: from.fromCountry ?? "US",
    },
    to_address: {
      name: to.name ?? undefined,
      company_name: to.company ?? undefined,
      address_line1: to.address1 ?? undefined,
      address_line2: to.address2 ?? undefined,
      city: to.city ?? undefined,
      state_province: to.provinceCode ?? undefined,
      postal_code: to.zip ?? undefined,
      country_code: to.countryCodeV2,
      phone: to.phone ?? undefined,
    },
    service_type: SERVICE,
    package: p,
    ship_date: storeDay(),
    advanced_options: { special_handling: { special_contents_type: "hazardous_materials" } },
    label_options: { label_size: "4x6", label_format: "pdf", label_output_type: "base64" },
  };
}

// The label file from Stamps.com's answer: base64 in the answer, or a link to fetch
async function labelBytes(item, token) {
  const inline = item?.label_data ?? item?.data ?? item?.base64 ?? item?.contents ?? null;
  if (typeof inline === "string" && inline.length > 100) return Buffer.from(inline.replace(/^data:[^,]+,/, ""), "base64");
  const href = item?.href ?? item?.url ?? null;
  if (!href) throw new ShippingError("Stamps.com didn't send the label file.");
  if (/^data:/.test(href)) return Buffer.from(href.replace(/^data:[^,]+,/, ""), "base64");
  let res = await fetch(href, { signal: AbortSignal.timeout(REQUEST_MS) });
  if (res.status === 401 || res.status === 403) res = await fetch(href, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(REQUEST_MS) });
  if (!res.ok) throw new ShippingError(`The label file couldn't be downloaded from Stamps.com (${res.status}).`);
  return Buffer.from(await res.arrayBuffer());
}

async function buyFromStamps(shop, body, idemKey) {
  const { token } = await accessToken(shop);
  let res;
  let text = "";
  try {
    res = await fetch(`${stampsApi()}/v1/labels`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json", "Idempotency-Key": idemKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    text = await res.text();
  } catch (e) {
    throw new ShippingError(e?.name === "TimeoutError" ? "Stamps.com didn't answer in time. Try again (you won't be charged twice)." : `Couldn't reach Stamps.com: ${e?.message ?? e}`);
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const e = new ShippingError(`Stamps.com didn't sell the label: ${errorText(data, text)}`);
    // A clear refusal (4xx): nothing was bought, so the next try is a new request
    e.definite = res.status >= 400 && res.status < 500 && res.status !== 409 && res.status !== 429;
    throw e;
  }
  const item = (data?.labels ?? [])[0];
  const bytes = await labelBytes(item, token);
  return {
    labelId: data?.label_id ? String(data.label_id) : null,
    tracking: data?.tracking_number ? String(data.tracking_number) : null,
    service: data?.service_type ?? SERVICE,
    cost: data?.shipment_cost?.total_amount != null ? Number(data.shipment_cost.total_amount) : null,
    format: /zpl/i.test(item?.format ?? item?.label_format ?? "") ? "ZPL" : "PDF",
    bytes,
  };
}

// Buys the hazmat label for one packed box and fulfils the order with its tracking.
// Safe to retry: a bought label is reused, and the purchase itself is idempotent.
export async function buyHazmatLabel(shop, admin, batchId, shipmentId, user, { notify = null } = {}) {
  const s = await db.shipment.findFirst({ where: { shop, id: Number(shipmentId), batchId: Number(batchId) } });
  if (!s) throw new ShippingError("That box isn't in this batch.");
  if (isSandboxShop(shop)) throw new ShippingError("Labels can't be bought in the sandbox.");
  if (s.state === "shipped") return { ok: true, already: true, orderName: s.orderName, tracking: json(s.labelTracking, []) };
  if (s.state !== "packed") throw new ShippingError(`Pack ${s.orderName} first.`);
  if (s.otherHold) throw new ShippingError(`${s.orderName} is on hold in Shopify (${s.otherHold}). Release that hold first.`);

  let row = await db.carrierLabel.findFirst({ where: { shop, shipmentId: s.id, status: { in: ["buying", "bought"] } }, orderBy: { id: "desc" } });
  if (!row || row.status === "buying") {
    const cfg = await labelConfig(shop);
    const pkg = packageFor(s, cfg);
    if (!pkg.weight || !(pkg.weight.value > 0)) throw new ShippingError("Weigh the box and enter its weight first.");
    const from = await db.stampsConnection.findUnique({ where: { shop } });
    if (!from?.refreshToken || from.env !== stampsEnv()) throw new ShippingError("Connect the Stamps.com account first (Settings → Debug → Label rate test).");
    if (!from.fromZip) throw new ShippingError("Enter the ship-from address for Stamps.com first (Label rate test page).");
    const to = (await gql(admin, ADDRESS, { id: s.orderId }))?.order?.shippingAddress;
    if (!to?.zip) throw new ShippingError(`${s.orderName} has no shipping address in Shopify.`);
    if (to.countryCodeV2 !== "US") throw new ShippingError("Limited Quantity hazmat can only go by ground inside the US.");
    row ??= await db.carrierLabel.create({ data: { shop, shipmentId: s.id, provider: "stamps", status: "buying", idemKey: crypto.randomUUID(), createdBy: user?.name ?? null } });
    let got;
    try {
      got = await buyFromStamps(shop, stampsLabelBody(s, from, to, pkg), row.idemKey);
    } catch (e) {
      const msg = e instanceof ShippingError ? e.message : errorMessage(e);
      // Refused: closed. Timed out or a server error: kept, so a retry reuses its
      // Idempotency-Key and can't buy a second label
      await db.carrierLabel.update({ where: { id: row.id }, data: { error: msg.slice(0, 500), ...(e?.definite ? { status: "failed" } : {}) } });
      await db.shipment.update({ where: { id: s.id }, data: { labelStatus: "failed", labelError: msg.slice(0, 500) } });
      await logEvent(shop, { shipmentId: s.id, batchId: s.batchId, orderName: s.orderName, type: "label_failed", detail: `Hazmat label: ${msg}`, user });
      return { ok: false, orderName: s.orderName, error: msg };
    }
    if (!got.tracking) {
      await db.carrierLabel.update({ where: { id: row.id }, data: { error: "No tracking number came back" } });
      return { ok: false, orderName: s.orderName, error: "Stamps.com didn't return a tracking number. Check the label in Stamps.com before trying again." };
    }
    row = await db.carrierLabel.update({
      where: { id: row.id },
      data: { status: "bought", labelId: got.labelId, tracking: got.tracking, service: got.service, cost: got.cost, format: got.format, data: got.bytes.toString("base64"), error: null },
    });
    const tracking = [{ company: "USPS", number: got.tracking, url: trackUrl(got.tracking) }];
    await db.shipment.update({
      where: { id: s.id },
      data: { labelStatus: "bought", labelId: `stamps:${row.id}`, labelTracking: JSON.stringify(tracking), labelBoughtAt: new Date(), labelBoughtBy: user?.name ?? null, labelError: null },
    });
    await logEvent(shop, {
      shipmentId: s.id,
      batchId: s.batchId,
      orderName: s.orderName,
      type: "label_bought",
      detail: `USPS ${got.tracking}, hazmat Limited Quantity via Stamps.com${got.cost != null ? ` ($${got.cost.toFixed(2)})` : ""}`,
      user,
    });
  }

  // Fulfil in Shopify with that tracking (an app hold comes off first)
  if (!row.fulfillmentId) {
    const fresh = await db.shipment.findUnique({ where: { id: s.id } });
    if (fresh.appHoldId) {
      try {
        await releaseHold(admin, fresh);
        await db.shipment.update({ where: { id: s.id }, data: { appHoldId: null, holdError: null } });
      } catch (e) {
        return { ok: false, orderName: s.orderName, bought: true, error: `The label is bought, but Shopify's hold couldn't be released: ${errorMessage(e)}. Try again.` };
      }
    }
    const cfg = await labelConfig(shop);
    const r = (
      await gql(admin, FULFILL, {
        f: {
          lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: s.fulfillmentOrderId }],
          trackingInfo: { company: "USPS", number: row.tracking, url: trackUrl(row.tracking) },
          notifyCustomer: notify ?? cfg.notify,
        },
      })
    )?.fulfillmentCreate;
    if (r?.userErrors?.length || !r?.fulfillment?.id) {
      const msg = r?.userErrors?.map((e) => e.message).join("; ") || "Shopify didn't mark it shipped.";
      return { ok: false, orderName: s.orderName, bought: true, error: `The label is bought (USPS ${row.tracking}), but ${msg} Try again to mark it shipped.` };
    }
    await db.carrierLabel.update({ where: { id: row.id }, data: { fulfillmentId: r.fulfillment.id } });
  }
  // The usual after-label steps: sync, merged orders' tracking, batch status
  const { labelCheck } = await import("./pack.server");
  const check = await labelCheck(shop, admin, batchId, s.id);
  return { ok: true, orderName: s.orderName, tracking: [{ company: "USPS", number: row.tracking, url: trackUrl(row.tracking) }], shipped: check.shipped };
}

// The bought label's file (stored here: Shopify doesn't have it)
export async function hazmatLabelFile(shop, s) {
  const id = Number(String(s.labelId ?? "").replace(/^stamps:/, ""));
  const row = id ? await db.carrierLabel.findFirst({ where: { shop, id, shipmentId: s.id, status: "bought" } }) : null;
  if (!row?.data) throw new ShippingError("The hazmat label's file isn't stored. Reprint it from Stamps.com.");
  return { format: row.format === "ZPL" ? "ZPL" : "PDF", bytes: Buffer.from(row.data, "base64") };
}

// ---------------------------------------------------------------------------
// The Limited Quantity mark
// ---------------------------------------------------------------------------

const MM = 72 / 25.4; // points per mm

// Draws the mark centred at (cx, cy) with sides of `side` mm: a diamond with
// black top and bottom, a white middle band, and a black border (49 CFR 172.315)
function drawMark(page, rgb, cx, cy, side) {
  const half = (side * MM) / Math.SQRT2; // centre to corner
  const border = Math.max(2, side * 0.04) * MM;
  const corner = (r) => `M ${cx} ${cy + r} L ${cx + r} ${cy} L ${cx} ${cy - r} L ${cx - r} ${cy} Z`;
  // pdf-lib's drawSvgPath flips y around the given origin; draw with absolute coordinates via x/y = 0
  page.drawSvgPath(corner(half), { x: 0, y: page.getHeight(), color: rgb(0, 0, 0) });
  // White middle: the inner diamond cut to a horizontal band (half the inner height)
  const inner = half - border * Math.SQRT2;
  const band = inner / 2;
  const w = inner - band; // half-width of the inner diamond at the band's edge
  const hex = `M ${cx - inner} ${cy} L ${cx - w} ${cy - band} L ${cx + w} ${cy - band} L ${cx + inner} ${cy} L ${cx + w} ${cy + band} L ${cx - w} ${cy + band} Z`;
  page.drawSvgPath(hex, { x: 0, y: page.getHeight(), color: rgb(1, 1, 1) });
}

// A page with the mark (and the endorsement under it). size: "4x6" | "letter"
export async function hazmatMarkPdf({ size = "4x6", orderName = null } = {}) {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const [W, H] = size === "letter" ? [612, 792] : [288, 432];
  const page = doc.addPage([W, H]);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  // Biggest that fits: full 100 mm on Letter; on a 4-inch label about 70 mm
  // (the reduced size, for packages too small for the full mark)
  const side = size === "letter" ? 100 : Math.floor(((W - 14) / MM) / Math.SQRT2);
  const span = (side * MM) * Math.SQRT2;
  // pdf-lib's SVG paths use top-left origin coordinates when drawn at y = page height
  const cy = 18 + span / 2;
  drawMark(page, rgb, W / 2, cy, side);
  const text = (t, y, f, sz) => page.drawText(t, { x: (W - f.widthOfTextAtSize(t, sz)) / 2, y: H - y, size: sz, font: f, color: rgb(0, 0, 0) });
  let y = cy + span / 2 + 30;
  text("RETURN SERVICE REQUESTED", y, bold, size === "letter" ? 18 : 14);
  y += size === "letter" ? 26 : 20;
  text("Limited Quantity · Ground only", y, regular, size === "letter" ? 12 : 10);
  if (orderName) text(`Order ${orderName}`, y + (size === "letter" ? 18 : 14), regular, size === "letter" ? 11 : 9);
  if (size !== "letter") text(`Mark: ${side} mm sides (reduced size, small packages)`, H - 10, regular, 7);
  return Buffer.from(await doc.save());
}
