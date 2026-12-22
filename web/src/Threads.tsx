import { useState } from "react";
import type { CommentPlain, CommentStatus, SuggestionPlain } from "../../src/model/comments";
import { assigneeLabel, firstLine, relativeTime, STATUS_COLOR, STATUS_LABEL } from "./comments";

const CloseIcon = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);
const Chevron = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 6l6 6-6 6" />
  </svg>
);

export interface SuggestionActions {
  ghostId: string | null;
  onToggleGhost: (id: string) => void;
  onApply: (id: string) => void;
  onDismiss: (id: string) => void;
}

const STALE_TEXT = "The elements changed since. Ask Claude again.";

/** Summary + Show change / Apply / Dismiss for a pending suggestion; a status label for the others. */
export function SuggestionBody({ s, act, onAck }: { s: SuggestionPlain; act: SuggestionActions; onAck?: (id: string) => void }) {
  if (s.status !== "pending") {
    const label = s.status === "applied" ? "Applied" : s.status === "dismissed" ? "Dismissed" : "Stale";
    return (
      <div className={`sugg done ${s.status}`}>
        <div className="sugg-head">
          <span className="badge">Suggestion</span>
          <strong>{label}</strong>
        </div>
        <p>{s.summary}</p>
        {s.status === "stale" && <p className="muted">{STALE_TEXT}</p>}
        {s.status === "stale" && onAck && (
          <button type="button" className="btn small" onClick={() => onAck(s.id)}>
            OK
          </button>
        )}
      </div>
    );
  }
  const on = act.ghostId === s.id;
  return (
    <div className="sugg">
      <div className="sugg-head">
        <span className="badge">Suggestion</span>
      </div>
      <p>{s.summary}</p>
      <div className="sugg-btns">
        <button type="button" className={`btn small${on ? " on" : ""}`} aria-pressed={on} onClick={() => act.onToggleGhost(s.id)}>
          {on ? "Hide change" : "Show change"}
        </button>
        <button type="button" className="btn small apply" onClick={() => act.onApply(s.id)}>
          Apply
        </button>
        <button type="button" className="btn small" onClick={() => act.onDismiss(s.id)}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

/** Floating card with the suggestions of the shown screen/variant ("‹ 1/3 ›" when several). */
export function SuggestionCard({ items, act, onAck }: { items: SuggestionPlain[]; act: SuggestionActions; onAck: (id: string) => void }) {
  const [i, setI] = useState(0);
  if (items.length === 0) return null;
  const at = Math.min(i, items.length - 1);
  const s = items[at]!;
  return (
    <aside className="sugg-card" aria-label="Suggestion">
      {items.length > 1 && (
        <div className="pager">
          <button type="button" aria-label="Previous suggestion" onClick={() => setI((at + items.length - 1) % items.length)}>
            ‹
          </button>
          <span>
            {at + 1}/{items.length}
          </span>
          <button type="button" aria-label="Next suggestion" onClick={() => setI((at + 1) % items.length)}>
            ›
          </button>
        </div>
      )}
      <SuggestionBody s={s} act={act} onAck={onAck} />
    </aside>
  );
}

export interface ThreadsProps {
  threads: CommentPlain[];
  /** D87: threads whose screen or part was deleted -> the note to show ("Screen deleted"); read-only */
  gone: ReadonlyMap<string, string>;
  pins: Map<string, number>;
  orphaned: Set<string>;
  suggestions: SuggestionPlain[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  showResolved: boolean;
  onShowResolved: (on: boolean) => void;
  now: number;
  phone: boolean;
  onReply: (id: string, body: string) => void;
  onStatus: (id: string, status: CommentStatus) => void;
  act: SuggestionActions;
  onClose: () => void;
  /** the public viewer: threads can be read, nothing can be changed, replied to or applied */
  readOnly?: boolean;
}

function Pin({ c, n }: { c: CommentPlain; n: number | undefined }) {
  return (
    <span className="pin-s" style={{ background: STATUS_COLOR[c.status] }} aria-hidden="true">
      {n}
    </span>
  );
}

function Row({ c, n, note, onSelect }: { c: CommentPlain; n: number | undefined; note?: string | undefined; onSelect: (id: string) => void }) {
  return (
    <li>
      <button type="button" className={`trow${c.status === "resolved" ? " resolved" : ""}`} onClick={() => onSelect(c.id)}>
        <span className="dot-s" style={{ color: STATUS_COLOR[c.status] }} aria-hidden="true" />
        <span className="trow-text">
          {n} - {firstLine(c.body)}
          {note && <small className="muted"> ({note})</small>}
        </span>
        <Chevron />
      </button>
    </li>
  );
}

function ThreadList({ p }: { p: ThreadsProps }) {
  const live = p.threads.filter((c) => c.status !== "resolved");
  const done = p.threads.filter((c) => c.status === "resolved");
  return (
    <>
      {p.threads.length === 0 && <p className="muted pad">{p.readOnly ? "No comments yet." : "No comments yet. Use Comment to mark an area."}</p>}
      {live.length > 0 && (
        <ul className="tlist">
          {live.map((c) => (
            <Row key={c.id} c={c} n={p.pins.get(c.id)} onSelect={p.onSelect} />
          ))}
        </ul>
      )}
      <ShowResolved p={p} count={done.length} />
      {p.showResolved && done.length > 0 && (
        <ul className="tlist">
          {done.map((c) => (
            <Row key={c.id} c={c} n={p.pins.get(c.id)} note={p.gone.get(c.id)} onSelect={p.onSelect} />
          ))}
        </ul>
      )}
    </>
  );
}

function ShowResolved({ p, count }: { p: ThreadsProps; count: number }) {
  return (
    <label className="check">
      <input type="checkbox" checked={p.showResolved} onChange={(e) => p.onShowResolved(e.target.checked)} />
      Show resolved ({count})
    </label>
  );
}

function Thread({ c, p }: { c: CommentPlain; p: ThreadsProps }) {
  const [reply, setReply] = useState("");
  const goneNote = p.gone.get(c.id);
  const linked = p.suggestions.filter((s) => s.commentId === c.id);
  const others = p.threads.filter((o) => o.id !== c.id && o.status !== "resolved");
  const done = p.threads.filter((o) => o.status === "resolved").length;
  const send = () => {
    const text = reply.trim();
    if (!text) return;
    p.onReply(c.id, text);
    setReply("");
  };
  return (
    <>
      <div className="thead">
        <Pin c={c} n={p.pins.get(c.id)} />
        <h2>Thread {p.pins.get(c.id)}</h2>
        <button type="button" className="icon" aria-label="Back to threads" onClick={() => p.onSelect(null)}>
          <CloseIcon />
        </button>
      </div>
      {goneNote ? (
        <p className="note-orphan" data-testid="gone-note">
          {goneNote}
        </p>
      ) : p.readOnly ? (
        <p className="muted" data-testid="thread-status">
          Status: {STATUS_LABEL[c.status]}
        </p>
      ) : (
        <div className="seg" role="group" aria-label="Status">
          {(["open", "working", "resolved"] as const).map((st) => (
            <button key={st} type="button" className={c.status === st ? "on" : ""} aria-pressed={c.status === st} onClick={() => p.onStatus(c.id, st)}>
              {STATUS_LABEL[st]}
            </button>
          ))}
        </div>
      )}
      <div className="first">
        <strong>{c.body}</strong>
        <small className="muted">
          {c.author.name} · {relativeTime(c.createdAt, p.now)} · {assigneeLabel(c.assignee)}
        </small>
      </div>
      {p.orphaned.has(c.id) && <p className="note-orphan">Orphaned: the marked elements were deleted</p>}
      {c.replies.map((r) => (
        <div key={r.id} className="reply">
          {r.author.name}: {r.body}
        </div>
      ))}
      {linked.map((s) =>
        p.readOnly ? (
          <div key={s.id} className="sugg">
            <div className="sugg-head">
              <span className="badge">Suggestion</span>
            </div>
            <p>{s.summary}</p>
          </div>
        ) : (
          <SuggestionBody key={s.id} s={s} act={p.act} />
        ),
      )}
      {!goneNote && !p.readOnly && (
        <div className="reply-row">
          <input
            className="label-input"
            value={reply}
            placeholder="Reply..."
            aria-label="Reply"
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && send()}
          />
          <button type="button" className="primary send" disabled={!reply.trim()} onClick={send}>
            Send
          </button>
        </div>
      )}
      {!p.phone && others.length > 0 && (
        <>
          <h3>Also open</h3>
          <ul className="tlist">
            {others.map((o) => (
              <Row key={o.id} c={o} n={p.pins.get(o.id)} onSelect={p.onSelect} />
            ))}
          </ul>
        </>
      )}
      <ShowResolved p={p} count={done} />
    </>
  );
}

/** Thread list, or the selected thread (wireframes 02, m3b). */
export function ThreadsPanel(p: ThreadsProps) {
  const c = p.threads.find((t) => t.id === p.selectedId);
  return (
    <div className="threads-body">
      {c ? (
        <Thread key={c.id} c={c} p={p} />
      ) : (
        <>
          <div className="thead">
            <h2>Threads</h2>
            <button type="button" className="icon" aria-label="Close threads" onClick={p.onClose}>
              <CloseIcon />
            </button>
          </div>
          <ThreadList p={p} />
        </>
      )}
    </div>
  );
}
