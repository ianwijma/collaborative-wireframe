import { useLayoutEffect, useRef, useState } from "react";
import { fitSize, type Size } from "./fit";
import { useRendered } from "./render";
import { readSession, useSync, type SyncStatus } from "./sync";

const CHIP_LABEL: Record<SyncStatus, string> = {
  connecting: "Connecting",
  synced: "Synced",
  offline: "Offline",
};

const PAD = 8;

function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

export function App() {
  const [session] = useState(() => readSession());
  const { ydoc, status } = useSync(session);
  const view = useRendered(ydoc);
  const [areaRef, area] = useSize<HTMLElement>();

  let body;
  if (!session) {
    body = <p className="note">Open this page from the link the server gave you (doc and token missing).</p>;
  } else if (view.kind === "error") {
    body = <p className="note error">{view.message}</p>;
  } else if (view.kind === "empty") {
    body = <p className="note">{status === "offline" ? "Waiting for the server" : "Loading"}</p>;
  } else {
    const fit = fitSize(area, { w: view.width, h: view.height }, PAD);
    body = (
      <div
        className="board"
        style={{ width: fit.w, height: fit.h }}
        // SVG comes from IW's render_svg of our own generated .wf.
        dangerouslySetInnerHTML={{ __html: view.svg }}
      />
    );
  }

  return (
    <div className="app">
      <header className="bar">
        <button type="button" className="menu" aria-label="Menu">
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
            <path d="M3 6h18M3 12h18M3 18h18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </button>
        <h1 className="name">{view.kind === "ok" ? view.screenName : ""}</h1>
        <span className={`chip ${status}`} role="status">
          {CHIP_LABEL[status]}
        </span>
      </header>
      <main className="canvas" ref={areaRef}>
        {body}
      </main>
    </div>
  );
}
