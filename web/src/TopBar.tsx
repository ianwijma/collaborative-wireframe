import { llmStatus, useNow, type Peer } from "./presence";
import type { SyncStatus } from "./sync";

const CHIP_LABEL: Record<SyncStatus, string> = {
  connecting: "Connecting",
  synced: "Synced",
  offline: "Offline",
};

/** Distinct human peers (one avatar per user id). */
export function humanAvatars(peers: readonly Peer[]): Peer[] {
  const seen = new Set<string>();
  return peers.filter((p) => {
    if (p.user.kind !== "human" || seen.has(p.user.id)) return false;
    seen.add(p.user.id);
    return true;
  });
}

export function TopBar({
  screenName,
  status,
  peers,
  phone,
  hint,
}: {
  screenName: string;
  status: SyncStatus;
  peers: Peer[];
  phone: boolean;
  /** blue chip shown instead of the Claude chip on a phone (comment mode) */
  hint?: string;
}) {
  const now = useNow(1000);
  const llm = llmStatus(peers, now);
  const humans = humanAvatars(peers);
  const max = phone ? 2 : 4;
  const shown = humans.slice(0, max);
  const more = humans.length - shown.length;

  return (
    <header className="bar">
      <button type="button" className="menu" aria-label="Menu">
        <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
          <path d="M3 6h18M3 12h18M3 18h18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
      <h1 className="name">{screenName}</h1>
      {hint && (
        <span className="chip hint-chip" role="status">
          {hint}
        </span>
      )}
      {llm && !(hint && phone) && (
        <span className={`chip claude ${llm}`} role="status">
          {llm === "working" ? "Claude working" : "Claude idle"}
        </span>
      )}
      <span className={`chip ${status}`} role="status" title={CHIP_LABEL[status]}>
        <span className="dot-s" aria-hidden="true" />
        <span className="chip-text">{CHIP_LABEL[status]}</span>
      </span>
      <div className="avatars" aria-label="People here">
        {shown.map((p) => (
          <span key={p.user.id} className="avatar" style={{ background: p.user.color }} title={p.user.name}>
            {[...p.user.name][0]?.toUpperCase()}
          </span>
        ))}
        {more > 0 && <span className="avatar more">+{more}</span>}
      </div>
      {!phone && (
        <div className="history">
          <button type="button" className="btn small" disabled title="Coming in M5">
            Undo
          </button>
          <button type="button" className="btn small" disabled title="Coming in M5">
            Undo Claude
          </button>
          <button type="button" className="btn small" disabled title="Coming in M5">
            Redo
          </button>
        </div>
      )}
    </header>
  );
}
