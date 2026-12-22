import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { renderSVG } from "uqr";
import { useNow } from "./presence";
import { expiryText, getNet, getShare, hintFor, startShare, stopShare, stoppedText, type NetAddress, type ShareStatus } from "./share";
import type { Session } from "./sync";

const CloseIcon = () => (
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

/** A QR code as inline SVG (uqr, drawn in the browser). Always dark on white, so every phone camera reads it. */
export function Qr({ text, testId }: { text: string; testId: string }) {
  const svg = useMemo(() => renderSVG(text, { border: 2, whiteColor: "#ffffff", blackColor: "#000000" }), [text]);
  // the SVG is made by our own bundled encoder from `text`; it holds only rects and paths
  return <div className="qr" data-testid={testId} role="img" aria-label="QR code" dangerouslySetInnerHTML={{ __html: svg }} />;
}

function Dialog({ title, label, phone, onClose, children }: { title: string; label: string; phone: boolean; onClose: () => void; children: ReactNode }) {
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
      <section className={`sheet share-card${phone ? "" : " centered wide"}`} role="dialog" aria-label={label}>
        {phone && <div className="grab" aria-hidden="true" />}
        <div className="share-head">
          <h2>{title}</h2>
          <button type="button" className="icon" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        {children}
      </section>
    </>
  );
}

/** Wireframe 07: "Share public link". View-only link through a Tailscale Funnel (D56). */
export function ShareCard({ session, phone, onClose }: { session: Session; phone: boolean; onClose: () => void }) {
  const [status, setStatus] = useState<ShareStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const busyRef = useRef(false);
  const urlRef = useRef<HTMLInputElement>(null);
  const now = useNow(1000);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      if (busyRef.current) return;
      getShare(session).then(
        (s) => alive && !busyRef.current && setStatus(s),
        () => alive && setFail("The app is not reachable."),
      );
    };
    poll();
    const t = setInterval(poll, 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [session.docId, session.token]);

  const run = (fn: () => Promise<ShareStatus>) => {
    busyRef.current = true;
    setBusy(true);
    setFail(null);
    fn()
      .then(setStatus, (e: unknown) => setFail(e instanceof Error ? e.message : "Something went wrong."))
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
      });
  };

  const copy = () => {
    const url = status?.url;
    if (!url) return;
    const done = () => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    };
    try {
      void navigator.clipboard.writeText(url).then(done, () => urlRef.current?.select());
    } catch {
      urlRef.current?.select();
    }
  };

  const starting = busy || status?.state === "starting";
  const live = status?.state === "live" && status.url && !busy;
  const err = status?.state === "error" && !busy ? status : undefined;
  const stopped = status ? stoppedText(status) : undefined;
  const hint = err ? hintFor(err) : undefined;

  return (
    <Dialog title="Public link" label="Public link" phone={phone} onClose={onClose}>
      <p className="muted share-note">Anyone with the link can view. Nobody can edit.</p>
      {fail && (
        <p className="share-error" role="alert" data-testid="share-error">
          {fail}
        </p>
      )}
      {!status && !fail && <p className="muted">Loading</p>}
      {stopped && !starting && (
        <p className="share-stopped" role="status" data-testid="share-status">
          Public link stopped
          <small className="muted"> {stopped}</small>
        </p>
      )}
      {hint && (
        <div className="share-error" role="alert" data-testid="share-error">
          <strong>{hint.title}</strong>
          <span>{hint.text}</span>
          {hint.link && (
            <a href={hint.link} target="_blank" rel="noopener noreferrer" className="btn small">
              Open Tailscale settings
            </a>
          )}
        </div>
      )}
      {starting && (
        <p className="share-starting" role="status" data-testid="share-status">
          Starting the link
        </p>
      )}
      {live && status?.url && (
        <>
          <div className="share-url-row">
            <input
              ref={urlRef}
              className="label-input wide"
              readOnly
              value={status.url}
              aria-label="Public link"
              data-testid="share-url"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn" data-testid="share-copy" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="share-live">
            <Qr text={status.url} testId="share-qr" />
            <div className="share-side">
              <span className="badge live" role="status" data-testid="share-status">
                Link is live
              </span>
              <strong data-testid="share-expires">{status.expiresAt ? expiryText(status.expiresAt, now) : ""}</strong>
              <span className="muted">After that the link stops working.</span>
              <button type="button" className="btn danger" data-testid="share-stop" disabled={busy} onClick={() => run(() => stopShare(session))}>
                Stop sharing
              </button>
            </div>
          </div>
        </>
      )}
      {!live && !starting && status && (
        <button type="button" className="btn on" data-testid="share-start" onClick={() => run(() => startShare(session))}>
          {err || stopped ? "Start again" : "Start sharing"}
        </button>
      )}
    </Dialog>
  );
}

/** Wireframe m4b-desktop-qr: "Open on phone". The radios pick an address from `/api/net` (D56: LAN or Tailscale). */
export function OpenOnPhoneCard({ session, phone, onClose }: { session: Session; phone: boolean; onClose: () => void }) {
  const [list, setList] = useState<NetAddress[] | null>(null);
  const [fail, setFail] = useState(false);
  const [pick, setPick] = useState(0);

  useEffect(() => {
    let alive = true;
    getNet(session).then(
      (l) => alive && setList(l.filter((a) => a.kind !== "local")),
      () => alive && setFail(true),
    );
    return () => {
      alive = false;
    };
  }, [session.docId, session.token]);

  const chosen = list?.[Math.min(pick, (list?.length ?? 1) - 1)];
  return (
    <Dialog title="Open on phone" label="Open on phone" phone={phone} onClose={onClose}>
      {fail && <p className="share-error" role="alert">The app is not reachable.</p>}
      {!list && !fail && <p className="muted">Loading</p>}
      {list && list.length === 0 && <p className="muted">No network address found. Connect this computer to Wi-Fi or Tailscale.</p>}
      {chosen && (
        <div className="phone-card">
          <Qr text={chosen.url} testId="open-on-phone-qr" />
          <div className="share-side">
            <div className="radios" role="radiogroup" aria-label="Address">
              {list!.map((a, i) => (
                <label key={a.url} className="radio">
                  <input type="radio" name="net" checked={i === pick} onChange={() => setPick(i)} />
                  <span>{a.label}</span>
                </label>
              ))}
            </div>
            <code className="phone-url" data-testid="open-on-phone-url">
              {chosen.url}
            </code>
            <span className="muted">Link has a token. Keep private.</span>
          </div>
        </div>
      )}
    </Dialog>
  );
}
