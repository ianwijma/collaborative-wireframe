import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  EXPORT_FORMATS,
  baseName,
  exportUrl,
  filterOptions,
  sameTarget,
  timelineRows,
  type ExportFormat,
  type FilterId,
  type History,
  type MirrorChange,
  type PreviewData,
  type PreviewTarget,
} from "./history";
import { useSize } from "./hooks";
import { fitScale } from "./fit";
import { renderWf, useIwReady } from "./render";
import type { Session } from "./sync";

/** Right panel (desktop) or full-height sheet (phone) content: wireframe 04. `preview` is shown on top (phone only). */
export function TimelineBody({
  history,
  error,
  now,
  active,
  onPick,
  onCheckpoint,
  onUndoLlm,
  onRedo,
  busy,
  preview,
}: {
  history: History | undefined;
  error: boolean;
  now: number;
  active: PreviewTarget | null;
  onPick: (target: PreviewTarget, summary: string) => void;
  onCheckpoint: () => void;
  onUndoLlm: () => void;
  onRedo: () => void;
  busy: boolean;
  preview?: ReactNode;
}) {
  const [filter, setFilter] = useState<FilterId>("all");
  const options = useMemo(() => filterOptions(history?.entries ?? []), [history?.entries]);
  // the author of the chosen filter may be gone after a refresh
  const shown = options.some((o) => o.id === filter) ? filter : "all";
  const rows = history ? timelineRows(history, shown, now) : [];
  const undo = history?.undo;

  return (
    <div className="timeline">
      {preview}
      <div className="seg" role="group" aria-label="Filter by author">
        {options.map((o) => (
          <button key={o.id} type="button" className={shown === o.id ? "on" : ""} aria-pressed={shown === o.id} onClick={() => setFilter(o.id)}>
            {o.label}
          </button>
        ))}
      </div>
      {history?.warning && (
        <p className="note-warn" role="status">
          {history.warning}
        </p>
      )}
      {error && !history && (
        <p className="note error" role="status">
          Could not load the history
        </p>
      )}
      <ol className="tl-list" aria-label="Timeline entries">
        {rows.map((r) => {
          const on = sameTarget(active, r.target);
          return (
            <li key={r.key}>
              <button
                type="button"
                className={`tl-row${on ? " on" : ""}${r.previewable ? "" : " old"}`}
                aria-pressed={r.previewable ? on : undefined}
                disabled={!r.previewable}
                onClick={() => onPick(r.target, r.summary)}
              >
                <span className={`tl-dot ${r.dot}`} aria-hidden="true" />
                <span className="tl-text">
                  <span className="tl-sum">{r.summary}</span>
                  <span className="tl-sub">{r.previewable ? r.sub : `${r.sub} - too old to preview`}</span>
                </span>
              </button>
            </li>
          );
        })}
        {history && rows.length === 0 && <li className="tl-empty">Nothing here yet</li>}
        {!history && !error && <li className="tl-empty">Loading</li>}
      </ol>
      <div className="tl-foot">
        <p className="tl-hint">Undo keeps your edits.</p>
        <div className="tl-btns">
          <button type="button" className="btn on grow" disabled={busy || !undo?.canUndoLlm} onClick={onUndoLlm}>
            {`Undo Claude's changes (${undo?.llmCount ?? 0})`}
          </button>
          <button type="button" className="btn" disabled={busy || !undo?.canRedo} onClick={onRedo}>
            Redo
          </button>
        </div>
        <button type="button" className="btn wide" disabled={busy} onClick={onCheckpoint}>
          + Checkpoint
        </button>
      </div>
    </div>
  );
}

/** The read-only look at an earlier point: dashed frame, "Preview only" badge, Restore. */
export function PreviewPane({
  title,
  data,
  loading,
  error,
  seed,
  busy,
  onRestore,
  onClose,
}: {
  title: string;
  data: PreviewData | undefined;
  loading: boolean;
  error: boolean;
  seed: number | undefined;
  busy: boolean;
  onRestore: () => void;
  onClose: () => void;
}) {
  const ready = useIwReady();
  const [frameRef, frame] = useSize<HTMLDivElement>();
  const art = useMemo(
    () => (ready === true && data?.exists ? renderWf(data.wf, data.style, seed) : undefined),
    [ready, data, seed],
  );
  const scale = art && art.kind === "ok" ? Math.min(1, fitScale(frame, { w: art.width, h: art.height }, 8)) : 0;

  let content: ReactNode;
  if (error) content = <p className="note error">Could not load the preview</p>;
  else if (loading || !data) content = <p className="note">Loading</p>;
  else if (!data.exists) content = <p className="note">This screen did not exist then</p>;
  else if (!art || art.kind === "empty") content = <p className="note">Loading</p>;
  else if (art.kind === "error") content = <p className="note error">{art.message}</p>;
  else
    content = (
      <div
        className="preview-art"
        data-testid="preview-art"
        style={{ width: art.width * scale, height: art.height * scale }}
        // SVG comes from IW's render_svg of the server's flattened .wf
        dangerouslySetInnerHTML={{ __html: art.svg }}
      />
    );

  return (
    <section className="preview" role="region" aria-label="Preview">
      <header className="preview-head">
        <h3>{`Preview: ${title}`}</h3>
        <span className="badge dark">Preview only</span>
        <span className="grow" />
        <button type="button" className="btn on" disabled={busy || loading || error || !data?.exists} onClick={onRestore}>
          Restore this point
        </button>
        <button type="button" className="icon" aria-label="Close preview" title="Close preview" onClick={onClose}>
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </header>
      <div className="preview-frame" ref={frameRef}>
        {content}
      </div>
    </section>
  );
}

/** Small sheet: format SVG / PNG / .wf of the current screen/variant, downloaded through the API. */
export function ExportSheet({
  session,
  screen,
  variant,
  name,
  phone,
  onClose,
}: {
  session: Session;
  screen: string;
  variant: string;
  name: string;
  phone: boolean;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<ExportFormat>("svg");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <section className={`sheet export${phone ? "" : " centered"}`} role="dialog" aria-label="Export">
        {phone && <div className="grab" aria-hidden="true" />}
        <h2>Export</h2>
        <p className="tl-hint">{`${name}, as a file`}</p>
        <div className="seg" role="radiogroup" aria-label="Format">
          {EXPORT_FORMATS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="radio"
              aria-checked={format === f.id}
              className={format === f.id ? "on" : ""}
              onClick={() => setFormat(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="row2">
          <a className="btn on" href={exportUrl(session, format, screen, variant)} download onClick={() => setTimeout(onClose, 0)}>
            Download
          </a>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </section>
    </>
  );
}

/** OQ-76: a mirror file was changed outside the app. */
export function MirrorBanner({
  changes,
  onChoose,
  confirm,
  onForce,
  onCancel,
}: {
  changes: readonly MirrorChange[];
  onChoose: (path: string, action: "import" | "ignore") => void;
  /** set when the import cannot be merged: the whole file would replace the screen */
  confirm?: { path: string; message: string } | null;
  onForce?: (path: string) => void;
  onCancel?: () => void;
}) {
  const first = changes[0];
  if (!first) return null;
  if (confirm && confirm.path === first.path) {
    return (
      <div className="banner mirror" role="alert">
        <span className="mirror-text">{confirm.message}</span>
        <button type="button" className="btn small" onClick={() => onForce?.(first.path)}>
          Replace anyway
        </button>
        <button type="button" className="btn small" onClick={() => onCancel?.()}>
          Cancel
        </button>
      </div>
    );
  }
  return (
    <div className="banner mirror" role="status">
      <span className="mirror-text">{`${baseName(first.path)} was changed outside the app`}</span>
      <button type="button" className="btn small" onClick={() => onChoose(first.path, "import")}>
        Import
      </button>
      <button type="button" className="btn small" onClick={() => onChoose(first.path, "ignore")}>
        Ignore
      </button>
    </div>
  );
}
