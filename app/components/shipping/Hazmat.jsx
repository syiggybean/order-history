import { useEffect, useState } from "react";
import { useFetcher, useRevalidator } from "react-router";
import { LabelActions } from "./Labels";
import { input, pill, small } from "./ui";

// ---------------------------------------------------------------------------
// Limited Quantity hazmat: the badge, the pack bench panel (hazmat label from
// Stamps.com + the LQ mark), and the setting for the product tag.
// ---------------------------------------------------------------------------

export function HazmatBadge({ size = "normal" }) {
  return (
    <span
      title="Holds a Limited Quantity hazmat product (e.g. cologne): USPS Ground Advantage hazmat label from the pack bench, plus the Limited Quantity mark"
      style={{ ...pill("#1a1a1a", "#fff"), ...(size === "small" ? { fontSize: "11px" } : {}) }}
    >
      ⚠ HAZMAT · LQ
    </span>
  );
}

// At the pack bench, instead of the Shopify label step
export function HazmatPanel({ box: b, batchId, status, canShip, canPrint, needsPackage, onBought }) {
  const buy = useFetcher();
  const revalidator = useRevalidator();
  const [size, setSize] = useState("4x6");
  const busy = buy.state !== "idle";
  const r = buy.state === "idle" && buy.data?.intent === "buyHazmatLabel" && buy.data.id === b.id ? buy.data : null;
  useEffect(() => {
    if (r?.ok) {
      onBought?.(b.id);
      revalidator.revalidate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r]);
  const ready = status?.stampsConnected && status?.fromZip;
  const staging = status?.stampsEnv !== "production";
  return (
    <div className="sh-rise" style={{ marginTop: "12px", padding: "12px", borderRadius: "10px", background: "#fff8e6", border: "2px solid #1a1a1a" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
        <HazmatBadge />
        <strong>Label for {b.orderName}</strong>
        <span style={{ flex: 1 }} />
        {canShip ? (
          <s-button
            variant="primary"
            onClick={() => buy.submit({ intent: "buyHazmatLabel", id: String(batchId), shipmentId: String(b.id) }, { method: "post" })}
            {...(busy ? { loading: true } : {})}
            {...(!ready || needsPackage ? { disabled: true } : {})}
          >
            {r && !r.ok ? "Try again" : "Buy hazmat label (USPS Ground Advantage)"}
          </s-button>
        ) : (
          <span style={small}>Buying labels needs the Ship permission.</span>
        )}
      </div>
      <div style={{ ...small, marginTop: "6px", color: "#3d2e00" }}>
        Shopify can't sell hazmat labels, so this one comes from the Stamps.com account, declared as hazardous materials. The order is marked shipped in
        Shopify with its tracking.
        {needsPackage ? " Enter the weight first." : ""}
      </div>
      {!status?.stampsConnected && (
        <div style={{ fontSize: "13px", marginTop: "6px", color: "#b42318" }}>Connect the Stamps.com account first (Debug → Label rate test).</div>
      )}
      {status?.stampsConnected && !status?.fromZip && (
        <div style={{ fontSize: "13px", marginTop: "6px", color: "#b42318" }}>Enter the ship-from address on the Label rate test page first.</div>
      )}
      {status?.stampsConnected && staging && (
        <div style={{ fontSize: "13px", marginTop: "6px", color: "#7a4f01" }}>Stamps.com is in test mode: labels bought here are samples and can't be mailed.</div>
      )}
      {r && !r.ok && <div style={{ fontSize: "13px", marginTop: "6px", color: "#b42318" }}>{r.error}</div>}

      <div style={{ marginTop: "10px", paddingTop: "10px", borderTop: "1px solid #e8d9a8" }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
          <strong style={{ fontSize: "13px" }}>Limited Quantity mark</strong>
          <select value={size} onChange={(e) => setSize(e.target.value)} aria-label="Mark size" style={{ ...input, padding: "3px 6px" }}>
            <option value="4x6">4 × 6 label (reduced size, small boxes)</option>
            <option value="letter">Letter sheet (full 100 mm)</option>
          </select>
          {canPrint && <LabelActions kind="mark" size={size} batchId={batchId} shipmentId={b.id} compact />}
        </div>
        <div style={{ ...small, marginTop: "4px" }}>
          Stick it on the address side, within 6 inches of the shipping label, never on the bottom. Use the full-size mark unless the box is too small for it.
        </div>
      </div>
    </div>
  );
}

// Shipping settings: which products are Limited Quantity hazmat (a category or
// collection, and/or a tag)
export function HazmatSettings({ st, canSettings }) {
  const f = useFetcher();
  const initial = () => ({ group: st.hazmatGroup ?? "", tag: st.hazmatTag ?? "hazmat-ltdqty" });
  const [v, setV] = useState(initial);
  useEffect(() => setV(initial()), [st.hazmatTag, st.hazmatGroup]);
  const dirty = v.tag.trim() !== (st.hazmatTag ?? "hazmat-ltdqty") || v.group.trim() !== (st.hazmatGroup ?? "");
  return (
    <s-section heading="Hazmat (Limited Quantity)">
      <s-paragraph>
        Products in this category or collection, or with this tag, are Limited Quantity hazmat (colognes and perfumes). Boxes holding one are marked HAZMAT,
        their label is bought from Stamps.com as USPS Ground Advantage hazmat (Shopify can't sell these), and the Limited Quantity mark prints at the pack bench.
        Boxes are flagged within a few minutes.
      </s-paragraph>
      <div style={{ display: "grid", gap: "8px", marginTop: "8px", maxWidth: "520px" }}>
        <label style={{ display: "grid", gap: "2px" }}>
          <span>Category or collection</span>
          <input
            value={v.group}
            onChange={(e) => setV((x) => ({ ...x, group: e.target.value }))}
            disabled={!canSettings}
            placeholder="None"
            style={input}
            aria-label="Hazmat category or collection"
          />
          <span style={small}>The exact name of a Shopify product category (any level) or a collection, e.g. Eaux de Parfum. Leave empty for none.</span>
        </label>
        <label style={{ display: "grid", gap: "2px" }}>
          <span>Product tag</span>
          <input value={v.tag} onChange={(e) => setV((x) => ({ ...x, tag: e.target.value }))} disabled={!canSettings} style={input} aria-label="Hazmat product tag" />
          <span style={small}>For anything else that's hazmat but not in that category.</span>
        </label>
      </div>
      {canSettings && (
        <div style={{ display: "flex", gap: "8px", alignItems: "center", marginTop: "10px" }}>
          <s-button onClick={() => f.submit({ intent: "hazmatTag", tag: v.tag, group: v.group }, { method: "post" })} {...(f.state !== "idle" ? { loading: true } : {})} {...(!dirty ? { disabled: true } : {})}>
            Save
          </s-button>
          {f.state === "idle" && f.data?.intent === "hazmatTag" && (f.data.error ? <span style={{ color: "#b42318" }}>{f.data.error}</span> : !dirty && <span style={{ color: "#1a5e20" }}>Saved</span>)}
        </div>
      )}
    </s-section>
  );
}
