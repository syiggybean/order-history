import { renderTemplate } from "./tickets";

// ---------------------------------------------------------------------------
// Loyalty emails to customers: what can go in them, and the starting wording.
// Shared by the server (sending) and the editor (preview), so no .server here.
// ---------------------------------------------------------------------------

export const LOYALTY_VARIABLES = [
  { name: "customer.first_name", label: "First name", sample: "Jane" },
  { name: "customer.name", label: "Full name", sample: "Jane Doe" },
  { name: "customer.email", label: "Email", sample: "jane@example.com" },
  { name: "code", label: "The code", sample: "YB-7K2M9QXA" },
  { name: "reward.name", label: "What it's for", sample: "Momobean 10% off" },
  { name: "code.expires", label: "Use-by date", sample: "December 29, 2027" },
  { name: "tier.name", label: "Their tier", sample: "Momobean" },
  { name: "points.balance", label: "Points balance", sample: "1,250" },
  { name: "points.name", label: "Points name", sample: "Yiggybeans" },
  { name: "rewards.url", label: "Rewards page link", sample: "https://yiggybean.com/apps/purchase-history/rewards" },
  { name: "shop.name", label: "Store name", sample: "Yiggybean" },
];

export const loyaltySamples = () => Object.fromEntries(LOYALTY_VARIABLES.map((v) => [v.name, v.sample]));

const TOKEN = /\{\{\s*([a-z_][a-z0-9_.]*)\s*(?:\|[^}]*)?\}\}/gi;
export function unknownLoyaltyVariables(...texts) {
  const known = new Set(LOYALTY_VARIABLES.map((v) => v.name));
  const bad = new Set();
  for (const t of texts) for (const m of String(t ?? "").matchAll(TOKEN)) if (!known.has(m[1])) bad.add(m[1]);
  return [...bad];
}

export const renderLoyalty = (text, values, opts) => renderTemplate(text, values, opts);

const PINK = "#FBACBB";
const codeBlock = `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0"><tr><td style="background:${PINK};border-radius:12px;padding:14px 26px;font-size:24px;font-weight:700;letter-spacing:2px;color:#1a1a1a;font-family:Arial,Helvetica,sans-serif">{{code}}</td></tr></table>`;
const button = `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 18px"><tr><td style="background:#1a1a1a;border-radius:8px;padding:10px 18px"><a href="{{rewards.url}}" style="color:#ffffff;text-decoration:none;font-weight:700">See my rewards</a></td></tr></table>`;

export const LOYALTY_TEMPLATES = {
  tierCode: {
    name: "Tier code earned",
    description: "Sent when a member reaches a tier that comes with a code (Momobean 10%, Dangobean 20%), with the code in it.",
    enabled: true,
    subject: "You're a {{tier.name}}! Here's your {{reward.name}} code",
    html: `<p>Hi {{customer.first_name | default: "there"}},</p>
<p>You just reached <strong>{{tier.name}}</strong> in Yiggybean Rewards. As a thank-you, here's an exclusive one-time code for <strong>{{reward.name}}</strong>:</p>
${codeBlock}
<p>Enter it at checkout by <strong>{{code.expires}}</strong>. It's just for you and works once.</p>
${button}
<p>Thank you for being part of the Yiggybean family!<br>{{shop.name}}</p>`,
  },
  rewardCode: {
    name: "Points redeemed for a code",
    description: "Sent when a member turns their points into a code (cash out, % off or $ off), so they have it in their inbox too.",
    enabled: false,
    subject: "Your {{reward.name}} code",
    html: `<p>Hi {{customer.first_name | default: "there"}},</p>
<p>Here's the code for the <strong>{{reward.name}}</strong> you just picked with your {{points.name}}:</p>
${codeBlock}
<p>Enter it at checkout. It's just for you and works once. You have <strong>{{points.balance}}</strong> {{points.name}} left.</p>
${button}
<p>Happy shopping!<br>{{shop.name}}</p>`,
  },
};
export const LOYALTY_TEMPLATE_KEYS = Object.keys(LOYALTY_TEMPLATES);
