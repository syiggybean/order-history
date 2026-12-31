import { useEffect, useMemo, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";

// Reporting → Rosmei: units sold per variant of the active Rosmei listings for
// a chosen date and time range (Pacific time), with on hand and available now.

const cell = { padding: "7px 10px", borderBottom: "1px solid #ebebeb", textAlign: "left", verticalAlign: "top", fontSize: "13px" };
const numCell = { ...cell, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" };
const head = { ...cell, fontWeight: 600, background: "#f7f7f7", position: "sticky", top: 0, zIndex: 1, cursor: "pointer", userSelect: "none", verticalAlign: "bottom" };
const muted = { color: "#616161", fontSize: "12px" };
const input = { padding: "5px 8px", border: "1px solid #c9c9c9", borderRadius: "6px", font: "inherit", fontSize: "13px", background: "#fff" };
const chip = (on) => ({ ...input, cursor: "pointer", padding: "4px 10px", ...(on ? { background: "#303030", color: "#fff", borderColor: "#303030" } : {}) });
const count = (n) => Number(n ?? 0).toLocaleString("en-US");

// Store time (Pacific) as "YYYY-MM-DDTHH:mm"
const pacific = (d = new Date()) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const addDays = (day, n) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
function presets() {
  const now = pacific();
  const today = now.slice(0, 10);
  const first = `${today.slice(0, 8)}01`;
  const lastMonthEnd = addDays(first, -1);
  return [
    ["today", "Today", `${today}T00:00`, now],
    ["yesterday", "Yesterday", `${addDays(today, -1)}T00:00`, `${today}T00:00`],
    ["7d", "Last 7 days", `${addDays(today, -6)}T00:00`, now],
    ["30d", "Last 30 days", `${addDays(today, -29)}T00:00`, now],
    ["month", "This month", `${first}T00:00`, now],
    ["lastMonth", "Last month", `${lastMonthEnd.slice(0, 8)}01T00:00`, `${first}T00:00`],
  ];
}
const show = (local) =>
  local ? new Date(`${local}:00Z`).toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "";

const COLS = [
  { key: "product", label: "Product", num: false },
  { key: "variant", label: "Variant", num: false },
  { key: "sku", label: "SKU", num: false },
  { key: "ordered", label: "Orders", num: true, title: "Units ordered in the range" },
  { key: "refunded", label: "Refunds", num: true, title: "Units refunded, removed from the order or cancelled since" },
  { key: "sold", label: "Net Units Sold", num: true, title: "Orders minus refunds: what's still on the orders" },
  { key: "onHand", label: "On hand", num: true, title: "Now, all locations" },
  { key: "available", label: "Available", num: true, title: "Now, all locations" },
];

export function RosmeiReport() {
  const { rosmei, defaultVendor, shopAdmin } = useLoaderData();
  const run = useFetcher();
  const poll = useFetcher();
  const p = presets();
  const [from, setFrom] = useState(rosmei?.from ?? p[4][2]);
  const [to, setTo] = useState(rosmei?.to ?? p[4][3]);
  const [vendor, setVendor] = useState(rosmei?.vendor ?? defaultVendor);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState({ key: "product", dir: 1 });
  const [hideZero, setHideZero] = useState(false);
  const job = (poll.data?.intent === "rosmeiStatus" ? poll.data.job : null) ?? (run.data?.intent === "rosmeiRun" ? run.data.job : null) ?? rosmei;
  const running = job?.state === "running";
  useEffect(() => {
    if (!running) return;
    const t = setTimeout(() => poll.submit({ intent: "rosmeiStatus" }, { method: "post" }), 2500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, poll.data, run.data]);
  const go = (f = from, t = to) => run.submit({ intent: "rosmeiRun", from: f, to: t, vendor }, { method: "post" });

  const rows = useMemo(() => {
    let list = job?.rows ?? [];
    const t = q.trim().toLowerCase();
    if (t) list = list.filter((r) => [r.product, r.variant, r.sku].some((x) => String(x ?? "").toLowerCase().includes(t)));
    if (hideZero) list = list.filter((r) => r.ordered);
    const c = COLS.find((x) => x.key === sort.key);
    return [...list].sort((a, b) =>
      c.num ? ((a[c.key] ?? 0) - (b[c.key] ?? 0)) * sort.dir : String(a[c.key] ?? "").localeCompare(String(b[c.key] ?? ""), undefined, { numeric: true }) * sort.dir,
    );
  }, [job, q, sort, hideZero]);
  const totals = rows.reduce((t, r) => ({ sold: t.sold + r.sold, ordered: t.ordered + r.ordered, refunded: t.refunded + (r.refunded ?? 0), onHand: t.onHand + (r.tracked ? r.onHand : 0), available: t.available + (r.tracked ? r.available : 0) }), { sold: 0, ordered: 0, refunded: 0, onHand: 0, available: 0 });

  const csv = () => {
    const e = (s) => (/[",\n]/.test(String(s ?? "")) ? `"${String(s).replace(/"/g, '""')}"` : String(s ?? ""));
    const lines = [
      e(`${job.vendor} sales ${show(job.from)} to ${show(job.to)} (Pacific time); stock as of ${new Date(job.finishedAt).toLocaleString("en-US")}`),
      ["Product", "Variant", "SKU", "Orders", "Refunds", "Net Units Sold", "On hand", "Available"].join(","),
      ...rows.map((r) => [r.product, r.variant ?? "", r.sku ?? "", r.ordered, r.refunded ?? 0, r.sold, r.tracked ? r.onHand : "not tracked", r.tracked ? r.available : "not tracked"].map(e).join(",")),
      ["Total", "", "", totals.ordered, totals.refunded, totals.sold, totals.onHand, totals.available].map(e).join(","),
    ];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = `${job.vendor.toLowerCase().replace(/\W+/g, "-")}-report-${job.from.slice(0, 10)}-to-${job.to.slice(0, 10)}.csv`;
    a.click();
  };

  return (
    <div style={{ display: "grid", gap: "12px" }}>
      <div style={{ padding: "12px", border: "1px solid #e3e3e3", borderRadius: "10px", background: "#fff", display: "grid", gap: "10px" }}>
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          {p.map(([id, label, f, t]) => (
            <button
              key={id}
              type="button"
              style={chip(from === f && to.slice(0, 10) === t.slice(0, 10))}
              disabled={running}
              onClick={() => {
                setFrom(f);
                setTo(t);
                go(f, t);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", fontSize: "13px" }}>
          <label style={{ display: "inline-flex", gap: "6px", alignItems: "center" }}>
            From <input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} style={input} />
          </label>
          <label style={{ display: "inline-flex", gap: "6px", alignItems: "center" }}>
            to <input type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} style={input} />
          </label>
          <span style={muted}>Pacific time</span>
          <label style={{ display: "inline-flex", gap: "6px", alignItems: "center", marginLeft: "8px" }}>
            Vendor <input value={vendor} onChange={(e) => setVendor(e.target.value)} style={{ ...input, width: "120px" }} />
          </label>
          <s-button variant="primary" onClick={() => go()} {...(running || run.state !== "idle" ? { loading: true } : {})}>
            Show report
          </s-button>
        </div>
        {run.data?.error && <div style={{ color: "#b42318", fontSize: "13px" }}>{run.data.error}</div>}
        {running && <div style={muted}>{job.step}… (it reads Shopify fresh each time, so it can take a minute for a long range)</div>}
        {job?.state === "failed" && <div style={{ color: "#b42318", fontSize: "13px" }}>That didn&apos;t work: {job.error}. Try again.</div>}
      </div>

      {job?.state === "done" && (
        <>
          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
            <Tile label="Orders" value={count(totals.ordered)} sub={`${show(job.from)} – ${show(job.to)}`} />
            <Tile label="Refunds" value={totals.refunded ? `−${count(totals.refunded)}` : "0"} sub="refunded, removed or cancelled" />
            <Tile label="Net Units Sold" value={count(totals.sold)} sub="orders minus refunds" />
            <Tile label="On hand now" value={count(totals.onHand)} sub="all locations" />
            <Tile label="Available now" value={count(totals.available)} sub="all locations" />
            <Tile label="Listings" value={count(job.products)} sub={`${count(job.rows.length)} variants · ${count(job.orders)} orders`} />
          </div>
          {job.note ? (
            <div style={muted}>{job.note}</div>
          ) : (
            <>
              <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search product, variant or SKU" style={{ ...input, width: "260px" }} aria-label="Search" />
                <label style={{ display: "inline-flex", gap: "6px", alignItems: "center", fontSize: "13px" }}>
                  <input type="checkbox" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} /> Only variants that were ordered
                </label>
                <span style={{ flex: 1 }} />
                <span style={muted}>Stock as of {new Date(job.finishedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
                <s-button onClick={csv}>Download CSV</s-button>
              </div>
              <div style={{ border: "1px solid #e3e3e3", borderRadius: "10px", overflow: "auto", maxHeight: "70vh", background: "#fff" }}>
                <table style={{ width: "100%", borderCollapse: "collapse" }}>
                  <thead>
                    <tr>
                      {COLS.map((c) => (
                        <th
                          key={c.key}
                          title={c.title}
                          style={{ ...head, textAlign: c.num ? "right" : "left" }}
                          onClick={() => setSort((s) => ({ key: c.key, dir: s.key === c.key ? -s.dir : c.num ? -1 : 1 }))}
                        >
                          {c.label}
                          {sort.key === c.key ? (sort.dir > 0 ? " ▲" : " ▼") : ""}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.variantId}>
                        <td style={cell}>
                          <a href={`${shopAdmin}/products/${r.productId.split("/").pop()}`} target="_blank" rel="noreferrer" style={{ color: "#005bd3" }}>
                            {r.product}
                          </a>
                        </td>
                        <td style={cell}>{r.variant ?? <span style={muted}>—</span>}</td>
                        <td style={cell}>{r.sku ?? <span style={muted}>—</span>}</td>
                        <td style={numCell}>{count(r.ordered)}</td>
                        <td style={{ ...numCell, color: r.refunded ? "#8e1f0b" : undefined }}>{r.refunded ? `−${count(r.refunded)}` : "0"}</td>
                        <td style={{ ...numCell, fontWeight: 600 }}>{count(r.sold)}</td>
                        <td style={numCell} title={r.locations.map((l) => `${l.name}: ${l.onHand} on hand, ${l.available} available`).join("\n")}>
                          {r.tracked ? count(r.onHand) : <span style={muted}>not tracked</span>}
                        </td>
                        <td style={numCell} title={r.locations.map((l) => `${l.name}: ${l.available} available`).join("\n")}>
                          {r.tracked ? count(r.available) : <span style={muted}>—</span>}
                        </td>
                      </tr>
                    ))}
                    <tr>
                      <td style={{ ...cell, fontWeight: 700 }} colSpan={3}>
                        Total ({count(rows.length)} variants)
                      </td>
                      <td style={{ ...numCell, fontWeight: 700 }}>{count(totals.ordered)}</td>
                      <td style={{ ...numCell, fontWeight: 700, color: totals.refunded ? "#8e1f0b" : undefined }}>{totals.refunded ? `−${count(totals.refunded)}` : "0"}</td>
                      <td style={{ ...numCell, fontWeight: 700 }}>{count(totals.sold)}</td>
                      <td style={{ ...numCell, fontWeight: 700 }}>{count(totals.onHand)}</td>
                      <td style={{ ...numCell, fontWeight: 700 }}>{count(totals.available)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div style={muted}>
                Orders: units ordered in the range (test orders left out). Refunds: units refunded, removed from the order or cancelled since. Net Units Sold = Orders −
                Refunds.
                On hand and available are now, all locations added together (hover a number for each location).
              </div>
            </>
          )}
        </>
      )}
      {!job && <div style={muted}>Choose a range and click Show report.</div>}
    </div>
  );
}

function Tile({ label, value, sub }) {
  return (
    <div style={{ flex: "1 1 150px", padding: "10px 12px", border: "1px solid #e3e3e3", borderRadius: "10px", background: "#fff" }}>
      <div style={muted}>{label}</div>
      <div style={{ fontSize: "20px", fontWeight: 650, marginTop: "2px", fontVariantNumeric: "tabular-nums" }}>{value}</div>
      {sub && <div style={{ ...muted, marginTop: "2px" }}>{sub}</div>}
    </div>
  );
}
