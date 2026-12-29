import { randomBytes } from "node:crypto";
import db from "./db.server";
import { emailCode, retryCodeEmails } from "./loyalty-email.server";
import { dayInStore, errorMessage, gql } from "./preorders.server";

// ---------------------------------------------------------------------------
// Loyalty program. From the open date (Jan 1, 2027 by default) every customer
// is a member: enrolled automatically at their first order or when they visit
// signed in, with the joining bonus on their first order. Before it (or with
// the date cleared) it's invite-only: only members added by staff or through
// the private join link earn, see or spend points.
//
// Points live in a ledger (LoyaltyEntry). The member row keeps totals for
// quick reads; recount() rebuilds them from the ledger after every change.
//   - Orders: 5 points per $ (setting), on the subtotal after
//     discounts (no shipping, tax or gift cards). Pending until the order ships
//     (or is paid, by setting); recalculated when the order is edited or
//     refunded, and taken back if it's cancelled.
//   - Bonuses: joining, birthday (once a year), following on social (once each).
//   - Rewards: points for a one-time Shopify discount code that only this
//     customer can use.
//   - VIP tiers: by spend this calendar year (store time), from January 1.
//     Everyone starts the year in the first tier. Tiers don't change earning;
//     each member's tier goes on their Shopify customer record as a tag (the
//     tier's name, e.g. "Momobean"; none for the first tier, which is
//     everyone), so tier-only sales can target a customer segment.
//   - Points are called Yiggybeans (setting).
// ---------------------------------------------------------------------------

export class LoyaltyError extends Error {}

export const customerKey = (id) => {
  const s = String(id ?? "").split("/").pop();
  return /^\d+$/.test(s) ? s : null;
};
const customerGid = (key) => `gid://shopify/Customer/${key}`;
const json = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};
const round2 = (n) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const DEFAULT_TIERS = [
  { id: "bronze", name: "Babybean", threshold: 0, perks: "200 free Yiggybeans welcome bonus with your first order", codePercent: null },
  { id: "silver", name: "Momobean", threshold: 250, perks: "Everything above + an exclusive one-time 10% off code", codePercent: 10 },
  { id: "gold", name: "Dangobean", threshold: 500, perks: "Everything above + an exclusive one-time 20% off code", codePercent: 20 },
  { id: "sobean", name: "Sobean", threshold: 1000, perks: "Everything above + exclusive pre-sale access", codePercent: null },
  { id: "yiggybean", name: "Yiggybean", threshold: 2500, perks: "Everything above + a gift at the end of the year", codePercent: null },
];
// A tier's code: given once each calendar year to members who reach the tier
// (or pass it), good for a year
const TIER_CODE_DAYS = 365;
const pct = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : null;
};
// Tier pictures that come with the app (public/loyalty/tiers/<key>.png). A
// tier uses the one named like it unless another is chosen, or an https link.
export const TIER_ART = ["babybean", "momobean", "dangobean", "sobean", "yiggybean"];
const appUrl = () => (process.env.SHOPIFY_APP_URL ?? "").replace(/\/$/, "");
const tierImage = (t) => {
  const chosen = String(t.image ?? "").trim().replace(/^dongobean$/, "dangobean");
  if (chosen === "none") return { image: "none", imageUrl: null };
  if (/^https:\/\/\S+$/.test(chosen)) return { image: chosen, imageUrl: chosen };
  const key = TIER_ART.includes(chosen) ? chosen : TIER_ART.find((k) => k === String(t.name ?? "").trim().toLowerCase()) ?? null;
  return { image: TIER_ART.includes(chosen) ? chosen : "", imageUrl: key ? `${appUrl()}/loyalty/tiers/${key}.png` : null };
};

// Every customer is a member from this day unless the setting says otherwise
export const DEFAULT_OPEN_FROM = "2027-01-01";
// Reward types: "amount" ($ off), "percent" (% off; amount is the percent) and
// "cashout" (every whole step of points becomes $ off in one code: points per
// amount dollars, e.g. 100 per $1)
export const REWARD_TYPES = ["cashout", "amount", "percent"];
export const DEFAULT_REWARDS = [
  { id: "r1", type: "cashout", name: "Cash out", points: 100, amount: 1, minSubtotal: null },
  { id: "r10", type: "percent", name: "10% off", points: 1000, amount: 10, minSubtotal: null },
];

export async function getLoyaltySettings(shop, fresh = null) {
  const st = fresh ?? (await db.loyaltySettings.upsert({ where: { shop }, create: { shop }, update: {} }));
  // The 2027 tiers: a program still on the old Bronze / Silver / Gold moves to
  // the five bean tiers. Silver ($250) and Gold ($500) keep their ids as
  // Momobean and Dangobean, so sales aimed at them carry on.
  const saved = json(st.tiers, null);
  if (Array.isArray(saved) && saved.map((t) => String(t.name).trim().toLowerCase()).sort().join() === "bronze,gold,silver") {
    const perks = Object.fromEntries(saved.map((t) => [t.id, t.perks ?? ""]));
    const tiers = DEFAULT_TIERS.map((t) => ({ ...t, perks: /bronze|silver|gold/i.test(perks[t.id] ?? "") ? "" : perks[t.id] ?? t.perks }));
    console.log(`[loyalty] ${shop}: tiers moved to ${tiers.map((t) => t.name).join(", ")}`);
    return db.loyaltySettings.update({ where: { shop }, data: { tiers: JSON.stringify(tiers) } });
  }
  // Tier perks and codes: tiers saved before they existed get the standard
  // ones (perks already written are kept)
  if (Array.isArray(saved) && saved.length && !saved.some((t) => "codePercent" in t)) {
    const std = Object.fromEntries(DEFAULT_TIERS.map((t) => [t.id, t]));
    const tiers = saved.map((t) => ({ ...t, perks: String(t.perks ?? "").trim() || std[t.id]?.perks || "", codePercent: std[t.id]?.codePercent ?? null }));
    console.log(`[loyalty] ${shop}: tier perks and codes added`);
    return getLoyaltySettings(shop, await db.loyaltySettings.update({ where: { shop }, data: { tiers: JSON.stringify(tiers) } }));
  }
  // Rewards from before reward types: "$10 off" becomes 10% off (same
  // points) and "$1 off" becomes cash out (every 100 points = $1, in one code)
  const savedRewards = json(st.rewards, null);
  if (Array.isArray(savedRewards) && savedRewards.length && !savedRewards.some((r) => "type" in r)) {
    const rewards = savedRewards.map((r) => {
      const amt = Number(r.amount);
      if (amt === 10 && /^\$?10(\.00)? off$/i.test(String(r.name).trim())) return { ...r, type: "percent", name: "10% off", amount: 10 };
      if (amt === 1 && /^\$?1(\.00)? off$/i.test(String(r.name).trim())) return { ...r, type: "cashout", name: "Cash out" };
      return { ...r, type: "amount" };
    });
    console.log(`[loyalty] ${shop}: rewards moved to types (10% off, cash out)`);
    return getLoyaltySettings(shop, await db.loyaltySettings.update({ where: { shop }, data: { rewards: JSON.stringify(rewards) } }));
  }
  // "Dongobean" was a typo for Dangobean (tags and sales follow the new name)
  if (Array.isArray(saved) && saved.some((t) => /^dongobean$/i.test(String(t.name).trim()) || t.image === "dongobean")) {
    const tiers = saved.map((t) => ({
      ...t,
      name: /^dongobean$/i.test(String(t.name).trim()) ? "Dangobean" : t.name,
      ...(t.image === "dongobean" ? { image: "dangobean" } : {}),
    }));
    console.log(`[loyalty] ${shop}: Dongobean renamed Dangobean`);
    return db.loyaltySettings.update({ where: { shop }, data: { tiers: JSON.stringify(tiers) } });
  }
  return st;
}

// The settings in a usable shape (lists parsed, sorted, defaults filled in)
export function programOf(st) {
  const tiers = (json(st.tiers, null) ?? DEFAULT_TIERS)
    .map((t) => ({ id: String(t.id), name: String(t.name), threshold: Number(t.threshold) || 0, perks: t.perks ?? "", codePercent: pct(t.codePercent), ...tierImage(t) }))
    .sort((a, b) => a.threshold - b.threshold);
  const rewards = (json(st.rewards, null) ?? DEFAULT_REWARDS)
    .map((r) => ({
      id: String(r.id),
      type: REWARD_TYPES.includes(r.type) ? r.type : "amount",
      name: String(r.name),
      points: Math.round(Number(r.points)) || 0,
      amount: Number(r.amount) || 0,
      minSubtotal: r.minSubtotal ? Number(r.minSubtotal) : null,
    }))
    .filter((r) => r.points > 0 && r.amount > 0 && (r.type !== "percent" || r.amount <= 100))
    // Cash out first, then by points
    .sort((a, b) => (b.type === "cashout") - (a.type === "cashout") || a.points - b.points);
  const socials = (json(st.socials, null) ?? [])
    .map((x) => ({ id: String(x.id), label: String(x.label), url: String(x.url), points: Math.round(Number(x.points)) || 0 }))
    .filter((x) => x.label && /^https:\/\//.test(x.url) && x.points > 0);
  return {
    enabled: st.enabled,
    programName: st.programName || "Rewards",
    rate: Number(st.pointsPerDollar) || 0,
    earnOn: st.earnOn === "paid" ? "paid" : "shipped",
    joinBonus: st.joinBonus,
    birthdayBonus: st.birthdayBonus,
    socials,
    tiers: tiers.length ? tiers : DEFAULT_TIERS,
    rewards,
    pointsName: st.pointsName || "Yiggybeans",
    pointName: st.pointName || "Yiggybean",
    // "YYYY-MM-DD" from which every customer is a member; null: invite-only
    openFrom: st.openFrom === "-" ? null : /^\d{4}-\d{2}-\d{2}$/.test(st.openFrom ?? "") ? st.openFrom : DEFAULT_OPEN_FROM,
    currency: st.currency || "USD",
  };
}

export async function getProgram(shop) {
  return programOf(await getLoyaltySettings(shop));
}

const listInput = (raw, max) => {
  const v = typeof raw === "string" ? json(raw, null) : raw;
  if (!Array.isArray(v)) throw new LoyaltyError("A list couldn't be read.");
  if (v.length > max) throw new LoyaltyError(`Up to ${max} items.`);
  return v;
};
const id = () => randomBytes(4).toString("hex");

export async function saveLoyaltySettings(shop, input, user) {
  const num = (v, min, max, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new LoyaltyError(`${name} should be between ${min} and ${max}.`);
    return n;
  };
  const tiers = listInput(input.tiers, 10).map((t) => ({
    id: String(t.id || id()),
    name: String(t.name ?? "").trim().slice(0, 40),
    threshold: num(t.threshold, 0, 1000000, "Tier spend"),
    perks: String(t.perks ?? "").trim().slice(0, 200),
    // % off code for reaching the tier (none: null)
    codePercent: String(t.codePercent ?? "").trim() === "" ? null : pct(t.codePercent) ?? (() => { throw new LoyaltyError("A tier's code should be 1–100% off, or empty for none."); })(),
    // "" = the picture named like the tier; a built-in key, "none", or an https link
    image: (() => {
      const v = String(t.image ?? "").trim();
      return TIER_ART.includes(v) || v === "none" || /^https:\/\/\S{1,500}$/.test(v) ? v : "";
    })(),
  }));
  if (!tiers.length) throw new LoyaltyError("Keep at least one tier.");
  if (tiers.some((t) => !t.name)) throw new LoyaltyError("Every tier needs a name.");
  if (!tiers.some((t) => t.threshold === 0)) throw new LoyaltyError("One tier needs to start at $0, so every member has a tier.");
  const rewards = listInput(input.rewards, 20).map((r) => {
    const type = REWARD_TYPES.includes(r.type) ? r.type : "amount";
    return {
      id: String(r.id || id()),
      type,
      name: String(r.name ?? "").trim().slice(0, 60),
      points: Math.round(num(r.points, 1, 10000000, "Reward points")),
      amount: type === "percent" ? Math.round(num(r.amount, 1, 100, "Reward % off")) : round2(num(r.amount, 0.01, 100000, "Reward amount")),
      minSubtotal: r.minSubtotal === "" || r.minSubtotal == null ? null : round2(num(r.minSubtotal, 0, 100000, "Minimum order")),
    };
  });
  if (rewards.filter((r) => r.type === "cashout").length > 1) throw new LoyaltyError("Keep just one cash-out reward.");
  if (rewards.some((r) => !r.name)) throw new LoyaltyError("Every reward needs a name.");
  const socials = listInput(input.socials, 10).map((x) => ({
    id: String(x.id || id()),
    label: String(x.label ?? "").trim().slice(0, 60),
    url: String(x.url ?? "").trim(),
    points: Math.round(num(x.points, 1, 100000, "Social points")),
  }));
  if (socials.some((x) => !x.label || !/^https:\/\/\S+$/.test(x.url))) throw new LoyaltyError("Each social needs a label and a link starting https://");
  const data = {
    enabled: Boolean(input.enabled),
    programName: String(input.programName ?? "").trim().slice(0, 60) || "Rewards",
    pointsPerDollar: num(input.pointsPerDollar, 0, 1000, "Points per $1"),
    earnOn: input.earnOn === "paid" ? "paid" : "shipped",
    joinBonus: Math.round(num(input.joinBonus, 0, 1000000, "Joining bonus")),
    birthdayBonus: Math.round(num(input.birthdayBonus, 0, 1000000, "Birthday bonus")),
    pointsName: String(input.pointsName ?? "").trim().slice(0, 30) || "Yiggybeans",
    pointName: String(input.pointName ?? "").trim().slice(0, 30) || "Yiggybean",
    ...(input.openFrom === undefined
      ? {}
      : { openFrom: /^\d{4}-\d{2}-\d{2}$/.test(String(input.openFrom ?? "").trim()) ? String(input.openFrom).trim() : "-" }),
    tiers: JSON.stringify(tiers),
    rewards: JSON.stringify(rewards),
    socials: JSON.stringify(socials),
  };
  await getLoyaltySettings(shop);
  await db.loyaltySettings.update({ where: { shop }, data });
  console.log(`[loyalty] ${shop}: settings saved by ${user?.name ?? "staff"}`);
  // Tier names or thresholds may have moved
  const members = await db.loyaltyMember.findMany({ where: { shop, status: "active" }, select: { customerId: true } });
  for (const m of members) await recount(shop, m.customerId);
  kickTierTags(shop);
  return getProgram(shop);
}

// The shop's currency, read once (for "$5 off")
export async function ensureCurrency(shop, admin) {
  const st = await getLoyaltySettings(shop);
  if (st.currency || !admin) return st.currency || "USD";
  try {
    const data = await gql(admin, `#graphql
      query LoyaltyShopCurrency { shop { currencyCode } }`);
    const c = data?.shop?.currencyCode;
    if (c) await db.loyaltySettings.update({ where: { shop }, data: { currency: c } });
    return c || "USD";
  } catch {
    return "USD";
  }
}

export const money = (amount, currency = "USD") =>
  new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: Number.isInteger(amount) ? 0 : 2 }).format(amount);

// ---------------------------------------------------------------------------
// Totals and tiers
// ---------------------------------------------------------------------------

export function tierFor(spend, tiers) {
  let t = tiers[0];
  for (const x of tiers) if (spend >= x.threshold) t = x;
  return t;
}

// The calendar year (in the store's time zone) an order counts towards
const yearOf = (date) => dayInStore(date).slice(0, 4);

// Rebuilds a member's balance, pending points, lifetime points and tier from the ledger
export async function recount(shop, customerId, now = new Date()) {
  const key = customerKey(customerId);
  const member = await db.loyaltyMember.findUnique({ where: { shop_customerId: { shop, customerId: key } } });
  if (!member) return null;
  const program = await getProgram(shop);
  // Below 0 only when a refunded order's points were already spent on a code
  // that was used; new orders bring it back up
  const entries = await db.loyaltyEntry.findMany({ where: { shop, customerId: key, status: { not: "void" } } });
  const points = entries.filter((e) => e.status === "available").reduce((n, e) => n + e.points, 0);
  const pending = entries.filter((e) => e.status === "pending").reduce((n, e) => n + e.points, 0);
  const lifetime = entries.filter((e) => e.status === "available" && e.points > 0 && e.kind !== "refund_reward").reduce((n, e) => n + e.points, 0);
  // Spend this calendar year: orders placed this year that still count
  // (subtotal after discounts, without tax, shipping or gift cards)
  const year = yearOf(now);
  const tierSpend = round2(
    entries.filter((e) => (e.kind === "order" || e.kind === "spend") && e.orderedAt && yearOf(e.orderedAt) === year).reduce((n, e) => n + (e.orderSubtotal ?? 0), 0),
  );
  const tier = tierFor(tierSpend, program.tiers);
  const updated = await db.loyaltyMember.update({ where: { id: member.id }, data: { points, pending, lifetime, tierSpend, tier: tier.id } });
  if (updated.status === "active" && updated.tierTag !== tierTagOf(program, tier)) kickTierTags(shop);
  return updated;
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

export async function getMember(shop, customerId) {
  const key = customerKey(customerId);
  if (!key) return null;
  const m = await db.loyaltyMember.findUnique({ where: { shop_customerId: { shop, customerId: key } } });
  return m && m.status === "active" ? m : null;
}

const CUSTOMER = `#graphql
  query LoyaltyCustomer($id: ID!) {
    customer(id: $id) { id displayName firstName defaultEmailAddress { emailAddress } }
  }`;

// Adds (or brings back) a member, with the joining bonus the first time
export async function addMember(shop, admin, customerId, { via = "admin", user = null } = {}) {
  const key = customerKey(customerId);
  if (!key) throw new LoyaltyError("That customer couldn't be found.");
  let info = null;
  if (admin) {
    const data = await gql(admin, CUSTOMER, { id: customerGid(key) });
    info = data?.customer;
    if (!info) throw new LoyaltyError("That customer couldn't be found in Shopify.");
  }
  const details = info
    ? { email: info.defaultEmailAddress?.emailAddress?.toLowerCase() ?? null, name: info.displayName ?? null, firstName: info.firstName ?? null }
    : {};
  const existing = await db.loyaltyMember.findUnique({ where: { shop_customerId: { shop, customerId: key } } });
  let member;
  if (existing) {
    member = await db.loyaltyMember.update({
      where: { id: existing.id },
      data: { ...details, ...(existing.status !== "active" ? { status: "active", removedAt: null } : {}) },
    });
  } else {
    member = await db.loyaltyMember.create({ data: { shop, customerId: key, via, addedBy: user?.name ?? null, ...details } });
  }
  const program = await getProgram(shop);
  if (program.joinBonus > 0) await award(shop, key, { points: program.joinBonus, kind: "join", ref: "join", note: "Welcome bonus" });
  await recount(shop, key);
  return { member: await getMember(shop, key), added: !existing || existing.status !== "active" };
}

// Open to everyone: is the program open on this day (or for an order placed then)?
export const isOpen = (program, when = new Date()) => Boolean(program.openFrom && dayInStore(when) >= program.openFrom);

// Midnight at the start of a store day ("YYYY-MM-DD"), as a Date
function storeMidnight(day) {
  const guess = new Date(`${day}T08:00:00Z`); // midnight in Pacific standard time
  for (const h of [8, 7, 9, 6, 10]) {
    const d = new Date(`${day}T${String(h).padStart(2, "0")}:00:00Z`);
    if (dayInStore(d) === day && dayInStore(new Date(d.getTime() - 1)) !== day) return d;
  }
  return guess;
}

// Every customer is a member once the program is open: enrolls them (no
// bonus here: that comes with their first order). Staff-removed members stay
// out. Returns the active member or null.
export async function autoEnroll(shop, customerId, details = {}, program = null) {
  const key = customerKey(customerId);
  if (!key) return null;
  program ??= await getProgram(shop);
  if (!program.enabled || !isOpen(program)) return null;
  const clean = Object.fromEntries(Object.entries(details).filter(([, v]) => v));
  const existing = await db.loyaltyMember.findUnique({ where: { shop_customerId: { shop, customerId: key } } });
  if (existing) {
    if (existing.status !== "active") return null;
    // Fill in a name or email it didn't have yet
    const fill = Object.fromEntries(Object.entries(clean).filter(([k]) => !existing[k]));
    return Object.keys(fill).length ? db.loyaltyMember.update({ where: { id: existing.id }, data: fill }) : existing;
  }
  try {
    // Joined from the open date, so every order since then counts
    await db.loyaltyMember.create({ data: { shop, customerId: key, via: "auto", joinedAt: storeMidnight(program.openFrom), ...clean } });
  } catch (e) {
    if (e?.code !== "P2002") throw e; // enrolled at the same moment elsewhere
  }
  return recount(shop, key);
}

export async function removeMember(shop, customerId, user) {
  const key = customerKey(customerId);
  await db.loyaltyMember.updateMany({ where: { shop, customerId: key }, data: { status: "removed", removedAt: new Date() } });
  kickTierTags(shop); // takes the tier tag off
  console.log(`[loyalty] ${shop}: member ${key} removed by ${user?.name ?? "staff"}`);
}

// Adds a ledger entry once (ref makes it once-only). Returns the entry or null.
async function award(shop, customerId, { points, kind, ref = null, note = null, by = null, status = "available" }) {
  try {
    return await db.loyaltyEntry.create({
      data: { shop, customerId, points, kind, ref, note, by, status, availableAt: status === "available" ? new Date() : null },
    });
  } catch (e) {
    if (e?.code === "P2002") return null; // already given
    throw e;
  }
}

// Adds or takes away points, or (set) makes the balance exactly that number
export async function adjustPoints(shop, customerId, points, note, user, { set = false } = {}) {
  const key = customerKey(customerId);
  const raw = String(points ?? "").trim();
  const want = Math.round(Number(raw));
  if (raw === "" || !Number.isFinite(want) || Math.abs(want) > 10000000) throw new LoyaltyError(set ? "Enter the balance you want, e.g. 1500." : "Enter a number, e.g. 250 or -100.");
  if (set && want < 0) throw new LoyaltyError("A balance can't be below 0.");
  const why = String(note ?? "").trim();
  if (!why) throw new LoyaltyError("Add a short reason.");
  if (!(await getMember(shop, key))) throw new LoyaltyError("That customer isn't a member.");
  const m = await recount(shop, key);
  const n = set ? want - m.points : want;
  if (n === 0) throw new LoyaltyError(set ? "The balance is already that." : "Enter a number other than 0.");
  if (m.points + n < 0) throw new LoyaltyError(`That would take the balance below 0 (it's ${m.points.toLocaleString()}).`);
  await award(shop, key, { points: n, kind: "adjust", note: why.slice(0, 200), by: user?.name ?? null });
  return recount(shop, key);
}

// Changes what counts as spent this year (for the tier), or (set) makes it
// exactly that amount. Gives no points, and isn't shown to the customer.
export async function adjustSpend(shop, customerId, amount, note, user, { set = false } = {}) {
  const key = customerKey(customerId);
  const raw = String(amount ?? "").replace(/[$,\s]/g, "");
  const want = round2(Number(raw));
  if (raw === "" || !Number.isFinite(want) || Math.abs(want) > 10000000) throw new LoyaltyError(set ? "Enter the spend you want, e.g. 600." : "Enter an amount, e.g. 300 or -50.");
  if (set && want < 0) throw new LoyaltyError("Spend can't be below 0.");
  if (!(await getMember(shop, key))) throw new LoyaltyError("That customer isn't a member.");
  const m = await recount(shop, key);
  const delta = round2(set ? want - m.tierSpend : want);
  if (delta === 0) throw new LoyaltyError(set ? "Spend is already that." : "Enter an amount other than 0.");
  if (!set && m.tierSpend + delta < 0) throw new LoyaltyError(`That would take spend below $0 (it's ${m.tierSpend} this year).`);
  const why = String(note ?? "").trim() || (set ? `Spend set to ${want}` : "Spend adjusted");
  await db.loyaltyEntry.create({
    data: { shop, customerId: key, points: 0, kind: "spend", status: "available", availableAt: new Date(), orderSubtotal: delta, orderedAt: new Date(), note: why.slice(0, 200), by: user?.name ?? null },
  });
  return recount(shop, key);
}

// ---------------------------------------------------------------------------
// Join link (invite-only sign-up)
// ---------------------------------------------------------------------------

export async function setInvite(shop, { enabled, max, regenerate }) {
  const st = await getLoyaltySettings(shop);
  const data = { inviteEnabled: Boolean(enabled) };
  if (max !== undefined) data.inviteMax = max === "" || max == null ? null : Math.max(1, Math.round(Number(max)) || 1);
  if (regenerate || !st.inviteToken) {
    data.inviteToken = randomBytes(9).toString("base64url");
    data.inviteUses = 0;
  }
  return db.loyaltySettings.update({ where: { shop }, data });
}

export async function joinWithInvite(shop, admin, token, customerId) {
  const st = await getLoyaltySettings(shop);
  if (!st.inviteEnabled || !st.inviteToken || st.inviteToken !== token) return { ok: false, reason: "invalid" };
  const key = customerKey(customerId);
  if (await getMember(shop, key)) return { ok: true, already: true };
  if (st.inviteMax && st.inviteUses >= st.inviteMax) return { ok: false, reason: "full" };
  const r = await addMember(shop, admin, key, { via: "invite" });
  await db.loyaltySettings.update({ where: { shop }, data: { inviteUses: { increment: 1 } } });
  return { ok: true, member: r.member };
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

// What an order earns: subtotal after discounts, without gift cards; nothing if cancelled
export function orderEarning(order, rate) {
  if (order?.cancelled_at) return { subtotal: 0, points: 0 };
  let subtotal = Number(order?.current_subtotal_price ?? order?.subtotal_price ?? 0);
  for (const li of order?.line_items ?? []) {
    if (li.gift_card) subtotal -= Number(li.price || 0) * (Number(li.current_quantity ?? li.quantity) || 0);
  }
  subtotal = Math.max(0, round2(subtotal));
  if (["refunded", "voided"].includes(order?.financial_status)) return { subtotal: 0, points: 0 };
  return { subtotal, points: Math.floor(subtotal * rate + 1e-9) };
}

const isPaid = (o) => ["paid", "partially_refunded", "partially_paid"].includes(o?.financial_status);
const isShipped = (o) => o?.fulfillment_status === "fulfilled";

// orders/create and orders/updated: keeps the order's points in line with the order
export async function syncLoyaltyOrder(shop, order) {
  const key = customerKey(order?.customer?.id);
  const orderId = order?.id ? `gid://shopify/Order/${order.id}` : null;
  if (!key || !orderId) return null;
  // A reward code used on this order
  const codes = (order.discount_codes ?? []).map((d) => String(d.code ?? "").toUpperCase()).filter(Boolean);
  if (codes.length) {
    await db.loyaltyRedemption.updateMany({
      where: { shop, code: { in: codes }, status: "issued" },
      data: { status: "used", usedAt: new Date(), orderId, orderName: order.name ?? null },
    });
  }
  const program = await getProgram(shop);
  const orderedAt = new Date(order.created_at ?? order.processed_at ?? Date.now());
  // Open to everyone: an order placed since the open date enrolls its customer
  if (isOpen(program, orderedAt)) {
    const c = order.customer ?? {};
    await autoEnroll(
      shop,
      key,
      {
        email: (c.email ?? order.email ?? null)?.toLowerCase() ?? null,
        firstName: c.first_name ?? null,
        name: [c.first_name, c.last_name].filter(Boolean).join(" ") || null,
      },
      program,
    );
  }
  const member = await db.loyaltyMember.findUnique({ where: { shop_customerId: { shop, customerId: key } } });
  const base = await db.loyaltyEntry.findFirst({ where: { shop, customerId: key, kind: "order", orderId } });
  // Only orders placed while a member earn
  if (!base && (!member || member.status !== "active" || orderedAt < member.joinedAt)) return null;

  const { subtotal, points } = orderEarning(order, program.rate);
  const ready = program.earnOn === "paid" ? isPaid(order) : isShipped(order);

  if (!base) {
    if (points <= 0) return null;
    const entry = await award(shop, key, {
      points,
      kind: "order",
      ref: `order:${order.id}`,
      status: ready ? "available" : "pending",
      note: null,
    });
    if (entry) {
      await db.loyaltyEntry.update({
        where: { id: entry.id },
        data: { orderId, orderName: order.name ?? null, orderSubtotal: subtotal, orderedAt },
      });
      // Enrolled automatically: the joining bonus comes with their first order (once)
      if (member.via === "auto" && program.joinBonus > 0) {
        await award(shop, key, { points: program.joinBonus, kind: "join", ref: "join", note: "Welcome bonus (first order)" });
      }
    }
  } else {
    const adjustments = await db.loyaltyEntry.findMany({ where: { shop, customerId: key, kind: "order_adjust", orderId, status: { not: "void" } } });
    const adjusted = adjustments.reduce((n, e) => n + e.points, 0);
    if (base.status === "pending") {
      // Not credited yet: just change it
      await db.loyaltyEntry.update({
        where: { id: base.id },
        data: {
          points,
          orderSubtotal: subtotal,
          ...(points <= 0 ? { status: "void" } : ready ? { status: "available", availableAt: new Date() } : {}),
        },
      });
      // Shipped: its spend now counts toward tier codes
      if (points > 0 && ready) kickTierTags(shop);
    } else if (base.status === "available") {
      const diff = points - (base.points + adjusted);
      await db.loyaltyEntry.update({ where: { id: base.id }, data: { orderSubtotal: subtotal } });
      if (diff !== 0) {
        const ref = `order-adj:${order.id}:${order.updated_at ?? Date.now()}`;
        const tag = (e) => e && db.loyaltyEntry.update({ where: { id: e.id }, data: { orderId, orderName: order.name ?? null } });
        let take = diff;
        if (diff > 0) {
          // Points back (un-cancelled, edited up): first undo what was let go when the balance was 0
          const forgiven = await db.loyaltyEntry.findMany({ where: { shop, customerId: key, kind: "order_adjust", orderId, status: "forgiven" } });
          for (const f of forgiven) {
            if (take <= 0) break;
            const owed = -f.points;
            if (owed <= take) {
              await db.loyaltyEntry.update({ where: { id: f.id }, data: { status: "void" } });
              take -= owed;
            } else {
              await db.loyaltyEntry.update({ where: { id: f.id }, data: { points: f.points + take } });
              take = 0;
            }
          }
        }
        if (take < 0) {
          // Points already turned into a code that hasn't been used: the code is
          // cancelled and its points come back first. Whatever was spent on
          // codes already used is still taken, so the balance can go below 0
          // until new orders earn it back.
          const bal = Math.max(0, (await recount(shop, key))?.points ?? 0);
          if (-take > bal) await rescindCodes(shop, key, -take - bal, order.name);
        }
        const note = order.cancelled_at ? `${order.name} was cancelled` : diff < 0 ? `${order.name} was refunded or edited` : `${order.name} was edited`;
        if (take !== 0) await award(shop, key, { points: take, kind: "order_adjust", ref, note }).then(tag);
      }
    } else if (base.status === "void" && points > 0) {
      // Uncancelled / restored
      await db.loyaltyEntry.update({ where: { id: base.id }, data: { points, orderSubtotal: subtotal, status: ready ? "available" : "pending" } });
    }
  }

  return recount(shop, key);
}

// ---------------------------------------------------------------------------
// Bonuses
// ---------------------------------------------------------------------------

const BIRTHDAY = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export async function setBirthday(shop, customerId, mmdd, { staff = false } = {}) {
  const m = await getMember(shop, customerId);
  if (!m) throw new LoyaltyError("Only members can do this.");
  const v = String(mmdd ?? "").trim();
  if (!BIRTHDAY.test(v)) throw new LoyaltyError("Choose a month and day.");
  if (m.birthday && !staff) throw new LoyaltyError("Your birthday is already saved. Contact us if it needs changing.");
  await db.loyaltyMember.update({ where: { id: m.id }, data: { birthday: v } });
  await checkBirthdays(m.shop, new Date(), [m.customerId]);
  return getMember(shop, customerId);
}

// Gives the birthday bonus on the day (store time), once a year
export async function checkBirthdays(shop, now = new Date(), only = null) {
  const program = await getProgram(shop);
  if (!program.enabled || program.birthdayBonus <= 0) return 0;
  const today = dayInStore(now); // YYYY-MM-DD
  const year = Number(today.slice(0, 4));
  const mmdd = today.slice(5);
  // Feb 29 birthdays get theirs on Feb 28 in other years
  const leap = new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;
  const days = mmdd === "02-28" && !leap ? ["02-28", "02-29"] : [mmdd];
  const due = await db.loyaltyMember.findMany({
    where: { shop, status: "active", birthday: { in: days }, ...(only ? { customerId: { in: only } } : {}), OR: [{ birthdayAwardedYear: null }, { birthdayAwardedYear: { lt: year } }] },
  });
  let n = 0;
  for (const m of due) {
    const e = await award(shop, m.customerId, { points: program.birthdayBonus, kind: "birthday", ref: `birthday:${year}`, note: "Happy birthday!" });
    await db.loyaltyMember.update({ where: { id: m.id }, data: { birthdayAwardedYear: year } });
    if (e) {
      n++;
      await recount(shop, m.customerId);
    }
  }
  return n;
}

export async function claimSocial(shop, customerId, socialId) {
  const m = await getMember(shop, customerId);
  if (!m) throw new LoyaltyError("Only members can do this.");
  const program = await getProgram(shop);
  const s = program.socials.find((x) => x.id === String(socialId));
  if (!s) throw new LoyaltyError("That isn't available anymore.");
  const e = await award(shop, m.customerId, { points: s.points, kind: "social", ref: `social:${s.id}`, note: s.label });
  await recount(shop, m.customerId);
  return { awarded: Boolean(e), points: e ? s.points : 0 };
}

// ---------------------------------------------------------------------------
// Rewards: points for a one-time discount code
// ---------------------------------------------------------------------------

const DISCOUNT_CREATE = `#graphql
  mutation LoyaltyDiscountCreate($discount: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $discount) {
      codeDiscountNode { id }
      userErrors { field message }
    }
  }`;

const DISCOUNT_DELETE = `#graphql
  mutation LoyaltyDiscountDelete($id: ID!) {
    discountCodeDelete(id: $id) {
      deletedCodeDiscountId
      userErrors { field message }
    }
  }`;

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function newCode() {
  const b = randomBytes(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_CHARS[b[i] % CODE_CHARS.length];
  return `MB-${s.slice(0, 4)}-${s.slice(4)}`;
}

const locks = new Map(); // one redemption at a time per customer
async function withLock(key, fn) {
  while (locks.get(key)) await locks.get(key);
  let release;
  locks.set(key, new Promise((r) => (release = r)));
  try {
    return await fn();
  } finally {
    locks.delete(key);
    release();
  }
}

export async function redeem(shop, admin, customerId, rewardId) {
  const key = customerKey(customerId);
  return withLock(`${shop}|${key}`, async () => {
    const m = await recount(shop, key);
    if (!m || m.status !== "active") throw new LoyaltyError("Only members can do this.");
    const program = await getProgram(shop);
    if (!program.enabled) throw new LoyaltyError("Rewards are paused right now.");
    const offer = offerFor(program.rewards.find((r) => r.id === String(rewardId)), m.points);
    if (!offer) throw new LoyaltyError("That reward isn't available anymore.");
    if (offer.short > 0) throw new LoyaltyError(`You need ${offer.short.toLocaleString()} more ${program.pointsName} for this.`);
    const reward = { ...offer.reward, name: offer.name, points: offer.points };
    const percent = reward.type === "percent";

    const code = newCode();
    const entry = await award(shop, key, { points: -reward.points, kind: "redeem", note: reward.name });
    const red = await db.loyaltyRedemption.create({
      // amount: dollars off (0 for a % code)
      data: { shop, customerId: key, rewardId: reward.id, rewardName: reward.name, points: reward.points, amount: percent ? 0 : reward.amount, minSubtotal: reward.minSubtotal, code, entryId: entry.id, expiresAt: null },
    });
    await db.loyaltyEntry.update({ where: { id: entry.id }, data: { ref: `redeem:${red.id}` } });
    try {
      const data = await gql(admin, DISCOUNT_CREATE, {
        discount: {
          title: `${program.programName}: ${reward.name} for ${m.email ?? `customer ${key}`}`,
          code,
          startsAt: new Date().toISOString(),
          // Never expires
          context: { customers: { add: [customerGid(key)] } },
          customerGets: {
            value: percent ? { percentage: reward.amount / 100 } : { discountAmount: { amount: String(reward.amount), appliesOnEachItem: false } },
            items: { all: true },
          },
          ...(reward.minSubtotal ? { minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: String(reward.minSubtotal) } } } : {}),
          usageLimit: 1,
          appliesOncePerCustomer: true,
          combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
        },
      });
      const errs = data?.discountCodeBasicCreate?.userErrors ?? [];
      const discountId = data?.discountCodeBasicCreate?.codeDiscountNode?.id;
      if (errs.length || !discountId) throw new Error(errs.map((e) => e.message).join("; ") || "Shopify didn't create the code.");
      await db.loyaltyRedemption.update({ where: { id: red.id }, data: { discountId } });
    } catch (e) {
      // Give the points back
      await db.loyaltyEntry.update({ where: { id: entry.id }, data: { status: "void" } });
      await db.loyaltyRedemption.update({ where: { id: red.id }, data: { status: "failed", error: errorMessage(e).slice(0, 300) } });
      await recount(shop, key);
      console.error(`[loyalty] ${shop}: discount for ${key} failed:`, errorMessage(e));
      throw new LoyaltyError(`We couldn't create your code just now. Your ${program.pointsName} are safe; please try again in a minute.`);
    }
    const after = await recount(shop, key);
    // The code by email too, if that email is on (not waited for)
    emailCode(shop, red.id, { program }).catch(() => {});
    return { code, amount: reward.amount, rewardName: reward.name, points: after.points };
  });
}

// ---------------------------------------------------------------------------
// Tier codes: reaching a tier with a code (Momobean 10%, Dangobean 20%) gives
// a one-time code for this customer, once a calendar year. Reaching a higher
// tier first still gives the codes of the tiers below it. From the open date
// on (before it, staff can give them to a member to try it out).
// ---------------------------------------------------------------------------

async function settledSpend(shop, key, year) {
  const rows = await db.loyaltyEntry.findMany({ where: { shop, customerId: key, kind: { in: ["order", "spend"] }, status: "available" } });
  return round2(rows.filter((e) => e.orderedAt && yearOf(e.orderedAt) === year).reduce((n, e) => n + (e.orderSubtotal ?? 0), 0));
}

export async function grantTierCodes(shop, admin, { customerId = null, force = false, limit = 50, now = new Date() } = {}) {
  const program = await getProgram(shop);
  const year = yearOf(now);
  // Spend fell back below a tier this year (a cancelled or refunded order):
  // that tier's unused code from this year is taken back. Last year's codes
  // stay good when tiers start over.
  const issued = await db.loyaltyRedemption.findMany({
    where: { shop, status: "issued", rewardId: { startsWith: "tier:" }, ...(customerId ? { customerId: customerKey(customerId) } : {}) },
  });
  for (const r of issued) {
    const [, tierId, y] = r.rewardId.split(":");
    const t = program.tiers.find((x) => x.id === tierId);
    if (y !== year || !t) continue;
    const m = await recount(shop, r.customerId, now);
    if (!m || m.tierSpend >= t.threshold) continue;
    try {
      if (r.discountId) {
        const data = await gql(admin, DISCOUNT_DELETE, { id: r.discountId });
        const errs = (data?.discountCodeDelete?.userErrors ?? []).filter((e) => !/not exist|not found/i.test(e.message));
        if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
      }
      // Only if it wasn't used meanwhile
      await db.loyaltyRedemption.updateMany({ where: { id: r.id, status: "issued" }, data: { status: "revoked", error: `Spend fell below ${t.name}` } });
      console.log(`[loyalty] ${shop}: ${r.rewardName} code taken back from ${m.email ?? m.customerId} (spend now ${m.tierSpend})`);
    } catch (e) {
      console.error(`[loyalty] ${shop}: taking back ${r.code}:`, errorMessage(e));
    }
  }
  const withCode = program.tiers.filter((t) => t.codePercent);
  if (!withCode.length || (!force && (!program.enabled || !isOpen(program, now)))) return { given: 0 };
  const where = { shop, status: "active", ...(customerId ? { customerId: customerKey(customerId) } : { tierSpend: { gte: Math.min(...withCode.map((t) => t.threshold)) } }) };
  const members = await db.loyaltyMember.findMany({ where });
  let given = 0;
  for (const cand of members) {
    if (given >= limit) return { given, more: true };
    await withLock(`${shop}|${cand.customerId}`, async () => {
      const m = await recount(shop, cand.customerId, now);
      if (!m || m.status !== "active") return;
      // Codes go by settled spend: orders whose points are in (shipped, or paid
      // if points come on payment), so an order placed and cancelled before
      // shipping never makes a code
      const settled = await settledSpend(shop, m.customerId, year);
      const due = withCode.filter((t) => settled >= t.threshold);
      for (const t of due) {
        const rewardId = `tier:${t.id}:${year}`;
        // Given (or cancelled by staff) already this year; a failed one is tried
        // again, and one taken back is given again on reaching the tier again
        if (await db.loyaltyRedemption.findFirst({ where: { shop, customerId: m.customerId, rewardId, status: { in: ["issued", "used", "cancelled"] } } })) continue;
        const name = `${t.name} ${t.codePercent}% off`;
        const code = newCode();
        const expiresAt = new Date(now.getTime() + TIER_CODE_DAYS * 86400000);
        const red = await db.loyaltyRedemption.create({
          data: { shop, customerId: m.customerId, rewardId, rewardName: name, points: 0, amount: 0, code, expiresAt },
        });
        try {
          const data = await gql(admin, DISCOUNT_CREATE, {
            discount: {
              title: `${program.programName}: ${name} (${year}) for ${m.email ?? `customer ${m.customerId}`}`,
              code,
              startsAt: now.toISOString(),
              endsAt: expiresAt.toISOString(),
              context: { customers: { add: [customerGid(m.customerId)] } },
              customerGets: { value: { percentage: t.codePercent / 100 }, items: { all: true } },
              usageLimit: 1,
              appliesOncePerCustomer: true,
              combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
            },
          });
          const errs = data?.discountCodeBasicCreate?.userErrors ?? [];
          const discountId = data?.discountCodeBasicCreate?.codeDiscountNode?.id;
          if (errs.length || !discountId) throw new Error(errs.map((e) => e.message).join("; ") || "Shopify didn't create the code.");
          await db.loyaltyRedemption.update({ where: { id: red.id }, data: { discountId } });
          given++;
          console.log(`[loyalty] ${shop}: ${name} code for ${m.email ?? m.customerId}`);
          await emailCode(shop, red.id, { program });
        } catch (e) {
          await db.loyaltyRedemption.update({ where: { id: red.id }, data: { status: "failed", error: errorMessage(e).slice(0, 300) } });
          console.error(`[loyalty] ${shop}: ${name} code for ${m.customerId} failed:`, errorMessage(e));
        }
      }
    });
  }
  return { given };
}

// A refund takes back points the member has already turned into codes: their
// unused codes (newest first) are cancelled in Shopify and the points return,
// until there's enough. Returns the points freed.
async function rescindCodes(shop, key, need, orderName, admin = null) {
  const open = await db.loyaltyRedemption.findMany({ where: { shop, customerId: key, status: "issued" }, orderBy: { createdAt: "desc" } });
  const withPoints = open.filter((r) => r.points > 0).sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  if (!withPoints.length) return 0;
  if (!admin) {
    try {
      const { unauthenticated } = await import("./shopify.server");
      ({ admin } = await unauthenticated.admin(shop));
    } catch (e) {
      console.error(`[loyalty] ${shop}: can't reach Shopify to cancel codes:`, errorMessage(e));
      return 0;
    }
  }
  let freed = 0;
  for (const r of withPoints) {
    if (freed >= need) break;
    try {
      if (r.discountId) {
        const data = await gql(admin, DISCOUNT_DELETE, { id: r.discountId });
        const errs = (data?.discountCodeDelete?.userErrors ?? []).filter((e) => !/not exist|not found/i.test(e.message));
        if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
      }
      // Only if it wasn't used meanwhile
      const done = await db.loyaltyRedemption.updateMany({ where: { id: r.id, status: "issued" }, data: { status: "cancelled", error: `Taken back: ${orderName ?? "an order"} was refunded or cancelled` } });
      if (!done.count) continue;
      await award(shop, key, { points: r.points, kind: "refund_reward", ref: `refund:${r.id}`, note: `${r.code} cancelled (${orderName ?? "order"} refunded)`, by: "MonkeyBean" });
      freed += r.points;
      console.log(`[loyalty] ${shop}: ${r.code} cancelled for ${key}: ${orderName} refunded`);
    } catch (e) {
      console.error(`[loyalty] ${shop}: cancelling ${r.code}:`, errorMessage(e));
    }
  }
  return freed;
}

// What a reward is for a member with this many points: { reward, name, points
// (what it costs now), short (points still needed) }. Cash out turns every
// whole step into one $ off code: 830 points at 100 per $1 is $8 off for 800.
export function offerFor(reward, balance) {
  if (!reward) return null;
  const have = Math.max(0, Number(balance) || 0);
  if (reward.type === "cashout") {
    const steps = Math.floor(have / reward.points);
    if (steps < 1) return { reward, name: `${reward.name}: ${money$(reward.amount)} off for every ${reward.points.toLocaleString()}`, points: reward.points, short: reward.points - have };
    const dollars = round2(steps * reward.amount);
    return { reward: { ...reward, amount: dollars }, name: `${money$(dollars)} off`, points: steps * reward.points, short: 0 };
  }
  return { reward, name: reward.name, points: reward.points, short: Math.max(0, reward.points - have) };
}
const money$ = (n) => `$${Number(n) % 1 ? Number(n).toFixed(2) : Number(n)}`;

// Staff: cancel an unused code and give the points back
export async function cancelRedemption(shop, admin, redemptionId, user) {
  const red = await db.loyaltyRedemption.findFirst({ where: { shop, id: Number(redemptionId) } });
  if (!red) throw new LoyaltyError("That code couldn't be found.");
  if (red.status !== "issued") throw new LoyaltyError(`That code is already ${red.status}.`);
  if (red.discountId) {
    const data = await gql(admin, DISCOUNT_DELETE, { id: red.discountId });
    const errs = data?.discountCodeDelete?.userErrors ?? [];
    if (errs.length) throw new LoyaltyError(errs.map((e) => e.message).join("; "));
  }
  await db.loyaltyRedemption.update({ where: { id: red.id }, data: { status: "cancelled" } });
  if (red.points > 0) await award(shop, red.customerId, { points: red.points, kind: "refund_reward", ref: `refund:${red.id}`, note: `${red.code} cancelled`, by: user?.name ?? null });
  return recount(shop, red.customerId);
}

// ---------------------------------------------------------------------------
// What the storefront shows a member
// ---------------------------------------------------------------------------

const KIND_TEXT = {
  order: (e) => `Order ${e.orderName ?? ""}`.trim(),
  order_adjust: (e) => e.note ?? `Order ${e.orderName ?? ""} changed`,
  join: () => "Welcome bonus",
  birthday: () => "Birthday bonus",
  social: (e) => `Followed: ${e.note ?? "social"}`,
  redeem: (e) => `Redeemed: ${e.note ?? "reward"}`,
  refund_reward: (e) => e.note ?? "Reward cancelled and given back",
  adjust: (e) => e.note ?? "Adjustment",
  import: (e) => e.note ?? "Points carried over",
  spend: (e) => `Spend ${e.orderSubtotal >= 0 ? "+" : "−"}$${Math.abs(e.orderSubtotal ?? 0).toFixed(2)}${e.note ? ` · ${e.note}` : ""}`,
};
export const entryText = (e) => (KIND_TEXT[e.kind] ?? (() => e.note ?? e.kind))(e);

export async function memberView(shop, customerId) {
  const m = await recount(shop, customerId);
  if (!m || m.status !== "active") return null;
  const program = await getProgram(shop);
  const [entries, codes, socialsDone] = await Promise.all([
    db.loyaltyEntry.findMany({ where: { shop, customerId: m.customerId, status: { notIn: ["void", "forgiven"] }, kind: { not: "spend" } }, orderBy: { createdAt: "desc" }, take: 50 }),
    db.loyaltyRedemption.findMany({ where: { shop, customerId: m.customerId, status: { in: ["issued", "used"] } }, orderBy: { createdAt: "desc" }, take: 20 }),
    db.loyaltyEntry.findMany({ where: { shop, customerId: m.customerId, kind: { in: ["social", "join"] } }, select: { ref: true } }),
  ]);
  const tier = program.tiers.find((t) => t.id === m.tier) ?? program.tiers[0];
  const next = program.tiers.find((t) => t.threshold > m.tierSpend) ?? null;
  const done = new Set(socialsDone.map((e) => e.ref));
  const now = Date.now();
  return {
    program,
    member: {
      customerId: m.customerId,
      firstName: m.firstName,
      points: m.points,
      pending: m.pending,
      lifetime: m.lifetime,
      birthday: m.birthday,
      tierSpend: m.tierSpend,
      // The joining bonus: given, or still to come with their first order
      joinBonusDone: done.has("join"),
    },
    tier,
    next: next ? { ...next, toGo: round2(next.threshold - m.tierSpend) } : null,
    history: entries.map((e) => ({ at: e.createdAt.toISOString(), text: entryText(e), points: e.points, pending: e.status === "pending" })),
    codes: codes.map((c) => ({
      code: c.code,
      name: c.rewardName,
      amount: c.amount,
      minSubtotal: c.minSubtotal,
      status: c.status === "issued" && c.expiresAt && c.expiresAt.getTime() < now ? "expired" : c.status,
      expiresAt: c.expiresAt?.toISOString() ?? null,
      usedOn: c.orderName,
    })),
    socials: program.socials.map((s) => ({ ...s, done: done.has(`social:${s.id}`) })),
  };
}

// The header flyout: balance, tier progress, rewards to choose from, unused codes
export async function memberPanel(shop, customerId) {
  const program = await getProgram(shop);
  if (!program.enabled) return { member: false };
  await autoEnroll(shop, customerId, {}, program);
  const view = await memberView(shop, customerId);
  if (!view) return { member: false };
  const { member, tier, next } = view;
  const span = next ? next.threshold - tier.threshold : 0;
  return {
    member: true,
    programName: program.programName,
    pointsName: program.pointsName,
    pointName: program.pointName,
    firstName: member.firstName ?? null,
    points: member.points,
    pending: member.pending,
    tier: { name: tier.name, perks: tier.perks || null, image: tier.imageUrl ?? null },
    next: next ? { name: next.name, toGo: next.toGo, perks: next.perks || null, image: next.imageUrl ?? null } : null,
    // Share of the way from this tier's threshold to the next one's
    progress: next && span > 0 ? Math.max(0, Math.min(1, (member.tierSpend - tier.threshold) / span)) : 1,
    rewards: program.rewards.map((r) => offerFor(r, member.points)).map((o) => ({ id: o.reward.id, name: o.name, points: o.points, minSubtotal: o.reward.minSubtotal ?? null })),
    codes: view.codes.filter((c) => c.status === "issued").slice(0, 5).map((c) => ({ code: c.code, name: c.name, minSubtotal: c.minSubtotal ?? null })),
  };
}

// The small payload for the header badge and "earn X points" line
export async function memberBadge(shop, customerId) {
  const program = await getProgram(shop);
  if (!program.enabled) return { member: false };
  // Open to everyone: a signed-in customer's first visit enrolls them
  const m = (await getMember(shop, customerId)) ?? (await autoEnroll(shop, customerId, {}, program));
  if (!m || m.status !== "active") return { member: false };
  const tier = program.tiers.find((t) => t.id === m.tier) ?? program.tiers[0];
  return { member: true, points: m.points, pending: m.pending, tier: tier.name, rate: program.rate, programName: program.programName, pointsName: program.pointsName, pointName: program.pointName };
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

const CUSTOMER_SEARCH = `#graphql
  query LoyaltyCustomerSearch($q: String!) {
    customers(first: 10, query: $q) {
      nodes { id displayName defaultEmailAddress { emailAddress } numberOfOrders }
    }
  }`;

export async function searchCustomers(shop, admin, q) {
  const text = String(q ?? "").trim();
  if (text.length < 2) return [];
  const data = await gql(admin, CUSTOMER_SEARCH, { q: text });
  const nodes = data?.customers?.nodes ?? [];
  const keys = nodes.map((n) => customerKey(n.id));
  const members = await db.loyaltyMember.findMany({ where: { shop, customerId: { in: keys }, status: "active" }, select: { customerId: true } });
  const isMember = new Set(members.map((m) => m.customerId));
  return nodes.map((n) => ({
    customerId: customerKey(n.id),
    name: n.displayName,
    email: n.defaultEmailAddress?.emailAddress ?? null,
    orders: Number(n.numberOfOrders ?? 0),
    member: isMember.has(customerKey(n.id)),
  }));
}

export async function listMembers(shop, { q = "", status = "active", take = 200 } = {}) {
  const text = String(q ?? "").trim();
  const rows = await db.loyaltyMember.findMany({
    where: {
      shop,
      status,
      ...(text ? { OR: [{ email: { contains: text, mode: "insensitive" } }, { name: { contains: text, mode: "insensitive" } }] } : {}),
    },
    orderBy: { joinedAt: "desc" },
    take,
  });
  return rows.map((m) => ({
    customerId: m.customerId,
    name: m.name,
    email: m.email,
    points: m.points,
    pending: m.pending,
    lifetime: m.lifetime,
    tier: m.tier,
    tierSpend: m.tierSpend,
    birthday: m.birthday,
    via: m.via,
    joinedAt: m.joinedAt.toISOString(),
  }));
}

export async function memberHistory(shop, customerId) {
  const key = customerKey(customerId);
  const [entries, codes] = await Promise.all([
    db.loyaltyEntry.findMany({ where: { shop, customerId: key }, orderBy: { createdAt: "desc" }, take: 100 }),
    db.loyaltyRedemption.findMany({ where: { shop, customerId: key }, orderBy: { createdAt: "desc" }, take: 50 }),
  ]);
  return {
    entries: entries.map((e) => ({ id: e.id, at: e.createdAt.toISOString(), text: entryText(e), points: e.points, status: e.status, by: e.by, kind: e.kind })),
    codes: codes.map((c) => ({
      id: c.id,
      code: c.code,
      name: c.rewardName,
      points: c.points,
      status: c.status,
      error: c.error,
      createdAt: c.createdAt.toISOString(),
      expiresAt: c.expiresAt?.toISOString() ?? null,
      usedOn: c.orderName,
      emailedAt: c.emailedAt?.toISOString() ?? null,
      emailError: c.emailError ?? null,
    })),
  };
}

export async function recentActivity(shop, take = 100) {
  const rows = await db.loyaltyEntry.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take });
  const keys = [...new Set(rows.map((r) => r.customerId))];
  const members = await db.loyaltyMember.findMany({ where: { shop, customerId: { in: keys } }, select: { customerId: true, name: true, email: true } });
  const who = new Map(members.map((m) => [m.customerId, m.name ?? m.email ?? m.customerId]));
  return rows.map((e) => ({ id: e.id, at: e.createdAt.toISOString(), customerId: e.customerId, who: who.get(e.customerId) ?? e.customerId, text: entryText(e), points: e.points, status: e.status, by: e.by, kind: e.kind }));
}

export async function loyaltyStats(shop) {
  const [members, sums, issued, used, codesValue, byTier] = await Promise.all([
    db.loyaltyMember.count({ where: { shop, status: "active" } }),
    db.loyaltyMember.aggregate({ where: { shop, status: "active" }, _sum: { points: true, pending: true, lifetime: true } }),
    db.loyaltyRedemption.count({ where: { shop, status: { in: ["issued", "used"] } } }),
    db.loyaltyRedemption.count({ where: { shop, status: "used" } }),
    db.loyaltyRedemption.aggregate({ where: { shop, status: "used" }, _sum: { amount: true } }),
    // Members in each tier (this calendar year's spend)
    db.loyaltyMember.groupBy({ by: ["tier"], where: { shop, status: "active" }, _count: { _all: true } }),
  ]);
  return {
    members,
    points: sums._sum.points ?? 0,
    pending: sums._sum.pending ?? 0,
    lifetime: sums._sum.lifetime ?? 0,
    codesIssued: issued,
    codesUsed: used,
    discountGiven: codesValue._sum.amount ?? 0,
    tiers: Object.fromEntries(byTier.map((g) => [g.tier ?? "", g._count._all])),
  };
}

// ---------------------------------------------------------------------------
// Tier tags on customers ("Momobean"): for tier-only sales, make a customer
// segment "customer_tags CONTAINS 'Momobean'" and a discount for that segment.
// ---------------------------------------------------------------------------

// The tier's name; the first tier (everyone) has none
export const tierTagOf = (program, tier) => (tier && tier.id !== program.tiers[0]?.id ? String(tier.name).trim() || null : null);

const TAGS_ADD = `#graphql
  mutation LoyaltyTagsAdd($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
  }`;
const TAGS_REMOVE = `#graphql
  mutation LoyaltyTagsRemove($id: ID!, $tags: [String!]!) {
    tagsRemove(id: $id, tags: $tags) { userErrors { field message } }
  }`;

async function tagCall(admin, mutation, customerId, tag) {
  const data = await gql(admin, mutation, { id: customerGid(customerId), tags: [tag] });
  const r = data?.tagsAdd ?? data?.tagsRemove;
  if (r?.userErrors?.length) throw new Error(r.userErrors.map((e) => e.message).join("; "));
}

// The tier tag also goes on the customer as a metafield (oh_loyalty.tier_tag):
// checkout (tier-only sales, early access) reads that, since a checkout rule
// can't be told which tags to look for
const TIER_MF_SET = `#graphql
  mutation LoyaltyTierMeta($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { userErrors { field message } }
  }`;
const TIER_MF_DELETE = `#graphql
  mutation LoyaltyTierMetaDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) { userErrors { field message } }
  }`;
async function tierMetaCall(admin, customerId, tag) {
  const ownerId = customerGid(customerId);
  const data = tag
    ? await gql(admin, TIER_MF_SET, { metafields: [{ ownerId, namespace: "oh_loyalty", key: "tier_tag", type: "single_line_text_field", value: tag }] })
    : await gql(admin, TIER_MF_DELETE, { metafields: [{ ownerId, namespace: "oh_loyalty", key: "tier_tag" }] });
  const r = data?.metafieldsSet ?? data?.metafieldsDelete;
  if (r?.userErrors?.length) throw new Error(r.userErrors.map((e) => e.message).join("; "));
}

// Puts each member's tier tag on (and old ones off). Removed members lose theirs.
export async function syncTierTags(shop, admin, { limit = 200 } = {}) {
  const program = await getProgram(shop);
  const rows = await db.loyaltyMember.findMany({ where: { shop, OR: [{ status: "active" }, { tierTag: { not: null } }, { tierMeta: { not: null } }] } });
  let changes = 0;
  for (const m of rows) {
    if (changes >= limit) break;
    const tier = m.status === "active" ? program.tiers.find((t) => t.id === m.tier) ?? program.tiers[0] : null;
    const want = tierTagOf(program, tier);
    if (want === m.tierTag && want === (m.tierMeta ?? null)) continue;
    changes++;
    try {
      if (want !== m.tierTag) {
        if (m.tierTag) await tagCall(admin, TAGS_REMOVE, m.customerId, m.tierTag);
        if (want) await tagCall(admin, TAGS_ADD, m.customerId, want);
        await db.loyaltyMember.update({ where: { id: m.id }, data: { tierTag: want } });
      }
      if (want !== (m.tierMeta ?? null)) {
        await tierMetaCall(admin, m.customerId, want);
        await db.loyaltyMember.update({ where: { id: m.id }, data: { tierMeta: want } });
      }
    } catch (e) {
      console.error(`[loyalty] ${shop}: tier tag for ${m.customerId}:`, errorMessage(e));
    }
  }
  return { changes, more: changes >= limit };
}

const tagTimers = new Map();
export function kickTierTags(shop, ms = 3000) {
  if (process.env.NODE_ENV === "test" || tagTimers.has(shop)) return;
  tagTimers.set(
    shop,
    setTimeout(async () => {
      tagTimers.delete(shop);
      try {
        const { unauthenticated } = await import("./shopify.server");
        const { admin } = await unauthenticated.admin(shop);
        const r = await syncTierTags(shop, admin);
        const c = await grantTierCodes(shop, admin).catch((e) => (console.error(`[loyalty] ${shop}: tier codes:`, errorMessage(e)), {}));
        await retryCodeEmails(shop).catch((e) => console.error(`[loyalty] ${shop}: code emails:`, errorMessage(e)));
        if (r.more || c.more) kickTierTags(shop, 5000);
      } catch (e) {
        console.error(`[loyalty] ${shop}: tier tags:`, errorMessage(e));
      }
    }, ms),
  );
}

// ---------------------------------------------------------------------------
// Daily: birthdays (checked hourly, given once)
// ---------------------------------------------------------------------------

const lastRecount = new Map();
async function birthdayRun() {
  const shops = await db.loyaltySettings.findMany({ where: { enabled: true }, select: { shop: true } });
  const day = dayInStore(new Date());
  for (const { shop } of shops) {
    await checkBirthdays(shop).catch((e) => console.error(`[loyalty] ${shop} birthdays:`, errorMessage(e)));
    // Once a day: tiers start over on January 1 (and catch any change missed)
    if (lastRecount.get(shop) !== day) {
      lastRecount.set(shop, day);
      const members = await db.loyaltyMember.findMany({ where: { shop, status: "active" }, select: { customerId: true } });
      for (const m of members) await recount(shop, m.customerId).catch(() => {});
    }
    // Tier tags and their checkout copy (members from before it existed get theirs here)
    kickTierTags(shop, 1000);
  }
}
if (!globalThis.__loyaltyTimer && process.env.NODE_ENV !== "test") {
  globalThis.__loyaltyTimer = setInterval(() => birthdayRun().catch(() => {}), 60 * 60 * 1000);
  setTimeout(() => birthdayRun().catch(() => {}), 60 * 1000);
}

