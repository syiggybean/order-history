import { useEffect, useRef, useState } from "react";
import { useFetcher, useLoaderData, useRevalidator, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { NoAccess } from "../components/NoAccess";
import { can, denied, getStaff, loadWithAccess } from "../permissions.server";
import { errorMessage } from "../preorders.server";
import { storeUrl } from "../preorder-notify.server";
import {
  LoyaltyError,
  addMember,
  adjustPoints,
  adjustSpend,
  grantTierCodes,
  cancelRedemption,
  ensureCurrency,
  getLoyaltySettings,
  listMembers,
  loyaltyStats,
  memberHistory,
  programOf,
  recentActivity,
  removeMember,
  saveLoyaltySettings,
  searchCustomers,
  setBirthday,
  setInvite,
} from "../loyalty.server";
import { importStatus, previewImport, startImport } from "../loyalty-import.server";
import { LoyaltyEmailError, getEmailTemplates, resetEmailTemplate, saveEmailTemplate, sendTestEmail } from "../loyalty-email.server";
import { LOYALTY_VARIABLES, renderLoyalty, unknownLoyaltyVariables } from "../loyalty-email";
import { mailFrom, mailConfigured } from "../mailer.server";
import { EmailDesigner } from "../components/EmailDesigner";

const TABS = ["members", "activity", "emails", "settings"];

export const loader = async ({ request }) => {
  const { admin, session, user, noAccess } = await loadWithAccess(request, "loyalty", "view");
  if (noAccess) return { noAccess: true };
  const shop = session.shop;
  const params = new URL(request.url).searchParams;
  const tab = TABS.includes(params.get("tab")) ? params.get("tab") : "members";
  await ensureCurrency(shop, admin);
  const st = await getLoyaltySettings(shop);
  const [stats, members, activity, base] = await Promise.all([
    loyaltyStats(shop),
    tab === "members" ? listMembers(shop, { q: params.get("q") ?? "" }) : null,
    tab === "activity" ? recentActivity(shop, 150) : null,
    storeUrl(shop, admin).catch(() => `https://${shop}`),
  ]);
  const emails =
    tab === "emails"
      ? { templates: await getEmailTemplates(shop), from: mailConfigured() ? mailFrom(programOf(st).programName) : null, configured: mailConfigured() }
      : null;
  const handle = shop.replace(/\.myshopify\.com$/, "");
  const apiKey = process.env.SHOPIFY_API_KEY ?? "";
  return {
    tab,
    stats,
    emails,
    members,
    activity,
    program: programOf(st),
    invite: {
      enabled: st.inviteEnabled,
      url: st.inviteToken ? `${base.replace(/\/$/, "")}/apps/purchase-history/rewards/join/${st.inviteToken}` : null,
      max: st.inviteMax,
      uses: st.inviteUses,
    },
    rewardsUrl: `${base.replace(/\/$/, "")}/apps/purchase-history/rewards`,
    shopAdmin: `https://admin.shopify.com/store/${handle}`,
    embedUrl: `https://admin.shopify.com/store/${handle}/themes/current/editor?context=apps${apiKey ? `&activateAppId=${apiKey}/loyalty-embed` : ""}`,
    canManage: can(user, "loyalty", "manage"),
  };
};

const NEEDS = { saveEmail: "manage", resetEmail: "manage", testEmail: "manage", importPreview: "manage", importStart: "manage", importStatus: "view", search: "view", history: "view", add: "manage", remove: "manage", adjust: "manage", spend: "manage", tierCodes: "manage", cancelCode: "manage", invite: "manage", settings: "manage", birthday: "manage" };

export const action = async ({ request }) => {
  const { admin, session, user } = await getStaff(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const need = NEEDS[intent];
  if (!need) return { intent, error: "Unknown action" };
  if (!can(user, "loyalty", need)) return { intent, ...denied("loyalty", need) };
  const shop = session.shop;
  const customerId = String(form.get("customerId") ?? "");
  try {
    if (intent === "saveEmail") {
      await saveEmailTemplate(shop, String(form.get("key") ?? ""), { subject: form.get("subject"), html: form.get("html"), enabled: form.get("enabled") === "true" }, user);
      return { intent, ok: true };
    }
    if (intent === "resetEmail") return (await resetEmailTemplate(shop, String(form.get("key") ?? "")), { intent, ok: true });
    if (intent === "testEmail") return { intent, ok: true, sentTo: await sendTestEmail(shop, { subject: form.get("subject"), html: form.get("html") }, user) };
    if (intent === "importPreview") return { intent, ok: true, preview: previewImport(String(form.get("csv") ?? ""), form.get("ratio")) };
    if (intent === "importStart") return { intent, ok: true, job: startImport(shop, admin, String(form.get("csv") ?? ""), form.get("ratio"), user) };
    if (intent === "importStatus") return { intent, ok: true, job: importStatus(shop) };
    if (intent === "search") return { intent, results: await searchCustomers(shop, admin, form.get("q")) };
    if (intent === "history") return { intent, customerId, ...(await memberHistory(shop, customerId)) };
    if (intent === "add") {
      const r = await addMember(shop, admin, customerId, { via: "admin", user });
      return { intent, ok: true, customerId, added: r.added, name: r.member?.name ?? r.member?.email };
    }
    if (intent === "remove") {
      await removeMember(shop, customerId, user);
      return { intent, ok: true, customerId };
    }
    if (intent === "adjust") {
      await adjustPoints(shop, customerId, form.get("points"), form.get("note"), user, { set: form.get("mode") === "set" });
      return { intent, ok: true, customerId };
    }
    if (intent === "tierCodes") {
      const r = await grantTierCodes(shop, admin, { customerId, force: true });
      return { intent, ok: true, customerId, given: r.given };
    }
    if (intent === "spend") {
      await adjustSpend(shop, customerId, form.get("amount"), form.get("note"), user, { set: form.get("mode") === "set" });
      return { intent, ok: true, customerId };
    }
    if (intent === "birthday") {
      await setBirthday(shop, customerId, form.get("birthday"), { staff: true });
      return { intent, ok: true, customerId };
    }
    if (intent === "cancelCode") {
      await cancelRedemption(shop, admin, form.get("redemptionId"), user);
      return { intent, ok: true, customerId, ...(await memberHistory(shop, customerId)) };
    }
    if (intent === "invite") {
      await setInvite(shop, { enabled: form.get("enabled") === "1", max: form.get("max") ?? undefined, regenerate: form.get("regenerate") === "1" });
      return { intent, ok: true };
    }
    if (intent === "settings") {
      await saveLoyaltySettings(
        shop,
        {
          enabled: form.get("enabled") === "1",
          programName: form.get("programName"),
          pointsPerDollar: form.get("pointsPerDollar"),
          earnOn: form.get("earnOn"),
          joinBonus: form.get("joinBonus"),
          birthdayBonus: form.get("birthdayBonus"),
          pointsName: form.get("pointsName"),
          pointName: form.get("pointName"),
          openFrom: form.get("openFrom"),
          tiers: form.get("tiers"),
          rewards: form.get("rewards"),
          socials: form.get("socials"),
        },
        user,
      );
      return { intent, ok: true };
    }
  } catch (e) {
    if (e instanceof LoyaltyError || e instanceof LoyaltyEmailError) return { intent, customerId, error: e.message };
    console.error(`[loyalty] ${intent}:`, errorMessage(e));
    return { intent, customerId, error: errorMessage(e) };
  }
  return { intent, error: "Unknown action" };
};

// ---------------------------------------------------------------------------

const cell = { padding: "8px 10px", borderBottom: "1px solid #e3e3e3", textAlign: "left", verticalAlign: "top" };
const head = { ...cell, fontWeight: 600, background: "#f7f7f7", position: "sticky", top: 0, zIndex: 1, whiteSpace: "nowrap" };
const num = { ...cell, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" };
const muted = { color: "#616161", fontSize: "12px" };
const input = { padding: "5px 8px", border: "1px solid #c9c9c9", borderRadius: "6px", font: "inherit" };
const scroll = { maxHeight: "620px", overflow: "auto", border: "1px solid #e3e3e3", borderRadius: "8px" };
const pill = (bg, fg) => ({ display: "inline-block", padding: "1px 8px", borderRadius: "999px", fontSize: "12px", fontWeight: 600, background: bg, color: fg, whiteSpace: "nowrap" });
const fmtDate = (s, time = false) =>
  s ? new Date(s).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", ...(time ? { hour: "numeric", minute: "2-digit" } : {}) }) : "—";
const n = (x) => Number(x ?? 0).toLocaleString("en-US");
const money = (x, c) => new Intl.NumberFormat("en-US", { style: "currency", currency: c || "USD" }).format(x || 0);
const signed = (p) => (
  <span style={{ color: p >= 0 ? "#1a5e20" : "#8e1f0b", fontWeight: 700 }}>
    {p >= 0 ? "+" : "−"}
    {n(Math.abs(p))}
  </span>
);

function Stat({ label, value, note }) {
  return (
    <div style={{ flex: "1 1 150px", padding: "12px 14px", border: "1px solid #e3e3e3", borderRadius: "10px", background: "#fff" }}>
      <div style={muted}>{label}</div>
      <div style={{ fontSize: "22px", fontWeight: 700, marginTop: "2px" }}>{value}</div>
      {note && <div style={muted}>{note}</div>}
    </div>
  );
}

export default function Loyalty() {
  const data = useLoaderData();
  return data.noAccess ? <NoAccess feature="Loyalty" /> : <LoyaltyPage />;
}

function LoyaltyPage() {
  const { tab, stats, program } = useLoaderData();
  const [, setParams] = useSearchParams();
  return (
    <s-page heading="Loyalty">
      {!program.enabled && (
        <s-banner tone="warning" heading="The program is paused">
          <s-paragraph>Members can't see or spend {program.pointsName} until it's turned back on under Settings.</s-paragraph>
        </s-banner>
      )}
      <s-section>
        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
          <Stat label="Members" value={n(stats.members)} note={program.openFrom ? `every customer from ${program.openFrom}` : "invite-only"} />
          <Stat label={`${program.pointsName} to spend`} value={n(stats.points)} note={`${n(stats.pending)} pending`} />
          <Stat label={`${program.pointsName} earned`} value={n(stats.lifetime)} note="all time" />
          <Stat label="Codes redeemed" value={n(stats.codesIssued)} note={`${n(stats.codesUsed)} used`} />
          <Stat label="Discount given" value={money(stats.discountGiven, program.currency)} note="$ off codes used" />
        </div>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "10px" }} aria-label="Members per tier">
          {program.tiers.map((t) => (
            <div key={t.id} style={{ flex: "1 1 120px", display: "flex", gap: "8px", alignItems: "center", padding: "8px 10px", border: "1px solid #e3e3e3", borderRadius: "10px", background: "#fff" }}>
              {t.imageUrl && <img src={t.imageUrl} alt="" width="32" height="32" style={{ objectFit: "contain" }} />}
              <div>
                <div style={{ fontSize: "18px", fontWeight: 700, lineHeight: 1.1 }}>{n(stats.tiers?.[t.id] ?? 0)}</div>
                <div style={muted}>{t.name}</div>
              </div>
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: "4px", marginTop: "14px", borderBottom: "1px solid #e3e3e3" }}>
          {[
            ["members", "Members"],
            ["activity", "Activity"],
            ["emails", "Emails"],
            ["settings", "Settings"],
          ].map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setParams({ tab: k })}
              style={{
                appearance: "none",
                border: 0,
                background: "none",
                padding: "8px 14px",
                font: "inherit",
                fontWeight: tab === k ? 700 : 500,
                borderBottom: `3px solid ${tab === k ? "#303030" : "transparent"}`,
                cursor: "pointer",
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </s-section>
      {tab === "members" && <MembersTab />}
      {tab === "activity" && <ActivityTab />}
      {tab === "emails" && <EmailsTab />}
      {tab === "settings" && <SettingsTab />}
    </s-page>
  );
}

// ---------------------------------------------------------------------------
// Emails to members (their codes)
// ---------------------------------------------------------------------------

function EmailsTab() {
  const { emails, canManage } = useLoaderData();
  if (!emails) return null;
  return (
    <s-section>
      {!emails.configured && (
        <div style={{ marginBottom: "10px", padding: "10px 12px", borderRadius: "10px", background: "#fff4e5", color: "#7a4f01" }}>
          Email isn&apos;t set up for MonkeyBean yet (Railway mail settings), so these won&apos;t send until it is.
        </div>
      )}
      <div style={{ ...muted, marginBottom: "10px" }}>
        Each code is emailed once, from the store&apos;s mailbox, to the member&apos;s email address. If sending fails it&apos;s tried again hourly for two days. A member&apos;s History
        shows whether their code was emailed.
      </div>
      <EmailDesigner
        templates={emails.templates}
        variables={LOYALTY_VARIABLES}
        render={renderLoyalty}
        unknown={unknownLoyaltyVariables}
        canEdit={canManage}
        from={emails.from}
        enabledHelp={{
          tierCode: "when a member reaches Momobean or Dangobean and gets their code",
          rewardCode: "when a member turns points into a code; they also see it on screen",
        }}
      />
    </s-section>
  );
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

function AddMember({ canManage }) {
  const search = useFetcher();
  const adder = useFetcher();
  const revalidator = useRevalidator();
  const [q, setQ] = useState("");
  const timer = useRef(null);
  const [added, setAdded] = useState({});
  useEffect(() => {
    if (adder.state === "idle" && adder.data?.intent === "add" && adder.data.ok) {
      setAdded((a) => ({ ...a, [adder.data.customerId]: true }));
      revalidator.revalidate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adder.state, adder.data]);
  const results = search.data?.intent === "search" ? search.data.results ?? [] : [];
  return (
    <div>
      <div style={{ fontWeight: 600, marginBottom: "6px" }}>Add a member</div>
      <input
        type="search"
        value={q}
        placeholder="Search customers by name or email"
        onChange={(e) => {
          const v = e.target.value;
          setQ(v);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => v.trim().length >= 2 && search.submit({ intent: "search", q: v.trim() }, { method: "post" }), 300);
        }}
        style={{ ...input, width: "100%", maxWidth: "420px" }}
        disabled={!canManage}
      />
      {!canManage && <div style={muted}>Adding members needs manage access.</div>}
      {search.data?.error && <div style={{ ...muted, color: "#b42318" }}>{search.data.error}</div>}
      {q.trim().length >= 2 && results.length > 0 && (
        <div style={{ marginTop: "8px", border: "1px solid #e3e3e3", borderRadius: "8px", maxWidth: "560px" }}>
          {results.map((r) => (
            <div key={r.customerId} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "8px 10px", borderBottom: "1px solid #f0f0f0" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>{r.name}</div>
                <div style={muted}>
                  {r.email ?? "no email"} · {r.orders} order{r.orders === 1 ? "" : "s"}
                </div>
              </div>
              {r.member || added[r.customerId] ? (
                <span style={pill("#e3f1df", "#1a5e20")}>Member</span>
              ) : (
                <s-button
                  onClick={() => adder.submit({ intent: "add", customerId: r.customerId }, { method: "post" })}
                  {...(adder.state !== "idle" && adder.formData?.get("customerId") === r.customerId ? { loading: true } : {})}
                >
                  Add
                </s-button>
              )}
            </div>
          ))}
        </div>
      )}
      {q.trim().length >= 2 && search.state === "idle" && search.data?.intent === "search" && !results.length && <div style={{ ...muted, marginTop: "6px" }}>No customers found.</div>}
      {adder.data?.error && <div style={{ ...muted, color: "#b42318", marginTop: "6px" }}>{adder.data.error}</div>}
    </div>
  );
}

function JoinLink({ invite, canManage }) {
  const fetcher = useFetcher();
  const [max, setMax] = useState(invite.max ?? "");
  const [copied, setCopied] = useState(false);
  useEffect(() => setMax(invite.max ?? ""), [invite.max]);
  const send = (patch) => fetcher.submit({ intent: "invite", enabled: invite.enabled ? "1" : "", max: String(max), ...patch }, { method: "post" });
  return (
    <div>
      <div style={{ fontWeight: 600, marginBottom: "6px" }}>Private join link</div>
      <div style={{ ...muted, marginBottom: "6px" }}>Anyone with the link who logs in to their account joins. Turn it off when you've invited who you want.</div>
      <label style={{ display: "flex", gap: "8px", alignItems: "center" }}>
        <input type="checkbox" checked={invite.enabled} disabled={!canManage} onChange={(e) => send({ enabled: e.target.checked ? "1" : "" })} />
        Link is on
      </label>
      {invite.enabled && invite.url && (
        <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginTop: "8px" }}>
          <input readOnly value={invite.url} style={{ ...input, flex: "1 1 280px", maxWidth: "460px" }} onFocus={(e) => e.target.select()} />
          <s-button
            onClick={() => {
              try {
                navigator.clipboard?.writeText(invite.url);
              } catch {
                /* shown anyway */
              }
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? "Copied" : "Copy"}
          </s-button>
          {canManage && (
            <s-button variant="tertiary" onClick={() => send({ regenerate: "1" })}>
              New link
            </s-button>
          )}
        </div>
      )}
      {invite.enabled && (
        <div style={{ display: "flex", gap: "6px", alignItems: "center", marginTop: "8px", fontSize: "13px" }}>
          Up to
          <input type="number" min="1" value={max} placeholder="any" disabled={!canManage} onChange={(e) => setMax(e.target.value)} style={{ ...input, width: "80px" }} />
          people · {n(invite.uses)} joined so far
          {canManage && String(max) !== String(invite.max ?? "") && <s-button onClick={() => send({})}>Save</s-button>}
        </div>
      )}
      {fetcher.data?.error && <div style={{ ...muted, color: "#b42318" }}>{fetcher.data.error}</div>}
    </div>
  );
}

function MemberRow({ m, program, shopAdmin, canManage }) {
  const [open, setOpen] = useState(null); // null | "history" | "adjust"
  const hist = useFetcher();
  const act = useFetcher();
  const revalidator = useRevalidator();
  const [points, setPoints] = useState("");
  const [note, setNote] = useState("");
  const [pointsMode, setPointsMode] = useState("add");
  const [spend, setSpend] = useState("");
  const [spendMode, setSpendMode] = useState("set");
  const [spendNote, setSpendNote] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const tier = program.tiers.find((t) => t.id === m.tier) ?? program.tiers[0];
  useEffect(() => {
    if (act.state !== "idle" || !act.data?.ok) return;
    if (act.data.intent === "adjust") {
      setPoints("");
      setNote("");
    }
    if (act.data.intent === "spend") {
      setSpend("");
      setSpendNote("");
    }
    revalidator.revalidate();
    if (open === "history") hist.submit({ intent: "history", customerId: m.customerId }, { method: "post" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [act.state, act.data]);
  const showHistory = () => {
    setOpen(open === "history" ? null : "history");
    if (open !== "history") hist.submit({ intent: "history", customerId: m.customerId }, { method: "post" });
  };
  const h = act.data?.intent === "cancelCode" && act.data.entries ? act.data : hist.data;
  return (
    <>
      <tr>
        <td style={cell}>
          <a href={`${shopAdmin}/customers/${m.customerId}`} target="_blank" rel="noreferrer" style={{ color: "#005bd3", fontWeight: 600 }}>
            {m.name ?? m.email ?? `Customer ${m.customerId}`}
          </a>
          <div style={muted}>{m.email}</div>
        </td>
        <td style={cell}>
          <span style={pill("#f1f1f1", "#303030")}>{tier.name}</span>
          <div style={muted}>
            {money(m.tierSpend, program.currency)} in {new Date().getFullYear()}
          </div>
        </td>
        <td style={{ ...num, fontWeight: 700 }}>{n(m.points)}</td>
        <td style={num}>{m.pending ? n(m.pending) : "—"}</td>
        <td style={num}>{n(m.lifetime)}</td>
        <td style={cell}>
          {fmtDate(m.joinedAt)}
          <div style={muted}>{m.via === "invite" ? "join link" : "added"}</div>
        </td>
        <td style={{ ...cell, whiteSpace: "nowrap" }}>
          <s-button variant="tertiary" onClick={showHistory}>
            {open === "history" ? "Hide" : "History"}
          </s-button>
          {canManage && (
            <s-button variant="tertiary" onClick={() => setOpen(open === "adjust" ? null : "adjust")}>
              Adjust
            </s-button>
          )}
          {canManage &&
            (confirmRemove ? (
              <>
                <s-button tone="critical" onClick={() => act.submit({ intent: "remove", customerId: m.customerId }, { method: "post" })}>
                  Remove
                </s-button>
                <s-button variant="tertiary" onClick={() => setConfirmRemove(false)}>
                  Keep
                </s-button>
              </>
            ) : (
              <s-button variant="tertiary" tone="critical" onClick={() => setConfirmRemove(true)}>
                Remove
              </s-button>
            ))}
        </td>
      </tr>
      {open === "adjust" && (
        <tr>
          <td colSpan={7} style={{ ...cell, background: "#fafafa" }}>
            <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
              <strong style={{ width: "130px" }}>{program.pointsName}</strong>
              <select value={pointsMode} onChange={(e) => setPointsMode(e.target.value)} style={{ ...input, width: "auto" }} aria-label="Add or set">
                <option value="add">Add or take away</option>
                <option value="set">Set balance to</option>
              </select>
              <input
                type="number"
                value={points}
                onChange={(e) => setPoints(e.target.value)}
                placeholder={pointsMode === "set" ? `now ${n(m.points)}` : "e.g. 250 or -100"}
                style={{ ...input, width: "140px" }}
                aria-label={program.pointsName}
              />
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Reason (the customer sees this)" style={{ ...input, flex: "1 1 220px", maxWidth: "380px" }} aria-label="Reason" />
              <s-button
                variant="primary"
                onClick={() => act.submit({ intent: "adjust", customerId: m.customerId, points, note, mode: pointsMode }, { method: "post" })}
                {...(act.state !== "idle" && act.formData?.get("intent") === "adjust" ? { loading: true } : {})}
              >
                Save
              </s-button>
              {act.data?.intent === "adjust" && act.data.error && <span style={{ ...muted, color: "#b42318" }}>{act.data.error}</span>}
            </div>
            <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginTop: "8px" }}>
              <strong style={{ width: "130px" }}>Spend in {new Date().getFullYear()}</strong>
              <select value={spendMode} onChange={(e) => setSpendMode(e.target.value)} style={{ ...input, width: "auto" }} aria-label="Add or set spend">
                <option value="set">Set spend to</option>
                <option value="add">Add or take away</option>
              </select>
              <input
                type="number"
                step="0.01"
                value={spend}
                onChange={(e) => setSpend(e.target.value)}
                placeholder={spendMode === "set" ? `now ${money(m.tierSpend, program.currency)}` : "e.g. 300 or -50"}
                style={{ ...input, width: "140px" }}
                aria-label="Spend"
              />
              <input value={spendNote} onChange={(e) => setSpendNote(e.target.value)} placeholder="Note (staff only)" style={{ ...input, flex: "1 1 220px", maxWidth: "380px" }} aria-label="Note" />
              <s-button
                variant="primary"
                onClick={() => act.submit({ intent: "spend", customerId: m.customerId, amount: spend, note: spendNote, mode: spendMode }, { method: "post" })}
                {...(act.state !== "idle" && act.formData?.get("intent") === "spend" ? { loading: true } : {})}
              >
                Save
              </s-button>
              {act.data?.intent === "spend" && act.data.error && <span style={{ ...muted, color: "#b42318" }}>{act.data.error}</span>}
            </div>
            <div style={{ ...muted, marginTop: "6px" }}>
              Spend decides the tier ({program.tiers.map((t) => `${t.name} ${t.threshold ? money(t.threshold, program.currency) + "+" : "everyone"}`).join(" · ")}). Changing it gives no{" "}
              {program.pointsName} and the customer doesn&apos;t see it in their history; it counts for this calendar year only.
            </div>
            {act.data?.ok && (act.data.intent === "adjust" || act.data.intent === "spend") && <div style={{ ...muted, color: "#1a5e20", marginTop: "4px" }}>Saved.</div>}
            {program.tiers.some((t) => t.codePercent) && (
              <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginTop: "10px" }}>
                <s-button
                  onClick={() => act.submit({ intent: "tierCodes", customerId: m.customerId }, { method: "post" })}
                  {...(act.state !== "idle" && act.formData?.get("intent") === "tierCodes" ? { loading: true } : {})}
                >
                  Give tier codes now
                </s-button>
                <span style={muted}>
                  Makes this year&apos;s codes for the tiers this member has reached, if they don&apos;t have them yet (real Shopify codes). From{" "}
                  {program.openFrom ?? "the open date"} this happens by itself.
                </span>
                {act.data?.intent === "tierCodes" &&
                  (act.data.error ? (
                    <span style={{ ...muted, color: "#b42318" }}>{act.data.error}</span>
                  ) : (
                    act.data.ok && <span style={{ ...muted, color: "#1a5e20" }}>{act.data.given ? `${act.data.given} code${act.data.given === 1 ? "" : "s"} made; see History.` : "Nothing new to give."}</span>
                  ))}
              </div>
            )}
          </td>
        </tr>
      )}
      {open === "history" && (
        <tr>
          <td colSpan={7} style={{ ...cell, background: "#fafafa" }}>
            {!h?.entries ? (
              <span style={muted}>Loading…</span>
            ) : (
              <div style={{ display: "flex", gap: "20px", flexWrap: "wrap" }}>
                <div style={{ flex: "2 1 380px" }}>
                  <div style={{ fontWeight: 600, marginBottom: "4px" }}>{program.pointsName}</div>
                  {h.entries.length === 0 && <div style={muted}>Nothing yet.</div>}
                  {h.entries.map((e) => (
                    <div key={e.id} style={{ display: "flex", gap: "10px", padding: "4px 0", borderBottom: "1px solid #eee", opacity: e.status === "void" ? 0.45 : 1 }}>
                      <span style={{ ...muted, width: "110px", flexShrink: 0 }}>{fmtDate(e.at)}</span>
                      <span style={{ flex: 1 }}>
                        {e.text}
                        {e.status === "pending" && <span style={{ ...pill("#fff4d6", "#7a4f01"), marginLeft: "6px" }}>Pending</span>}
                        {e.status === "void" && <span style={{ ...pill("#f1f1f1", "#616161"), marginLeft: "6px" }}>Void</span>}
                        {e.by && <span style={muted}> · by {e.by}</span>}
                      </span>
                      {e.kind === "spend" ? null : signed(e.points)}
                    </div>
                  ))}
                </div>
                <div style={{ flex: "1 1 280px" }}>
                  <div style={{ fontWeight: 600, marginBottom: "4px" }}>Codes</div>
                  {h.codes.length === 0 && <div style={muted}>None.</div>}
                  {h.codes.map((c) => (
                    <div key={c.id} style={{ padding: "4px 0", borderBottom: "1px solid #eee" }}>
                      <code style={{ fontWeight: 700 }}>{c.code}</code> · {c.name}
                      {c.points ? ` · ${n(c.points)} ${program.pointsName}` : ""}{" "}
                      <span style={pill(c.status === "used" ? "#e3f1df" : c.status === "issued" ? "#eef3ff" : "#f1f1f1", "#303030")}>{c.status}</span>
                      <div style={muted}>
                        {fmtDate(c.createdAt)}
                        {c.usedOn ? ` · used on ${c.usedOn}` : c.expiresAt ? ` · expires ${fmtDate(c.expiresAt)}` : ""}
                        {c.error ? ` · ${c.error}` : ""}
                        {c.emailedAt ? ` · emailed ${fmtDate(c.emailedAt)}` : c.emailError ? ` · email not sent: ${c.emailError}` : ""}
                      </div>
                      {canManage && c.status === "issued" && (
                        <s-button variant="tertiary" tone="critical" onClick={() => act.submit({ intent: "cancelCode", customerId: m.customerId, redemptionId: String(c.id) }, { method: "post" })}>
                          {c.points ? `Cancel code and give back the ${program.pointsName}` : "Cancel code"}
                        </s-button>
                      )}
                    </div>
                  ))}
                  {act.data?.intent === "cancelCode" && act.data.error && <div style={{ ...muted, color: "#b42318" }}>{act.data.error}</div>}
                </div>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function MembersTab() {
  const { members, program, invite, shopAdmin, canManage, rewardsUrl, embedUrl } = useLoaderData();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState(params.get("q") ?? "");
  const timer = useRef(null);
  return (
    <>
      <s-section>
        <div style={{ display: "flex", gap: "28px", flexWrap: "wrap" }}>
          <div style={{ flex: "1 1 340px" }}>
            <AddMember canManage={canManage} />
          </div>
          <div style={{ flex: "1 1 340px" }}>
            <JoinLink invite={invite} canManage={canManage} />
          </div>
        </div>
      </s-section>
      <s-section heading={`Members (${members.length}${members.length === 200 ? "+" : ""})`}>
        <input
          type="search"
          value={q}
          placeholder="Filter by name or email"
          onChange={(e) => {
            const v = e.target.value;
            setQ(v);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setParams((p) => {
              const x = new URLSearchParams(p);
              if (v.trim()) x.set("q", v.trim());
              else x.delete("q");
              return x;
            }, { replace: true }), 350);
          }}
          style={{ ...input, width: "100%", maxWidth: "320px", marginBottom: "10px" }}
        />
        {members.length === 0 ? (
          <s-paragraph>No members yet. Add someone above, or turn on the join link.</s-paragraph>
        ) : (
          <div style={scroll}>
            <table style={{ borderCollapse: "collapse", width: "100%" }}>
              <thead>
                <tr>
                  <th style={head}>Customer</th>
                  <th style={head}>Tier</th>
                  <th style={{ ...head, textAlign: "right" }}>{program.pointsName}</th>
                  <th style={{ ...head, textAlign: "right" }}>Pending</th>
                  <th style={{ ...head, textAlign: "right" }}>Earned</th>
                  <th style={head}>Joined</th>
                  <th style={head} />
                </tr>
              </thead>
              <tbody>
                {members.map((m) => (
                  <MemberRow key={m.customerId} m={m} program={program} shopAdmin={shopAdmin} canManage={canManage} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </s-section>
      <s-section heading="On your store">
        <s-paragraph>
          Members see their {program.pointsName} on the Rewards page ({rewardsUrl}), plus a badge by the account icon and "Earn X {program.pointsName}" on product pages once the{" "}
          <strong>Rewards</strong> app embed is on.{" "}
          {program.openFrom
            ? `From ${program.openFrom}, that's every customer who signs in: switch Smile.io off then (the embed's "Replace Smile" option takes over its buttons).`
            : "Nobody else sees any of it, so Smile.io keeps working as it is."}
        </s-paragraph>
        <div style={{ marginTop: "8px" }}>
          <s-button href={embedUrl} target="_blank">
            Open theme editor
          </s-button>
        </div>
      </s-section>
      {canManage && <SmileImport program={program} />}
    </>
  );
}

// Smile.io balances carried over: pick the export, check the totals, import
function SmileImport({ program }) {
  const pre = useFetcher();
  const go = useFetcher();
  const poll = useFetcher();
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [ratio, setRatio] = useState("1");
  const job = (poll.data?.intent === "importStatus" ? poll.data.job : null) ?? (go.data?.intent === "importStart" ? go.data.job : null);
  const running = job?.state === "running";
  // Progress while it runs (and the last result on opening the page)
  useEffect(() => {
    poll.submit({ intent: "importStatus" }, { method: "post" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!running) return;
    const t = setTimeout(() => poll.submit({ intent: "importStatus" }, { method: "post" }), 2000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, poll.data, go.data]);
  const p = pre.data?.intent === "importPreview" ? pre.data : null;
  const fmt = (n) => Number(n ?? 0).toLocaleString();
  const unmatchedCsv = () => {
    const rows = ["email,points", ...(job?.unmatched ?? []).map((u) => `${u.email},${u.points}`)].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([rows], { type: "text/csv" }));
    a.download = "smile-not-in-shopify.csv";
    a.click();
  };
  return (
    <s-section heading="Carry over Smile.io balances">
      <s-paragraph>
        In Smile.io, go to Customers → Filter and export and include Points balance (and Date of birth, to bring birthdays over too). Choose that file here. Each
        customer with points becomes a member with one &quot;Smile.io balance carried over&quot; entry. Running it again with a newer export sets that entry to
        the new balance, so nothing is counted twice. Best done when Smile.io is switched off{program.openFrom ? ` (on ${program.openFrom})` : ""}, so balances are
        final and members don't see two programs at once.
      </s-paragraph>
      <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginTop: "10px" }}>
        <input
          type="file"
          accept=".csv,text/csv"
          aria-label="Smile.io export"
          disabled={running}
          onChange={async (e) => {
            const f = e.target.files?.[0];
            setFileName(f?.name ?? "");
            setCsv(f ? await f.text() : "");
          }}
        />
        <label style={{ display: "flex", gap: "6px", alignItems: "center" }}>
          1 Smile.io point =
          <input value={ratio} onChange={(e) => setRatio(e.target.value)} disabled={running} style={{ ...input, width: "70px" }} aria-label="Yiggybeans per Smile.io point" />
          {program.pointsName}
        </label>
        <s-button disabled={!csv || running} onClick={() => pre.submit({ intent: "importPreview", csv, ratio }, { method: "post" })} {...(pre.state !== "idle" ? { loading: true } : {})}>
          Check the file
        </s-button>
      </div>
      {pre.data?.intent === "importPreview" && pre.data.error && <div style={{ color: "#b42318", marginTop: "8px" }}>{pre.data.error}</div>}
      {p?.preview && (
        <div style={{ marginTop: "10px", padding: "10px 12px", border: "1px solid #e3e3e3", borderRadius: "10px", background: "#fafafa" }}>
          <div>
            <strong>{fileName}</strong>: {fmt(p.preview.customers)} customers, {fmt(p.preview.withPoints)} with points. {fmt(p.preview.smilePoints)} Smile.io points become{" "}
            <strong>
              {fmt(p.preview.yiggybeans)} {program.pointsName}
            </strong>
            {p.preview.birthdays ? `, plus ${fmt(p.preview.birthdays)} birthdays` : ""}.{p.preview.skipped ? ` ${fmt(p.preview.skipped)} rows had no email or points and are skipped.` : ""}
          </div>
          {p.preview.sample.length > 0 && (
            <div style={{ ...muted, marginTop: "4px" }}>For example: {p.preview.sample.map((x) => `${x.email} ${fmt(x.points)} → ${fmt(x.yiggybeans)}`).join(" · ")}</div>
          )}
          <div style={{ marginTop: "8px" }}>
            <s-button variant="primary" disabled={running} onClick={() => go.submit({ intent: "importStart", csv, ratio }, { method: "post" })} {...(go.state !== "idle" ? { loading: true } : {})}>
              Import {fmt(p.preview.withPoints)} balances
            </s-button>
          </div>
        </div>
      )}
      {go.data?.intent === "importStart" && go.data.error && <div style={{ color: "#b42318", marginTop: "8px" }}>{go.data.error}</div>}
      {job && (
        <div style={{ marginTop: "10px", fontSize: "13px" }}>
          {running ? (
            <div>
              {job.step}… {fmt(job.done)} of {fmt(job.total)}
            </div>
          ) : job.state === "failed" ? (
            <div style={{ color: "#b42318" }}>The import stopped: {job.error}. Running it again is safe.</div>
          ) : (
            <div style={{ color: "#1a5e20" }}>
              Imported{job.finishedAt ? ` ${new Date(job.finishedAt).toLocaleString()}` : ""}: {fmt(job.added)} new balances, {fmt(job.updated)} updated, {fmt(job.unchanged)} already
              right; {fmt(job.yiggybeans)} {program.pointsName} in all.{job.birthdays ? ` ${fmt(job.birthdays)} birthdays added.` : ""}
              {job.removed ? ` ${fmt(job.removed)} removed members left out.` : ""}
            </div>
          )}
          {!running && job.unmatched?.length > 0 && (
            <div style={{ marginTop: "4px" }}>
              {fmt(job.unmatched.length)} customers with points aren&apos;t in Shopify under that email (guest checkouts, changed emails).{" "}
              <s-button variant="tertiary" onClick={unmatchedCsv}>
                Download the list
              </s-button>
            </div>
          )}
        </div>
      )}
    </s-section>
  );
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

function ActivityTab() {
  const { activity, program } = useLoaderData();
  return (
    <s-section heading={`Recent ${program.pointsName} activity`}>
      {activity.length === 0 ? (
        <s-paragraph>Nothing yet.</s-paragraph>
      ) : (
        <div style={scroll}>
          <table style={{ borderCollapse: "collapse", width: "100%" }}>
            <thead>
              <tr>
                <th style={head}>When</th>
                <th style={head}>Member</th>
                <th style={head}>What</th>
                <th style={{ ...head, textAlign: "right" }}>{program.pointsName}</th>
              </tr>
            </thead>
            <tbody>
              {activity.map((a) => (
                <tr key={a.id} style={{ opacity: a.status === "void" ? 0.45 : 1 }}>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>{fmtDate(a.at, true)}</td>
                  <td style={cell}>{a.who}</td>
                  <td style={cell}>
                    {a.text}
                    {a.status === "pending" && <span style={{ ...pill("#fff4d6", "#7a4f01"), marginLeft: "6px" }}>Pending</span>}
                    {a.status === "void" && <span style={{ ...pill("#f1f1f1", "#616161"), marginLeft: "6px" }}>Void</span>}
                    {a.by && <span style={muted}> · by {a.by}</span>}
                  </td>
                  <td style={num}>{a.kind === "spend" ? "—" : signed(a.points)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </s-section>
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// The tier pictures that come with the app (public/loyalty/tiers; same list as loyalty.server's TIER_ART)
const TIER_ART = ["babybean", "momobean", "dangobean", "sobean", "yiggybean"];

function ListEditor({ rows, setRows, cols, disabled, addLabel, blank }) {
  return (
    <div>
      {rows.map((r, i) => (
        <div key={r.id ?? i} style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginBottom: "6px" }}>
          {cols.map((c) => (
            <label key={c.key} style={{ display: "inline-flex", gap: "4px", alignItems: "center" }}>
              {c.label && <span style={muted}>{typeof c.label === "function" ? c.label(r) : c.label}</span>}
              {c.preview?.(r)}
              {c.options ? (
                <select
                  value={r[c.key] ?? ""}
                  disabled={disabled}
                  onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, [c.key]: e.target.value } : x)))}
                  style={{ ...input, width: c.width ?? "140px" }}
                  aria-label={c.aria ?? c.key}
                >
                  {c.options.map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              ) : (
              <input
                value={r[c.key] ?? ""}
                type={c.type ?? "text"}
                step={c.step}
                placeholder={c.placeholder}
                disabled={disabled}
                onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, [c.key]: e.target.value } : x)))}
                style={{ ...input, width: c.width ?? "100px" }}
                aria-label={c.aria ?? c.key}
              />
              )}
              {c.suffix && <span style={muted}>{typeof c.suffix === "function" ? c.suffix(r) : c.suffix}</span>}
            </label>
          ))}
          {!disabled && (
            <s-button variant="tertiary" tone="critical" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
              Remove
            </s-button>
          )}
        </div>
      ))}
      {!disabled && (
        <s-button variant="tertiary" onClick={() => setRows([...rows, { ...blank, id: `n${Date.now().toString(36)}` }])}>
          + {addLabel}
        </s-button>
      )}
    </div>
  );
}

function SettingsTab() {
  const { program, canManage } = useLoaderData();
  const fetcher = useFetcher();
  const init = () => ({
    enabled: program.enabled,
    programName: program.programName,
    pointsPerDollar: String(program.rate),
    earnOn: program.earnOn,
    joinBonus: String(program.joinBonus),
    birthdayBonus: String(program.birthdayBonus),
    pointsName: program.pointsName,
    pointName: program.pointName,
    openFrom: program.openFrom ?? "",
    tiers: program.tiers.map(({ imageUrl: _u, ...t }) => ({ ...t, threshold: String(t.threshold), codePercent: t.codePercent ? String(t.codePercent) : "" })),
    rewards: program.rewards.map((r) => ({ ...r, points: String(r.points), amount: String(r.amount), minSubtotal: r.minSubtotal == null ? "" : String(r.minSubtotal) })),
    socials: program.socials.map((s) => ({ ...s, points: String(s.points) })),
  });
  const [f, setF] = useState(init);
  const [dirty, setDirty] = useState(false);
  const set = (patch) => {
    setF((x) => ({ ...x, ...patch }));
    setDirty(true);
  };
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) setDirty(false);
  }, [fetcher.state, fetcher.data]);
  const dis = !canManage;
  const row = { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "10px" };
  const cur = program.currency;
  return (
    <>
      <s-section heading="Program">
        <label style={row}>
          <input type="checkbox" checked={f.enabled} disabled={dis} onChange={(e) => set({ enabled: e.target.checked })} />
          <span>
            <strong>Program is on</strong> <span style={muted}>(off hides the program from members and stops redeeming; orders still earn, nothing is lost)</span>
          </span>
        </label>
        <label style={row}>
          Name customers see
          <input value={f.programName} disabled={dis} onChange={(e) => set({ programName: e.target.value })} style={{ ...input, width: "220px" }} />
        </label>
        <label style={row}>
          Points are called
          <input value={f.pointsName} disabled={dis} onChange={(e) => set({ pointsName: e.target.value })} style={{ ...input, width: "140px" }} aria-label="Plural" />
          <span style={muted}>one:</span>
          <input value={f.pointName} disabled={dis} onChange={(e) => set({ pointName: e.target.value })} style={{ ...input, width: "140px" }} aria-label="Singular" />
        </label>
        <label style={row}>
          Every customer is a member from
          <input type="date" value={f.openFrom} disabled={dis} onChange={(e) => set({ openFrom: e.target.value })} style={{ ...input, width: "160px" }} aria-label="Open to everyone from" />
          <span style={muted}>
            {f.openFrom
              ? "From then, customers join automatically at their first order or when they visit signed in; the joining bonus comes with their first order. Members removed here stay out."
              : "Empty: invite-only (staff add members, or the private join link)."}
          </span>
        </label>
      </s-section>
      <s-section heading="Earning">
        <label style={row}>
          <input type="number" step="0.1" min="0" value={f.pointsPerDollar} disabled={dis} onChange={(e) => set({ pointsPerDollar: e.target.value })} style={{ ...input, width: "80px" }} />
          {f.pointsName || "points"} per {money(1, cur)} spent (after discounts, not shipping, tax or gift cards)
        </label>
        <div style={row}>
          Order {f.pointsName || "points"} become spendable
          <select value={f.earnOn} disabled={dis} onChange={(e) => set({ earnOn: e.target.value })} style={input}>
            <option value="shipped">when the order ships (safest for pre-orders)</option>
            <option value="paid">as soon as it's paid</option>
          </select>
        </div>
        <div style={{ ...muted, marginBottom: "12px" }}>Refunds, edits and cancellations take them back automatically.</div>
        <label style={row}>
          Joining bonus
          <input type="number" min="0" value={f.joinBonus} disabled={dis} onChange={(e) => set({ joinBonus: e.target.value })} style={{ ...input, width: "90px" }} />
          {f.pointsName}
        </label>
        <label style={row}>
          Birthday bonus
          <input type="number" min="0" value={f.birthdayBonus} disabled={dis} onChange={(e) => set({ birthdayBonus: e.target.value })} style={{ ...input, width: "90px" }} />
          {f.pointsName}, once a year on their birthday (set to 0 to turn off)
        </label>
        <div style={{ fontWeight: 600, margin: "14px 0 6px" }}>Follow us on social</div>
        <div style={{ ...muted, marginBottom: "6px" }}>Given once per account when they click through. There's no way to check they actually followed, so keep these small.</div>
        <ListEditor
          rows={f.socials}
          setRows={(socials) => set({ socials })}
          disabled={dis}
          addLabel="Add a social account"
          blank={{ label: "", url: "", points: "50" }}
          cols={[
            { key: "label", placeholder: "Follow us on Instagram", width: "220px", aria: "Label" },
            { key: "url", placeholder: "https://instagram.com/…", width: "240px", aria: "Link" },
            { key: "points", type: "number", width: "80px", suffix: f.pointsName, aria: "Amount" },
          ]}
        />
      </s-section>
      <s-section heading="Tiers">
        <div style={{ ...muted, marginBottom: "8px" }}>
          By what the member spent this calendar year (after discounts, before tax and shipping); everyone starts over on January 1. Tiers don't change earning. A tier with a
          code gives members who reach it (or pass it) a one-time % off code, once each year and good for a year; it shows under Your codes on their Rewards page.
          Each member's tier is added to their Shopify
          customer as a tag with the tier's name (e.g. "{f.tiers[f.tiers.length - 1]?.name ?? "Momobean"}"), so a sale can target a customer segment of
          that tag. The first tier is everyone, so it has no tag. One tier must start at {money(0, cur)}.
        </div>
        <ListEditor
          rows={f.tiers}
          setRows={(tiers) => set({ tiers })}
          disabled={dis}
          addLabel="Add a tier"
          blank={{ name: "", threshold: "", perks: "", image: "", codePercent: "" }}
          cols={[
            {
              key: "image",
              width: "150px",
              aria: "Tier picture",
              options: [["", "Picture: by name"], ...TIER_ART.map((k) => [k, k[0].toUpperCase() + k.slice(1)]), ["none", "No picture"]],
              preview: (r) => {
                const key = TIER_ART.includes(r.image) ? r.image : r.image === "none" ? null : TIER_ART.find((k) => k === String(r.name ?? "").trim().toLowerCase());
                return key ? <img src={`/loyalty/tiers/${key}.png`} alt="" width="40" height="40" style={{ objectFit: "contain" }} /> : <span style={{ width: "40px" }} />;
              },
            },
            { key: "name", placeholder: "Momobean", width: "120px", aria: "Tier name" },
            { key: "threshold", type: "number", width: "90px", label: "from", suffix: cur, aria: "Spend from" },
            { key: "codePercent", type: "number", width: "70px", label: "code", suffix: "% off", aria: "Code % off (empty for none)" },
            { key: "perks", placeholder: "Shown to members, e.g. Exclusive Momobean sales", width: "320px", aria: "Perks" },
          ]}
        />
      </s-section>
      <s-section heading="Rewards">
        <div style={{ ...muted, marginBottom: "8px" }}>
          Each one makes a one-time discount code only that customer can use. Codes never expire. <strong>Cash out</strong> turns all of a member&apos;s{" "}
          {f.pointsName} into one $ off code (e.g. 100 per {money(1, cur)}: 830 {f.pointsName} → {money(8, cur)} off for 800), so they don&apos;t have to redeem a small
          reward again and again. <strong>% off</strong> takes that percent off the order.
        </div>
        <ListEditor
          rows={f.rewards}
          setRows={(rewards) => set({ rewards })}
          disabled={dis}
          addLabel="Add a reward"
          blank={{ type: "amount", name: "", points: "", amount: "", minSubtotal: "" }}
          cols={[
            {
              key: "type",
              width: "120px",
              aria: "Kind of reward",
              options: [
                ["amount", "$ off"],
                ["percent", "% off"],
                ["cashout", "Cash out"],
              ],
            },
            { key: "name", placeholder: "$5 off", width: "130px", aria: "Reward name" },
            { key: "points", type: "number", width: "90px", label: (r) => (r.type === "cashout" ? "every" : null), suffix: f.pointsName, aria: "Cost" },
            {
              key: "amount",
              type: "number",
              step: "0.01",
              width: "80px",
              label: (r) => (r.type === "cashout" ? "=" : "for"),
              suffix: (r) => (r.type === "percent" ? "% off" : `${cur} off`),
              aria: "Amount off",
            },
            { key: "minSubtotal", type: "number", step: "0.01", width: "80px", label: "min. order", aria: "Minimum order" },
          ]}
        />
      </s-section>
      {canManage && (
        <s-section>
          <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
            <s-button
              variant="primary"
              onClick={() =>
                fetcher.submit(
                  {
                    intent: "settings",
                    enabled: f.enabled ? "1" : "",
                    programName: f.programName,
                    pointsPerDollar: f.pointsPerDollar,
                    earnOn: f.earnOn,
                    joinBonus: f.joinBonus,
                    birthdayBonus: f.birthdayBonus,
                    pointsName: f.pointsName,
                    pointName: f.pointName,
                    openFrom: f.openFrom,
                    tiers: JSON.stringify(f.tiers),
                    rewards: JSON.stringify(f.rewards),
                    socials: JSON.stringify(f.socials),
                  },
                  { method: "post" },
                )
              }
              {...(fetcher.state !== "idle" ? { loading: true } : {})}
              {...(!dirty ? { disabled: true } : {})}
            >
              Save settings
            </s-button>
            {fetcher.state === "idle" && fetcher.data?.error && <span style={{ color: "#b42318" }}>{fetcher.data.error}</span>}
            {fetcher.state === "idle" && fetcher.data?.ok && !dirty && <span style={{ color: "#1a5e20" }}>Saved</span>}
          </div>
        </s-section>
      )}
    </>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
