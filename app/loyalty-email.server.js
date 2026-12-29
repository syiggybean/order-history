import db from "./db.server";
import { emailDocument, sanitizeHtml } from "./email-html";
import { mailConfigured, mailFrom, sendNow } from "./mailer.server";
import { errorMessage } from "./preorders.server";
import { LOYALTY_TEMPLATES, LOYALTY_TEMPLATE_KEYS, loyaltySamples, renderLoyalty } from "./loyalty-email";

// ---------------------------------------------------------------------------
// Emails to members about their codes, from the store's mailbox (mailer.server).
// Templates are edited in Rewards → Emails. Each code is emailed once; one
// that couldn't be sent is tried again for two days (hourly).
// ---------------------------------------------------------------------------

export class LoyaltyEmailError extends Error {}

const RETRY_DAYS = 2;
const MAX_TRIES = 4;

export async function getEmailTemplates(shop) {
  const rows = await db.loyaltyEmailTemplate.findMany({ where: { shop } });
  return LOYALTY_TEMPLATE_KEYS.map((key) => {
    const d = LOYALTY_TEMPLATES[key];
    const r = rows.find((x) => x.key === key);
    return {
      key,
      name: d.name,
      description: d.description,
      subject: r?.subject ?? d.subject,
      html: r?.html ?? d.html,
      enabled: r ? r.enabled : d.enabled,
      customized: Boolean(r && (r.subject !== d.subject || r.html !== d.html)),
      updatedBy: r?.updatedBy ?? null,
      updatedAt: r?.updatedAt?.toISOString() ?? null,
    };
  });
}

const templateOf = async (shop, key) => (await getEmailTemplates(shop)).find((t) => t.key === key) ?? null;

export async function saveEmailTemplate(shop, key, { subject, html, enabled }, user) {
  if (!LOYALTY_TEMPLATES[key]) throw new LoyaltyEmailError("That email doesn't exist.");
  const s = String(subject ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  // A link to a variable ({{rewards.url}}) isn't a web address yet, so it's
  // kept aside while the HTML is cleaned
  const h = sanitizeHtml(String(html ?? "").replace(/href="\s*(?:\{\{|%7B%7B)\s*([a-z_.]+)\s*(?:\}\}|%7D%7D)\s*"/gi, 'href="https://var.invalid/$1"'), { email: true }).replace(
    /https:\/\/var\.invalid\/([a-z_.]+)/gi,
    "{{$1}}",
  );
  if (!s) throw new LoyaltyEmailError("Add a subject.");
  if (!h.replace(/<[^>]*>/g, "").trim()) throw new LoyaltyEmailError("The email is empty.");
  const data = { subject: s, html: h, enabled: Boolean(enabled), updatedBy: user?.name ?? null };
  await db.loyaltyEmailTemplate.upsert({ where: { shop_key: { shop, key } }, create: { shop, key, ...data }, update: data });
}

export async function resetEmailTemplate(shop, key) {
  const d = LOYALTY_TEMPLATES[key];
  if (!d) throw new LoyaltyEmailError("That email doesn't exist.");
  const r = await db.loyaltyEmailTemplate.findUnique({ where: { shop_key: { shop, key } } });
  // Keeps whether it's on
  if (r) await db.loyaltyEmailTemplate.update({ where: { id: r.id }, data: { subject: d.subject, html: d.html } });
}

function render(tpl, values) {
  return {
    subject: renderLoyalty(tpl.subject, values).replace(/\s+/g, " ").trim(),
    html: sanitizeHtml(renderLoyalty(tpl.html, values, { html: true }), { email: true }),
  };
}

const textOf = (html) =>
  String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h\d|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();

async function rewardsUrl(shop) {
  try {
    const { storeUrl } = await import("./preorder-notify.server");
    const { unauthenticated } = await import("./shopify.server");
    const { admin } = await unauthenticated.admin(shop);
    return `${String(await storeUrl(shop, admin)).replace(/\/$/, "")}/apps/purchase-history/rewards`;
  } catch {
    return `https://${shop}/apps/purchase-history/rewards`;
  }
}

const longDate = (d) => (d ? new Date(d).toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "long", day: "numeric", year: "numeric" }) : "");

// The email for one code, if its template is on. Never throws: { sent, why? }
export async function emailCode(shop, redemptionId, { program, send = sendNow } = {}) {
  const red = await db.loyaltyRedemption.findFirst({ where: { shop, id: Number(redemptionId) } });
  if (!red || red.emailedAt) return { sent: false, why: "already sent" };
  const key = String(red.rewardId).startsWith("tier:") ? "tierCode" : "rewardCode";
  try {
    const tpl = await templateOf(shop, key);
    if (!tpl?.enabled) return { sent: false, why: "off" };
    if (!mailConfigured()) throw new Error("email isn't set up");
    const m = await db.loyaltyMember.findUnique({ where: { shop_customerId: { shop, customerId: red.customerId } } });
    const to = String(m?.email ?? "").trim();
    if (!to) {
      await db.loyaltyRedemption.update({ where: { id: red.id }, data: { emailError: "No email address", emailTries: MAX_TRIES } });
      return { sent: false, why: "no email address" };
    }
    if (!program) program = (await import("./loyalty.server")).programOf(await (await import("./loyalty.server")).getLoyaltySettings(shop));
    const tier = program.tiers.find((t) => t.id === (key === "tierCode" ? String(red.rewardId).split(":")[1] : m.tier)) ?? program.tiers[0];
    const values = {
      "customer.first_name": m.firstName ?? "",
      "customer.name": m.name ?? m.firstName ?? "",
      "customer.email": to,
      code: red.code,
      "reward.name": red.rewardName,
      "code.expires": red.expiresAt ? longDate(red.expiresAt) : "whenever you like (it doesn't expire)",
      "tier.name": tier?.name ?? "",
      "points.balance": Number(m.points ?? 0).toLocaleString("en-US"),
      "points.name": program.pointsName,
      "rewards.url": await rewardsUrl(shop),
      "shop.name": "Yiggybean",
    };
    const r = render(tpl, values);
    await send({ from: mailFrom(program.programName), to, subject: r.subject, text: textOf(r.html), html: emailDocument(r.html) });
    await db.loyaltyRedemption.update({ where: { id: red.id }, data: { emailedAt: new Date(), emailError: null, emailTries: { increment: 1 } } });
    return { sent: true };
  } catch (e) {
    await db.loyaltyRedemption
      .update({ where: { id: red.id }, data: { emailError: errorMessage(e).slice(0, 300), emailTries: { increment: 1 } } })
      .catch(() => {});
    console.error(`[loyalty] ${shop}: email for code ${red.code}:`, errorMessage(e));
    return { sent: false, why: errorMessage(e) };
  }
}

// Hourly: codes from the last two days whose email didn't go
export async function retryCodeEmails(shop, now = new Date()) {
  const rows = await db.loyaltyRedemption.findMany({
    where: { shop, status: "issued", emailedAt: null, emailError: { not: null }, createdAt: { gte: new Date(now.getTime() - RETRY_DAYS * 86400000) } },
  });
  let sent = 0;
  for (const r of rows) if ((r.emailTries ?? 0) < MAX_TRIES && (await emailCode(shop, r.id)).sent) sent++;
  return sent;
}

// "Send a test to me": the template with a sample member
export async function sendTestEmail(shop, { subject, html }, user) {
  if (!user?.email) throw new LoyaltyEmailError("MonkeyBean doesn't know your email address.");
  if (!mailConfigured()) throw new LoyaltyEmailError("Email isn't set up yet (Railway mail settings).");
  const r = render({ subject, html }, { ...loyaltySamples(), "rewards.url": await rewardsUrl(shop) });
  await sendNow({ from: mailFrom("Yiggybean Rewards"), to: user.email, subject: `[Test] ${r.subject}`, text: textOf(r.html), html: emailDocument(r.html) });
  return user.email;
}
