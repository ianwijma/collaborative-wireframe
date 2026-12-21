import { useMemo, useState } from "react";
import { useIwReady, renderView, viewWf } from "./render";
import type { View } from "./model";
import { wfRows } from "./structure";

/** The generated `.wf` of the current view: numbered, read only. A click on a line selects its element (D46). */
export function WfDrawer({
  view,
  selectedId,
  onSelect,
}: {
  view: View;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const gen = useMemo(() => viewWf(view), [view]);
  const rows = useMemo(() => wfRows(gen.text, gen.lines), [gen]);
  const ready = useIwReady();
  const diagnostics = useMemo(() => {
    if (ready !== true) return [];
    const r = renderView(view);
    return r.kind === "ok" ? r.diagnostics : [`error: ${r.kind === "error" ? r.message : ""}`];
  }, [ready, view]);
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(gen.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard blocked: select the text so Ctrl+C works
      const sel = window.getSelection();
      const el = document.querySelector(".wf-lines");
      if (sel && el) {
        sel.selectAllChildren(el);
      }
    }
  };

  return (
    <div className="wf">
      <ol className="wf-lines" data-testid="wf-text" aria-label=".wf text">
        {rows.map((r) => {
          const on = r.selectId !== undefined && r.selectId === selectedId;
          return (
            <li key={r.line}>
              {r.selectId !== undefined ? (
                <button
                  type="button"
                  className={`wf-line${on ? " on" : ""}`}
                  data-testid="wf-line"
                  data-line={r.line}
                  aria-pressed={on}
                  onClick={() => onSelect(r.selectId!)}
                >
                  <span className="no">{r.line}</span>
                  <code>{r.text}</code>
                </button>
              ) : (
                <div className="wf-line plain" data-testid="wf-line" data-line={r.line}>
                  <span className="no">{r.line}</span>
                  <code>{r.text}</code>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {diagnostics.length > 0 && (
        <ul className="wf-diags" aria-label="Diagnostics" data-testid="wf-diagnostics">
          {diagnostics.map((d, i) => (
            <li key={i}>{d}</li>
          ))}
        </ul>
      )}
      <p className="hint">Read only. Change it on the canvas or ask Claude.</p>
      <div className="wf-copy">
        <button type="button" className="btn" aria-label="Copy" onClick={copy}>
          Copy
        </button>
        {copied && (
          <span role="status" className="muted">
            Copied
          </span>
        )}
      </div>
    </div>
  );
}
