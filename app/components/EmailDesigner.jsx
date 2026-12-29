import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { emailDocument, sanitizeHtml } from "../email-html";

// ---------------------------------------------------------------------------
// An email template designer: a list of emails on the left, and for the chosen
// one its subject, a visual or HTML editor, variables to insert, a live
// preview, Save / Send a test / Reset. The page's action handles the intents
// saveEmail, resetEmail and testEmail.
//
//   templates   [{ key, name, description, subject, html, enabled, customized, updatedBy, updatedAt }]
//   variables   [{ name, label, sample }]
//   render      (text, values, { html }) => string
//   unknown     (subject, html) => [names that aren't variables]
// ---------------------------------------------------------------------------

const muted = { color: "#616161" };
const small = { fontSize: "12px", color: "#616161" };
const btn = { appearance: "none", border: "1px solid #c9c9c9", background: "#fff", borderRadius: "8px", padding: "6px 12px", font: "inherit", fontSize: "13px", cursor: "pointer" };
const dark = { ...btn, background: "#1a1a1a", color: "#fff", border: "1px solid #1a1a1a" };
const field = { border: "1px solid #c9c9c9", borderRadius: "8px", padding: "6px 10px", font: "inherit", fontSize: "13px", background: "#fff" };
const linkStyle = { appearance: "none", border: "none", background: "none", padding: 0, color: "#005bd3", cursor: "pointer", font: "inherit" };
const tagStyle = { background: "#ebebeb", color: "#4a4a4a", padding: "1px 8px", borderRadius: "8px", fontSize: "12px", fontWeight: 600 };
const fmt = (iso) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");

export function EmailDesigner({ templates, variables, render, unknown, canEdit, from, enabledHelp }) {
  const [key, setKey] = useState(templates[0]?.key ?? null);
  const tpl = templates.find((t) => t.key === key) ?? templates[0];
  if (!tpl) return <div style={muted}>Loading emails…</div>;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: "16px", alignItems: "start" }}>
      <style>{`
        .ed-editor:empty:before { content: attr(data-placeholder); color: #8a8a8a; }
        .ed-html p { margin: 0 0 8px; }
        .ed-html ul, .ed-html ol { margin: 4px 0 8px; padding-left: 22px; }
        .ed-html a { color: #005bd3; }
        .ed-html img { max-width: 100%; height: auto; }
      `}</style>
      <div style={{ border: "1px solid #e3e3e3", borderRadius: "12px", background: "#fff", overflow: "hidden" }}>
        {templates.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setKey(t.key)}
            style={{
              display: "grid",
              gap: "3px",
              width: "100%",
              textAlign: "left",
              padding: "10px 12px",
              border: "none",
              borderBottom: "1px solid #f0f0f0",
              background: t.key === tpl.key ? "#f1f6ff" : "#fff",
              font: "inherit",
              cursor: "pointer",
            }}
          >
            <span style={{ fontWeight: 600, fontSize: "13px" }}>{t.name}</span>
            <span style={{ display: "flex", gap: "6px", alignItems: "center" }}>
              <span style={{ ...tagStyle, ...(t.enabled ? { background: "#d9f2df", color: "#1a5e20" } : {}) }}>{t.enabled ? "On" : "Off"}</span>
              {t.customized && <span style={small}>edited</span>}
            </span>
          </button>
        ))}
      </div>
      <TemplateEditor
        key={`${tpl.key}:${tpl.updatedAt ?? "default"}`}
        tpl={tpl}
        variables={variables}
        render={render}
        unknown={unknown}
        canEdit={canEdit}
        from={from}
        enabledHelp={enabledHelp?.[tpl.key]}
      />
    </div>
  );
}

function TemplateEditor({ tpl, variables, render, unknown, canEdit, from, enabledHelp }) {
  const save = useFetcher();
  const test = useFetcher();
  const [subject, setSubject] = useState(tpl.subject);
  const [html, setHtml] = useState(tpl.html);
  const [enabled, setEnabled] = useState(tpl.enabled);
  const [target, setTarget] = useState("body");
  const [mode, setMode] = useState(() => (/<(table|td|center|font)\b|style="/i.test(tpl.html) ? "html" : "visual"));
  const [visualKey, setVisualKey] = useState(0);
  const editor = useRef(null);
  const codeRef = useRef(null);
  const subjectRef = useRef(null);
  const dirty = subject !== tpl.subject || html !== tpl.html || enabled !== tpl.enabled;
  const samples = Object.fromEntries(variables.map((v) => [v.name, v.sample]));
  const bad = unknown(subject, html);
  const insert = (name) => {
    const token = `{{${name}}}`;
    if (target === "subject" && subjectRef.current) {
      const el = subjectRef.current;
      const start = el.selectionStart ?? subject.length;
      const end = el.selectionEnd ?? subject.length;
      setSubject(subject.slice(0, start) + token + subject.slice(end));
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + token.length, start + token.length);
      });
    } else if (mode === "html" && codeRef.current) {
      const el = codeRef.current;
      const start = el.selectionStart ?? html.length;
      const end = el.selectionEnd ?? html.length;
      setHtml(html.slice(0, start) + token + html.slice(end));
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + token.length, start + token.length);
      });
    } else editor.current?.insert(token);
  };
  const switchTo = (m) => {
    if (m === "visual") setVisualKey((k) => k + 1);
    setMode(m);
  };
  const tab = (on) => ({ ...btn, padding: "2px 10px", fontSize: "12px", ...(on ? { background: "#303030", color: "#fff", border: "1px solid #303030" } : {}) });
  return (
    <div style={{ display: "grid", gap: "12px" }}>
      <div style={{ border: "1px solid #e3e3e3", borderRadius: "12px", background: "#fff", padding: "14px", display: "grid", gap: "10px" }}>
        <div style={{ display: "grid", gap: "2px" }}>
          <strong style={{ fontSize: "15px" }}>{tpl.name}</strong>
          <span style={muted}>{tpl.description}</span>
          {tpl.updatedBy && <span style={small}>Last edited by {tpl.updatedBy} {fmt(tpl.updatedAt)}</span>}
        </div>
        <label style={{ display: "flex", gap: "6px", alignItems: "center", fontSize: "13px" }}>
          <input type="checkbox" checked={enabled} disabled={!canEdit} onChange={(e) => setEnabled(e.target.checked)} />
          Send this automatically
          {enabledHelp && <span style={small}>({enabledHelp})</span>}
        </label>
        <label style={{ display: "grid", gap: "4px", fontSize: "13px" }}>
          <span style={muted}>Subject</span>
          <input ref={subjectRef} value={subject} disabled={!canEdit} onFocus={() => setTarget("subject")} onChange={(e) => setSubject(e.target.value)} style={{ ...field, fontSize: "14px" }} />
        </label>
        <div style={{ display: "grid", gap: "4px", fontSize: "13px" }} onFocusCapture={(e) => e.target !== subjectRef.current && setTarget("body")}>
          <span style={{ display: "flex", gap: "6px", alignItems: "center" }}>
            <span style={muted}>Email</span>
            {canEdit && (
              <span style={{ display: "flex", gap: "4px", marginLeft: "auto" }}>
                <button type="button" style={tab(mode === "visual")} onClick={() => switchTo("visual")}>
                  Visual
                </button>
                <button type="button" style={tab(mode === "html")} onClick={() => switchTo("html")}>
                  HTML
                </button>
              </span>
            )}
          </span>
          {canEdit && mode === "html" ? (
            <>
              <textarea
                ref={codeRef}
                aria-label="Email HTML"
                value={html}
                spellCheck={false}
                onChange={(e) => setHtml(e.target.value)}
                style={{ ...field, minHeight: "280px", fontFamily: "ui-monospace, Menlo, Consolas, monospace", fontSize: "12px", lineHeight: 1.45, whiteSpace: "pre", overflow: "auto", resize: "vertical" }}
              />
              <span style={small}>
                Tables, inline styles (style="…"), colors and images from https addresses work. &lt;style&gt; blocks, scripts and forms are removed when saved, as most email apps ignore them
                anyway. The preview shows exactly what will be sent.
              </span>
            </>
          ) : canEdit ? (
            <RichEditor key={visualKey} initial={html} onChange={setHtml} label="Email body" apiRef={editor} minHeight="200px" />
          ) : (
            <div className="ed-html" style={{ border: "1px solid #eee", borderRadius: "8px", padding: "10px" }} dangerouslySetInnerHTML={{ __html: tpl.html }} />
          )}
        </div>
        {canEdit && (
          <div style={{ display: "grid", gap: "6px" }}>
            <span style={{ ...small, fontWeight: 600 }}>Insert into the {target === "subject" ? "subject" : "email"}:</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
              {variables.map((v) => (
                <button
                  key={v.name}
                  type="button"
                  title={`{{${v.name}}}: e.g. ${v.sample}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insert(v.name)}
                  style={{ ...btn, padding: "2px 8px", fontSize: "12px", background: "#f6f6f6" }}
                >
                  {v.label}
                </button>
              ))}
            </div>
            <span style={small}>
              A fallback for empty values: <code>{'{{customer.first_name | default: "there"}}'}</code>. The code block and button look best edited in HTML.
            </span>
          </div>
        )}
        {bad.length > 0 && <span style={{ color: "#8e1f0b", fontSize: "13px" }}>Not a variable: {bad.map((u) => `{{${u}}}`).join(", ")}. It would be sent as typed.</span>}
        {canEdit ? (
          <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" style={dark} disabled={!dirty || save.state !== "idle"} onClick={() => save.submit({ intent: "saveEmail", key: tpl.key, subject, html, enabled: String(enabled) }, { method: "post" })}>
              {save.state !== "idle" ? "Saving…" : "Save email"}
            </button>
            <button type="button" style={btn} disabled={test.state !== "idle"} onClick={() => test.submit({ intent: "testEmail", subject, html }, { method: "post" })}>
              {test.state !== "idle" ? "Sending…" : "Send a test to me"}
            </button>
            {tpl.customized && (
              <button type="button" style={{ ...linkStyle, fontSize: "13px" }} onClick={() => save.submit({ intent: "resetEmail", key: tpl.key }, { method: "post" })}>
                Reset to the original wording
              </button>
            )}
            {dirty && <span style={small}>Unsaved changes</span>}
            {save.data?.error && <span style={{ color: "#8e1f0b" }}>{save.data.error}</span>}
            {test.data?.sentTo && <span style={{ color: "#1a5e20", fontSize: "13px" }}>Test sent to {test.data.sentTo}</span>}
            {test.data?.error && <span style={{ color: "#8e1f0b", fontSize: "13px" }}>{test.data.error}</span>}
          </div>
        ) : (
          <span style={small}>Only staff who can manage rewards can change these emails.</span>
        )}
      </div>
      <div style={{ border: "1px solid #e3e3e3", borderRadius: "12px", background: "#fff", overflow: "hidden" }}>
        <div style={{ padding: "10px 14px", borderBottom: "1px solid #eee", background: "#fafafa", fontSize: "13px", display: "grid", gap: "2px" }}>
          <span style={small}>Preview with a sample member</span>
          {from && (
            <span>
              <span style={muted}>From:</span> {from}
            </span>
          )}
          <span>
            <span style={muted}>To:</span> {samples["customer.name"]} &lt;{samples["customer.email"]}&gt;
          </span>
          <span>
            <span style={muted}>Subject:</span> <strong>{render(subject, samples)}</strong>
          </span>
        </div>
        <EmailFrame html={sanitizeHtml(render(html, samples, { html: true }), { email: true })} />
      </div>
    </div>
  );
}

export function EmailFrame({ html }) {
  const ref = useRef(null);
  const [height, setHeight] = useState(200);
  const fit = () => {
    const d = ref.current?.contentDocument;
    if (d?.documentElement) setHeight(Math.min(Math.max(d.documentElement.scrollHeight, 120), 2000));
  };
  const doc = emailDocument(html).replace("<body>", '<head><base target="_blank"></head><body style="margin:0;padding:14px">');
  return <iframe ref={ref} title="Email preview" sandbox="allow-same-origin allow-popups" srcDoc={doc} onLoad={fit} style={{ width: "100%", height: `${height}px`, border: 0, display: "block" }} />;
}

export function RichEditor({ initial = "", onChange, placeholder, label, minHeight = "130px", apiRef }) {
  const ref = useRef(null);
  const saved = useRef(null);
  if (apiRef) {
    apiRef.current = {
      insert: (text) => {
        ref.current?.focus();
        if (saved.current) {
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(saved.current);
        }
        document.execCommand("insertText", false, text);
        onChange?.(ref.current?.innerHTML ?? "");
      },
    };
  }
  const [linking, setLinking] = useState(null);
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (ref.current && initial) {
      ref.current.innerHTML = initial;
      onChange?.(initial);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const changed = () => onChange?.(ref.current?.innerHTML ?? "");
  const restore = () => {
    if (!saved.current) return;
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(saved.current);
  };
  const cmd = (name, arg) => {
    ref.current?.focus();
    restore();
    document.execCommand(name, false, arg);
    changed();
  };
  const remember = () => {
    const sel = window.getSelection();
    if (sel?.rangeCount && ref.current?.contains(sel.anchorNode)) saved.current = sel.getRangeAt(0).cloneRange();
  };
  const tool = (title, content, onClick) => (
    <button type="button" title={title} aria-label={title} onMouseDown={(e) => e.preventDefault()} onClick={onClick} style={{ ...btn, padding: "2px 8px", fontSize: "13px", minWidth: "30px" }}>
      {content}
    </button>
  );
  const finishLink = () => {
    const v = url.trim();
    if (v) {
      if (linking === "link") cmd("createLink", /^(https?:|mailto:|tel:|\{\{)/i.test(v) ? v : `https://${v}`);
      else if (/^https:\/\//i.test(v)) cmd("insertImage", v);
    }
    setLinking(null);
    setUrl("");
  };
  return (
    <div style={{ border: "1px solid #c9c9c9", borderRadius: "8px", background: "#fff" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", padding: "6px", borderBottom: "1px solid #eee", alignItems: "center" }}>
        {tool("Bold", <b>B</b>, () => cmd("bold"))}
        {tool("Italic", <i>I</i>, () => cmd("italic"))}
        {tool("Underline", <u>U</u>, () => cmd("underline"))}
        {tool("Bulleted list", "• List", () => cmd("insertUnorderedList"))}
        {tool("Numbered list", "1. List", () => cmd("insertOrderedList"))}
        {tool("Link", "🔗 Link", () => (remember(), setLinking("link")))}
        {tool("Image (https address)", "🖼 Image", () => (remember(), setLinking("image")))}
        {tool("Clear formatting", "Clear", () => cmd("removeFormat"))}
        {linking && (
          <span style={{ display: "inline-flex", gap: "4px", alignItems: "center" }}>
            <input
              autoFocus
              aria-label={linking === "link" ? "Link address" : "Image address"}
              placeholder={linking === "link" ? "https://… or {{rewards.url}}" : "https://… (image)"}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  finishLink();
                }
                if (e.key === "Escape") setLinking(null);
              }}
              style={{ ...field, padding: "3px 8px", width: "240px" }}
            />
            {tool("Add", "Add", finishLink)}
          </span>
        )}
      </div>
      <div
        ref={ref}
        role="textbox"
        aria-multiline="true"
        aria-label={label}
        contentEditable
        suppressContentEditableWarning
        data-placeholder={placeholder}
        onInput={changed}
        onBlur={remember}
        onKeyUp={remember}
        onMouseUp={remember}
        className="ed-editor ed-html"
        style={{ minHeight, padding: "8px 10px", outline: "none", fontSize: "14px", lineHeight: 1.45, overflowWrap: "anywhere" }}
      />
    </div>
  );
}
