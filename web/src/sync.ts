import { useEffect, useState } from "react";
import { WebsocketProvider } from "y-websocket";
import type { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { getUserId } from "./identity";

export type SyncStatus = "connecting" | "synced" | "offline";

export interface Session {
  docId: string;
  token: string;
}

/** `?doc=<docId>&token=<token>` from the page URL. */
export function readSession(search: string = location.search): Session | undefined {
  const p = new URLSearchParams(search);
  const docId = p.get("doc");
  const token = p.get("token");
  return docId && token ? { docId, token } : undefined;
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
      params: { token: session.token, user: getUserId() },
    });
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
