import { useEffect, useState } from "react";
import { WebsocketProvider } from "y-websocket";
import type { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { getUserId } from "./identity";

export type SyncStatus = "connecting" | "synced" | "offline";

export interface Session {
  docId: string;
  token: string;
  /** `view=1`: the public share link, read-only (D56) */
  view?: boolean;
}

/** `?doc=<docId>&token=<token>[&view=1]` from the page URL. */
export function readSession(search: string = location.search): Session | undefined {
  const p = new URLSearchParams(search);
  const docId = p.get("doc");
  const token = p.get("token");
  if (!docId || !token) return undefined;
  return p.get("view") === "1" ? { docId, token, view: true } : { docId, token };
}

/** One Y.Doc synced over `/sync`, plus the connection status for the chip. */
export function useSync(session: Session | undefined): {
  ydoc: Y.Doc | undefined;
  awareness: Awareness | undefined;
  status: SyncStatus;
} {
  const [ydoc, setYdoc] = useState<Y.Doc>();
  const [awareness, setAwareness] = useState<Awareness>();
  const [status, setStatus] = useState<SyncStatus>("connecting");

  useEffect(() => {
    if (!session) return;
    const doc = new Y.Doc();
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const provider = new WebsocketProvider(`${proto}//${location.host}/sync`, session.docId, doc, {
      // the server books this socket's edits to this user (M5 history)
      // a viewer has no identity: it reads only
      params: session.view ? { token: session.token } : { token: session.token, user: getUserId() },
    });
    // a viewer is invisible and sends no presence at all (D100)
    if (session.view) provider.awareness.setLocalState(null);
    let connected = false;
    const update = () => {
      if (!connected) return;
      setStatus(provider.synced ? "synced" : "connecting");
    };
    provider.on("status", ({ status: s }: { status: string }) => {
      connected = s === "connected";
      if (s === "disconnected") setStatus("offline");
      else if (s === "connecting") setStatus("connecting");
      else update();
    });
    provider.on("sync", update);
    setYdoc(doc);
    setAwareness(provider.awareness);

    return () => {
      provider.destroy();
      doc.destroy();
      setYdoc(undefined);
      setAwareness(undefined);
    };
  }, [session?.docId, session?.token]);

  return { ydoc, awareness, status };
}
