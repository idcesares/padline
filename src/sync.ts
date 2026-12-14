// Native browser Yjs WebSocket + BroadcastChannel sync provider for PadRoom.
// Speaks standard y-protocols sync/awareness frames, `__YPS:` custom room
// messages, and `"ping"`/`"pong"` keepalives against Cloudflare's WebSocket
// Hibernation auto-response (zero DO wake-ups while idle).

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import type * as Y from "yjs";
import { CLOSE, MAX_MESSAGE_BYTES } from "../shared/limits";
import { splitSync } from "../shared/sync-transfer";
import {
  decodeCustomMessage,
  disableAwarenessTimer,
  isTerminalCloseCode,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  MESSAGE_AWARENESS,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
  RESTART_SYNC,
} from "../shared/protocol";

const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const BACKOFF_BASE_MS = 150;
const BACKOFF_MAX_MS = 5_000;

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

export type SyncCallbacks = {
  onStatus?: (status: ConnectionStatus) => void;
  onSync?: (synced: boolean) => void;
  onCustomMessage?: (message: string) => void;
  onClose?: (event: CloseEvent) => void;
};

export type SyncOptions = {
  url?: string;
  WebSocketImpl?: typeof WebSocket;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  disableBroadcastChannel?: boolean;
};

export class PadSyncProvider {
  readonly url: string;
  private readonly doc: Y.Doc;
  private readonly awareness: awarenessProtocol.Awareness;
  private readonly callbacks: SyncCallbacks;
  private readonly WS: typeof WebSocket;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;

  private ws: WebSocket | null = null;
  private bc: BroadcastChannel | null = null;
  private shouldConnect = true;
  private destroyed = false;
  private synced = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    slug: string,
    doc: Y.Doc,
    awareness: awarenessProtocol.Awareness,
    callbacks: SyncCallbacks = {},
    options: SyncOptions = {},
  ) {
    this.doc = doc;
    this.awareness = awareness;
    this.callbacks = callbacks;
    this.WS = options.WebSocketImpl ?? WebSocket;
    this.pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
    this.pongTimeoutMs = options.pongTimeoutMs ?? PONG_TIMEOUT_MS;

    const proto = location.protocol === "https:" ? "wss" : "ws";
    this.url = options.url ?? `${proto}://${location.host}/parties/pad-room/${encodeURIComponent(slug)}`;

    disableAwarenessTimer(awareness);

    this.doc.on("update", this.onDocUpdate);
    this.awareness.on("update", this.onAwarenessUpdate);
    window.addEventListener("pagehide", this.onPageHide);
    window.addEventListener("online", this.onResume);
    document.addEventListener("visibilitychange", this.onVisibility);

    if (!options.disableBroadcastChannel && typeof BroadcastChannel !== "undefined") {
      this.openBroadcastChannel(`padline:${slug}`);
    }

    this.openSocket();
  }

  private openBroadcastChannel(name: string): void {
    try {
      const bc = new BroadcastChannel(name);
      this.bc = bc;
      bc.onmessage = (event: MessageEvent) => {
        if (!(event.data instanceof Uint8Array)) return;
        const reply = this.handleBinaryMessage(event.data, false);
        if (reply) bc.postMessage(reply);
      };
      // Sync with any sibling tab already open on this pad.
      const step1 = encoding.createEncoder();
      encoding.writeVarUint(step1, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(step1, this.doc);
      bc.postMessage(encoding.toUint8Array(step1));

      const step2 = encoding.createEncoder();
      encoding.writeVarUint(step2, MESSAGE_SYNC);
      syncProtocol.writeSyncStep2(step2, this.doc);
      bc.postMessage(encoding.toUint8Array(step2));

      const q = encoding.createEncoder();
      encoding.writeVarUint(q, MESSAGE_QUERY_AWARENESS);
      bc.postMessage(encoding.toUint8Array(q));

      if (this.awareness.getLocalState() !== null) {
        bc.postMessage(this.encodeAwareness([this.doc.clientID]));
      }
    } catch {
      this.bc = null;
    }
  }

  private openSocket(): void {
    if (!this.shouldConnect || this.ws !== null) return;
    this.clearReconnectTimer();

    const ws = new this.WS(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.setSynced(false);
    this.callbacks.onStatus?.("connecting");

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.attempts = 0;
      this.callbacks.onStatus?.("connected");

      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(enc, this.doc);
      this.sendWs(ws, encoding.toUint8Array(enc));

      if (this.awareness.getLocalState() !== null) {
        this.sendWs(ws, this.encodeAwareness([this.doc.clientID]));
      }
      this.startHeartbeat();
    });

    ws.addEventListener("message", (event: MessageEvent) => {
      if (this.ws !== ws) return;
      this.clearPongTimer();

      if (typeof event.data === "string") {
        if (event.data === KEEPALIVE_PONG) return;
        const custom = decodeCustomMessage(event.data);
        if (custom !== null) this.callbacks.onCustomMessage?.(custom);
        return;
      }

      const bytes =
        event.data instanceof ArrayBuffer
          ? new Uint8Array(event.data)
          : ArrayBuffer.isView(event.data)
            ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
            : null;
      if (!bytes) return;

      const reply = this.handleBinaryMessage(bytes, true);
      if (reply) this.sendWs(ws, reply);
    });

    ws.addEventListener("close", (event: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      this.setSynced(false);
      this.clearRemoteAwareness();

      if (isTerminalCloseCode(event.code)) {
        this.shouldConnect = false;
        this.clearReconnectTimer();
      }

      this.callbacks.onClose?.(event);
      if (!this.destroyed) {
        this.callbacks.onStatus?.("disconnected");
      }

      if (this.shouldConnect) {
        const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** this.attempts++);
        const jitter = Math.floor(Math.random() * 150);
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.openSocket();
        }, exp + jitter);
      }
    });
  }

  private handleBinaryMessage(bytes: Uint8Array, fromServer: boolean): Uint8Array | null {
    try {
      const dec = decoding.createDecoder(bytes);
      const enc = encoding.createEncoder();
      const type = decoding.readVarUint(dec);

      if (type === MESSAGE_SYNC) {
        encoding.writeVarUint(enc, MESSAGE_SYNC);
        const syncType = syncProtocol.readSyncMessage(dec, enc, this.doc, this);
        if (fromServer && syncType === syncProtocol.messageYjsSyncStep2) {
          this.setSynced(true);
        }
        return encoding.length(enc) > 1 ? encoding.toUint8Array(enc) : null;
      }

      if (type === MESSAGE_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), this);
        return null;
      }

      if (type === MESSAGE_QUERY_AWARENESS) {
        const ids = Array.from(this.awareness.getStates().keys());
        return ids.length > 0 ? this.encodeAwareness(ids) : null;
      }
    } catch {
      /* ignore malformed frames */
    }
    return null;
  }

  private encodeAwareness(clients: number[], states?: Map<number, Record<string, unknown>>): Uint8Array {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      enc,
      awarenessProtocol.encodeAwarenessUpdate(this.awareness, clients, states),
    );
    return encoding.toUint8Array(enc);
  }

  private sendWs(ws: WebSocket | null, payload: string | Uint8Array): void {
    if (!ws || ws.readyState !== this.WS.OPEN) return;
    const frames = typeof payload !== "string" && payload.length > MAX_MESSAGE_BYTES
      ? splitSync(payload) : [payload];
    if (!frames) {
      this.disconnect();
      this.callbacks.onClose?.(new CloseEvent("close", { code: CLOSE.tooLarge }));
      return;
    }
    try {
      for (const frame of frames) {
        ws.send(typeof frame === "string" ? frame : (frame as Uint8Array<ArrayBuffer>));
      }
    } catch {
      // A partial send leaves the room waiting. Force a new handshake even
      // when the browser still reports the failed socket as open.
      if (this.shouldConnect && ws.readyState === this.WS.OPEN) ws.close(RESTART_SYNC, "restart-sync");
    }
  }

  private broadcast(payload: Uint8Array): void {
    this.sendWs(this.ws, payload);
    try {
      this.bc?.postMessage(payload);
    } catch {
      /* channel closed */
    }
  }

  private setSynced(next: boolean): void {
    if (this.synced === next) return;
    this.synced = next;
    this.callbacks.onSync?.(next);
  }

  private clearRemoteAwareness(): void {
    const remote = Array.from(this.awareness.getStates().keys()).filter(
      (id) => id !== this.doc.clientID,
    );
    if (remote.length > 0) {
      awarenessProtocol.removeAwarenessStates(this.awareness, remote, this);
      for (const id of remote) this.awareness.meta.delete(id);
    }
  }

  private sendPing(): void {
    if (!this.ws || this.ws.readyState !== this.WS.OPEN) return;
    if (this.pongTimer !== null) return;
    this.sendWs(this.ws, KEEPALIVE_PING);
    const target = this.ws;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.ws === target) {
        try {
          target.close(4000, "ping-timeout");
        } catch {
          /* already closing */
        }
      }
    }, this.pongTimeoutMs);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (document.visibilityState !== "hidden") this.sendPing();
    }, this.pingIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearPongTimer();
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeUpdate(enc, update);
    this.broadcast(encoding.toUint8Array(enc));
  };

  private readonly onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === this) return;
    const changed = added.concat(updated, removed);
    if (changed.length > 0) this.broadcast(this.encodeAwareness(changed));
  };

  private readonly onPageHide = (): void => {
    awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], "pagehide");
  };

  private readonly onResume = (): void => {
    if (!this.shouldConnect) return;
    if (this.ws === null) {
      this.attempts = 0;
      this.openSocket();
    } else if (this.ws.readyState === this.WS.OPEN) {
      this.sendPing();
    }
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState === "visible") this.onResume();
  };

  disconnect(): void {
    const hadTransport = this.ws !== null || this.bc !== null;
    this.shouldConnect = false;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    if (hadTransport) {
      this.broadcast(this.encodeAwareness([this.doc.clientID], new Map()));
    }
    if (this.bc) {
      this.bc.close();
      this.bc = null;
    }
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(1000, "client-disconnect");
      } catch {
        /* ignore */
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.disconnect();
    this.doc.off("update", this.onDocUpdate);
    this.awareness.off("update", this.onAwarenessUpdate);
    window.removeEventListener("pagehide", this.onPageHide);
    window.removeEventListener("online", this.onResume);
    document.removeEventListener("visibilitychange", this.onVisibility);
  }
}
