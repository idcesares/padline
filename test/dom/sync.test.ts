import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { CLOSE, MSG_PAD_FULL, MSG_PAD_SAVED, TEXT_KEY } from "../../shared/limits";
import {
  encodeCustomMessage,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  MESSAGE_AWARENESS,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
} from "../../shared/protocol";
import { PadSyncProvider } from "../../src/sync";

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType: BinaryType = "blob";
  readyState = FakeWebSocket.CONNECTING;
  sent: (string | Uint8Array)[] = [];

  constructor(url: string) {
    super();
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") {
      this.sent.push(data);
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data));
    } else {
      this.sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  receive(data: string | Uint8Array): void {
    const payload = typeof data === "string" ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.dispatchEvent(new MessageEvent("message", { data: payload }));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("PadSyncProvider", () => {
  it("completes Yjs sync handshake, handles custom room messages, and answers awareness queries", () => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    awareness.setLocalStateField("user", { name: "Amber Fox", color: "#B45309" });

    const statuses: string[] = [];
    const custom: string[] = [];
    let isSynced = false;

    const provider = new PadSyncProvider(
      "demo-pad",
      doc,
      awareness,
      {
        onStatus: (s) => statuses.push(s),
        onSync: (s) => {
          isSynced = s;
        },
        onCustomMessage: (m) => custom.push(m),
      },
      {
        url: "wss://padline.page/parties/pad-room/demo-pad",
        WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
        disableBroadcastChannel: true,
      },
    );

    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe("wss://padline.page/parties/pad-room/demo-pad");
    expect(statuses).toEqual(["connecting"]);

    ws.open();
    expect(statuses).toEqual(["connecting", "connected"]);
    // Sends SyncStep1 and initial awareness state on open.
    expect(ws.sent.length).toBe(2);

    // Server sends SyncStep2 containing "hello" -> client merges and becomes synced.
    const serverDoc = new Y.Doc();
    serverDoc.getText(TEXT_KEY).insert(0, "hello");
    const step2 = encoding.createEncoder();
    encoding.writeVarUint(step2, MESSAGE_SYNC);
    syncProtocol.writeSyncStep2(step2, serverDoc);
    ws.receive(encoding.toUint8Array(step2));
    expect(doc.getText(TEXT_KEY).toString()).toBe("hello");
    expect(isSynced).toBe(true);

    // Custom messages and pong keepalives.
    ws.receive(encodeCustomMessage(MSG_PAD_FULL));
    ws.receive(encodeCustomMessage(MSG_PAD_SAVED));
    ws.receive(KEEPALIVE_PONG);
    expect(custom).toEqual([MSG_PAD_FULL, MSG_PAD_SAVED]);

    // Server sends QueryAwareness after hibernation -> client replies with awareness frame.
    const sentBefore = ws.sent.length;
    const query = encoding.createEncoder();
    encoding.writeVarUint(query, MESSAGE_QUERY_AWARENESS);
    ws.receive(encoding.toUint8Array(query));
    expect(ws.sent.length).toBe(sentBefore + 1);
    const reply = ws.sent[ws.sent.length - 1] as Uint8Array;
    const dec = decoding.createDecoder(reply);
    expect(decoding.readVarUint(dec)).toBe(MESSAGE_AWARENESS);

    provider.destroy();
  });

  it("sends ping keepalives, closes stalled sockets on pong timeout, and stops reconnecting after disconnect", () => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    const remoteDoc = new Y.Doc();
    const remoteAw = new Awareness(remoteDoc);
    remoteAw.setLocalStateField("user", { name: "Teal Heron", color: "#0B7A70" });

    let closeCode = 0;
    const provider = new PadSyncProvider(
      "ping-pad",
      doc,
      awareness,
      {
        onClose: (e) => {
          closeCode = e.code;
        },
      },
      {
        url: "wss://padline.page/parties/pad-room/ping-pad",
        WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
        pingIntervalMs: 1000,
        pongTimeoutMs: 500,
        disableBroadcastChannel: true,
      },
    );

    const ws1 = FakeWebSocket.instances[0];
    ws1.open();

    // Receive remote presence so we can verify it clears on disconnect.
    const awFrame = encoding.createEncoder();
    encoding.writeVarUint(awFrame, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(awFrame, encodeAwarenessUpdate(remoteAw, [remoteDoc.clientID]));
    ws1.receive(encoding.toUint8Array(awFrame));
    expect(awareness.getStates().has(remoteDoc.clientID)).toBe(true);

    // Advance to ping interval -> sends keepalive ping.
    vi.advanceTimersByTime(1000);
    expect(ws1.sent).toContain(KEEPALIVE_PING);

    // No "pong" arrives -> pong watchdog closes socket (4000), clears remote awareness, and schedules reconnect.
    vi.advanceTimersByTime(500);
    expect(closeCode).toBe(4000);
    expect(awareness.getStates().has(remoteDoc.clientID)).toBe(false);

    // Backoff reconnect spawns a second WebSocket.
    vi.advanceTimersByTime(400);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Calling disconnect() stops any further reconnect attempts.
    provider.disconnect();
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    remoteAw.destroy();
    provider.destroy();
  });

  it("never reconnects on terminal room close codes even when onClose is async", () => {
    for (const code of Object.values(CLOSE)) {
      FakeWebSocket.instances = [];
      const doc = new Y.Doc();
      const awareness = new Awareness(doc);

      const provider = new PadSyncProvider(
        "removed-pad",
        doc,
        awareness,
        {
          onClose: () => {
            // Mirrors editor.ts showRemoved(): async cleanup before leave().
            void Promise.resolve().then(() => provider.destroy());
          },
        },
        {
          url: "wss://padline.page/parties/pad-room/removed-pad",
          WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
          disableBroadcastChannel: true,
        },
      );

      const ws = FakeWebSocket.instances[0];
      ws.open();
      ws.close(code, "terminal");
      vi.advanceTimersByTime(10_000);

      expect(FakeWebSocket.instances, `close code ${code} must not reconnect`).toHaveLength(1);
      provider.destroy();
    }
  });

  it("does not emit disconnected status after onClose destroys the provider", () => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    const statuses: string[] = [];

    const provider = new PadSyncProvider(
      "busy-pad",
      doc,
      awareness,
      {
        onStatus: (s) => statuses.push(s),
        onClose: () => provider.destroy(),
      },
      {
        url: "wss://padline.page/parties/pad-room/busy-pad",
        WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
        disableBroadcastChannel: true,
      },
    );

    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.close(CLOSE.busy, "pad-busy");

    expect(statuses).toEqual(["connecting", "connected"]);
  });
});
