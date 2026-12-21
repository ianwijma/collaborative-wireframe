import { useEffect, useState } from "react";
import { WebsocketProvider } from "y-websocket";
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
export function useSync(session: Session | undefined): { ydoc: Y.Doc | undefined; status: SyncStatus } {
  const [ydoc, setYdoc] = useState<Y.Doc>();
  const [status, setStatus] = useState<SyncStatus>("connecting");

  useEffect(() => {
    if (!session) return;
    const doc = new Y.Doc();
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const provider = new WebsocketProvider(`${proto}//${location.host}/sync`, session.docId, doc, {
      params: { token: session.token },
    });
    provider.awareness.setLocalStateField("user", { id: getUserId() });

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

    return () => {
      provider.destroy();
      doc.destroy();
      setYdoc(undefined);
    };
  }, [session?.docId, session?.token]);

  return { ydoc, status };
}
