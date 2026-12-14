import { DurableObject } from "cloudflare:workers";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import {
  CLOSE,
  MAX_CONNECTIONS,
  MAX_DOC_BYTES,
  MAX_MESSAGE_BYTES,
  MSG_PAD_FULL,
  MSG_PAD_OK,
  MSG_PAD_SAVED,
  TEXT_KEY,
} from "../shared/limits";
import { EXCERPT_CHARS } from "../shared/moderation";
import {
  disableAwarenessTimer,
  encodeCustomMessage,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  MESSAGE_AWARENESS,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SYNC,
  MESSAGE_SYNC_PART,
  padSavedStateMessage,
  RESTART_SYNC,
} from "../shared/protocol";
import { isValidSlug } from "../shared/slug";
import { SyncTransfers } from "../shared/sync-transfer";

export type Env = Omit<Cloudflare.Env, "ACCESS_TEAM_DOMAIN" | "ACCESS_AUD" | "ADMIN_DEV_BYPASS"> & {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  /** Local development only; see worker/access.ts. */
  ADMIN_DEV_BYPASS?: string;
};

const DOC_KEY = "doc";
const OVER_CAP_KEY = "docOverCap";
const BLOCKED_KEY = "blocked";
const LAST_INDEX_AT_KEY = "lastIndexAt";

/** Debounce persistence during edit bursts; flushed immediately on socket close. */
const SAVE_DEBOUNCE_MS = 1000;
const SAVE_MAX_WAIT_MS = 5000;

/** The pad index is written at most this often per room (ADR-0002). */
const INDEX_INTERVAL_MS = 60_000;

/** Max awareness client IDs tracked per WebSocket attachment to keep attachments tiny. */
const MAX_AWARENESS_IDS_PER_SOCKET = 16;

const LOAD_ORIGIN = Symbol("pad-load");
const ADMIN_CLEAR_ORIGIN = Symbol("admin-clear");

const UPSERT_PAD = `
  INSERT INTO pads (slug, size, created, last_edit, edits, status)
  VALUES (?1, ?2, ?3, ?3, 1, 'live')
  ON CONFLICT (slug) DO UPDATE SET
    size = excluded.size,
    last_edit = excluded.last_edit,
    edits = edits + 1,
    status = CASE WHEN ?4 = 1 AND status = 'emptied' THEN status ELSE 'live' END
  WHERE status <> 'blocked'`;

/**
 * Past this the room stops accepting edits altogether. Between MAX_DOC_BYTES
 * and here a visitor can still delete text to get back under the limit; the
 * ceiling keeps one client from growing a warm document without bound.
 */
const HARD_CAP_BYTES = MAX_DOC_BYTES * 2;

/** The public statement of reasons for a block: category and date, nothing else. */
type BlockRecord = { at: number; category: string };

/** Persisted on each hibernating WebSocket so ghost presence clears after wake. */
type SocketAttachment = { awareness: Record<string, number> };

export type PadExcerpt = { excerpt: string; length: number; size: number };

const isReservedCloseCode = (code: number) =>
  code === 1005 || code === 1006 || code === 1015;

function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  if (isReservedCloseCode(code)) return;
  try {
    ws.close(code, reason);
  } catch {
    /* socket already closed or transport gone */
  }
}

function rejectUpgrade(code: number, reason: string): Response {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

function readAttachment(ws: WebSocket): SocketAttachment {
  try {
    const raw = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
    if (raw && typeof raw.awareness === "object" && raw.awareness !== null) {
      return { awareness: { ...raw.awareness } };
    }
  } catch {
    /* fall through */
  }
  return { awareness: {} };
}

function writeAttachment(ws: WebSocket, attachment: SocketAttachment): void {
  try {
    ws.serializeAttachment(attachment);
  } catch {
    /* socket closing */
  }
}

/**
 * One pad, one room (ADR-0001, ADR-0003). Built directly on Cloudflare's
 * SQLite-backed Durable Object + WebSocket Hibernation API:
 *
 * - Synchronous SQLite KV (`ctx.storage.kv` / `transactionSync`) eliminates
 *   async interleaving races between saves and operator actions, and preserves
 *   exact key compatibility (`doc`, `docOverCap`, `blocked`) with existing pads.
 * - Empty rooms perform zero storage writes until the first non-empty save.
 * - WebSockets hibernate when idle, with auto-response keepalives and
 *   attachment-tracked awareness cleanup across wake cycles.
 * - Room is the sole enforcement authority for blocks (ADR-0002).
 */
export class PadRoom extends DurableObject<Env> {
  document!: Y.Doc;
  private awareness!: awarenessProtocol.Awareness;

  private overCap = false;
  private hardFrozen = false;
  private blocked = false;
  private lastIndexAt = 0;
  private approxBytes = 0;
  private dirty = false;
  private dirtySince = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private savedState: string | null = null;
  private readonly transfers = new SyncTransfers();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(KEEPALIVE_PING, KEEPALIVE_PONG),
    );

    // Synchronous hydration from SQLite KV — never writes on an empty room.
    const blocked = this.ctx.storage.kv.get<BlockRecord>(BLOCKED_KEY);
    this.blocked = blocked !== undefined;
    this.overCap = !this.blocked && this.ctx.storage.kv.get<boolean>(OVER_CAP_KEY) === true;
    this.lastIndexAt = this.ctx.storage.kv.get<number>(LAST_INDEX_AT_KEY) ?? 0;

    this.initDoc();
    if (!this.blocked) {
      const stored = this.ctx.storage.kv.get<Uint8Array>(DOC_KEY);
      if (stored) {
        Y.applyUpdate(this.document, stored, LOAD_ORIGIN);
        this.savedState = padSavedStateMessage(this.document);
        this.approxBytes = stored.byteLength;
        this.hardFrozen = stored.byteLength > HARD_CAP_BYTES;
      }
      // On cold wake with surviving hibernated sockets, initiate a sync step so
      // any edit sent right before an unexpected eviction reconciles immediately.
      const existing = this.ctx.getWebSockets();
      if (existing.length > 0) {
        const syncMsg = this.encodeSyncStep1();
        for (const ws of existing) this.send(ws, syncMsg);
      }
    }
  }

  private get slug(): string {
    return this.ctx.id.name ?? "";
  }

  private initDoc(): void {
    this.document = new Y.Doc({ gc: true });
    this.awareness = new awarenessProtocol.Awareness(this.document);
    this.awareness.setLocalState(null);
    disableAwarenessTimer(this.awareness);

    this.document.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === LOAD_ORIGIN) return;

      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      syncProtocol.writeUpdate(enc, update);
      const message = encoding.toUint8Array(enc);
      for (const ws of this.ctx.getWebSockets()) {
        if (ws !== origin) this.send(ws, message);
      }

      if (origin === ADMIN_CLEAR_ORIGIN) return;

      // Track document growth synchronously so HARD_CAP_BYTES cannot be bypassed
      // during a debounce window. Recovery back under MAX_DOC_BYTES is handled
      // in onSave() once the smaller document is actually persisted.
      this.approxBytes += update.byteLength;
      if (this.approxBytes > MAX_DOC_BYTES) {
        const exact = Y.encodeStateAsUpdate(this.document).byteLength;
        this.approxBytes = exact;
        this.hardFrozen = exact > HARD_CAP_BYTES;
        if (exact > MAX_DOC_BYTES && !this.overCap) {
          this.overCap = true;
          this.ctx.storage.kv.put(OVER_CAP_KEY, true);
          this.broadcastCustomMessage(MSG_PAD_FULL);
        }
      }

      this.scheduleSave();
    });
  }

  private resetDoc(): void {
    this.awareness.destroy();
    this.document.destroy();
    this.approxBytes = 0;
    this.initDoc();
  }

  private clearSaveTimer(): void {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  private scheduleSave(): void {
    const now = Date.now();
    if (!this.dirty) {
      this.dirty = true;
      this.dirtySince = now;
    }
    this.clearSaveTimer();
    const elapsed = now - this.dirtySince;
    const delay = Math.max(0, Math.min(SAVE_DEBOUNCE_MS, SAVE_MAX_WAIT_MS - elapsed));
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.ctx.waitUntil(
        this.onSave().catch((err) => {
          console.error("pad save failed", err);
        }),
      );
    }, delay);
  }

  private encodeSyncStep1(): Uint8Array {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(enc, this.document);
    return encoding.toUint8Array(enc);
  }

  private send(ws: WebSocket, payload: string | Uint8Array): void {
    // 2 = CLOSING, 3 = CLOSED. Avoid checking === 1 because workerd WebSockets
    // can report readyState as 1 or 0 during upgrade / hibernation handoff.
    if (ws.readyState === 2 || ws.readyState === 3) return;
    try {
      ws.send(payload);
    } catch {
      /* transport closing */
    }
  }

  private sendCustomMessage(ws: WebSocket, message: string): void {
    this.send(ws, encodeCustomMessage(message));
  }

  private broadcastCustomMessage(message: string): void {
    const formatted = encodeCustomMessage(message);
    for (const ws of this.ctx.getWebSockets()) {
      this.send(ws, formatted);
    }
  }

  private confirmSave(): void {
    this.savedState = padSavedStateMessage(this.document);
    this.broadcastCustomMessage(MSG_PAD_SAVED);
    this.broadcastCustomMessage(this.savedState);
  }

  /**
   * Persists the current Yjs state synchronously to SQLite KV and updates the
   * throttled D1 pad index. Safe to call directly (flushes any pending timer).
   */
  async onSave(): Promise<void> {
    this.clearSaveTimer();
    this.dirty = false;
    if (this.blocked) return;

    const update = Y.encodeStateAsUpdate(this.document);
    // An empty document stays unpersisted, so typos and crawlers mint nothing
    // (ADR-0003).
    if (update.byteLength <= 2) return;

    this.approxBytes = update.byteLength;
    const wasOverCap = this.overCap;
    this.overCap = update.byteLength > MAX_DOC_BYTES;
    this.hardFrozen = update.byteLength > HARD_CAP_BYTES;

    if (this.overCap) {
      // The last accepted state is what survives. Edits made while full live
      // in the warm room and in each visitor's device cache until they delete
      // enough text to fit.
      this.ctx.storage.kv.put(OVER_CAP_KEY, true);
      if (!wasOverCap) this.broadcastCustomMessage(MSG_PAD_FULL);
      await this.recordIndex(update.byteLength);
      return;
    }

    this.ctx.storage.transactionSync(() => {
      if (wasOverCap) this.ctx.storage.kv.delete(OVER_CAP_KEY);
      this.ctx.storage.kv.put(DOC_KEY, update);
    });
    if (wasOverCap) this.broadcastCustomMessage(MSG_PAD_OK);
    this.confirmSave();
    await this.recordIndex(update.byteLength);
  }

  /**
   * The pad index (ADR-0002): the first non-empty save inserts the row, later
   * saves update it at most once a minute. A write skipped for the throttle is
   * flushed by an alarm, so the last minute of an active pad is not lost when
   * the room hibernates. A D1 failure never fails a save.
   */
  private async recordIndex(size: number): Promise<void> {
    if (this.blocked) return;
    const now = Date.now();
    if (now - this.lastIndexAt >= INDEX_INTERVAL_MS) {
      await this.writeIndex(size, now);
      return;
    }
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(this.lastIndexAt + INDEX_INTERVAL_MS);
    }
  }

  private async writeIndex(size: number, now: number): Promise<void> {
    if (this.blocked || !this.slug) return;
    this.lastIndexAt = now;
    this.ctx.storage.kv.put(LAST_INDEX_AT_KEY, now);
    try {
      // An emptied pad stays "emptied" until someone writes into it again.
      const empty = this.document.getText(TEXT_KEY).length === 0 ? 1 : 0;
      await this.env.DB.prepare(UPSERT_PAD).bind(this.slug, size, now, empty).run();
    } catch (error) {
      console.error("pad index write failed", error);
    }
  }

  override async alarm(): Promise<void> {
    if (this.blocked) return;
    if (this.dirty) {
      await this.onSave();
      return;
    }
    const update = Y.encodeStateAsUpdate(this.document);
    if (update.byteLength <= 2) return;
    await this.writeIndex(update.byteLength, Date.now());
  }

  /**
   * Operator actions. Reached only by native DO RPC from the Worker's admin
   * API, which verifies Cloudflare Access first; the public route has no path
   * to them.
   */
  async adminExcerpt(): Promise<PadExcerpt> {
    if (this.blocked) return { excerpt: "", length: 0, size: 0 };
    const text = this.document.getText(TEXT_KEY);
    return {
      excerpt: text.toString().slice(0, EXCERPT_CHARS),
      length: text.length,
      size: Y.encodeStateAsUpdate(this.document).byteLength,
    };
  }

  /**
   * Deletes the pad's text as a Yjs edit, so the deletion reaches every
   * connected client and wins over any copy a device cache replays. The pad
   * stays open for new text and is not marked removed.
   */
  async adminClear(): Promise<{ size: number; blocked: boolean }> {
    if (this.blocked) return { size: 0, blocked: true };
    this.clearSaveTimer();
    this.dirty = false;
    const text = this.document.getText(TEXT_KEY);
    this.document.transact(() => text.delete(0, text.length), ADMIN_CLEAR_ORIGIN);
    this.overCap = false;
    this.hardFrozen = false;
    const update = Y.encodeStateAsUpdate(this.document);
    this.approxBytes = update.byteLength;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.kv.delete(OVER_CAP_KEY);
      this.ctx.storage.kv.put(DOC_KEY, update);
    });
    this.broadcastCustomMessage(MSG_PAD_OK);
    this.confirmSave();
    return { size: update.byteLength, blocked: false };
  }

  /**
   * The block: the stored text is gone, the slug answers 4404 from now on, and
   * every open connection is closed with it. Nothing else decides this.
   */
  async adminBlock(category: string): Promise<BlockRecord> {
    // A second block must not overwrite the first record's category and date.
    if (this.blocked) {
      const kept = this.ctx.storage.kv.get<BlockRecord>(BLOCKED_KEY);
      if (!kept) throw new Error("Missing room block record");
      return kept;
    }
    this.clearSaveTimer();
    this.dirty = false;
    this.blocked = true;
    this.overCap = false;
    this.hardFrozen = false;
    const block = { at: Date.now(), category };
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.kv.put<BlockRecord>(BLOCKED_KEY, block);
      this.ctx.storage.kv.delete(DOC_KEY);
      this.ctx.storage.kv.delete(OVER_CAP_KEY);
      this.ctx.storage.kv.delete(LAST_INDEX_AT_KEY);
    });
    this.resetDoc();
    await this.ctx.storage.deleteAlarm();
    for (const ws of this.ctx.getWebSockets()) {
      closeQuietly(ws, CLOSE.removed, "pad-removed");
    }
    return block;
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (!isValidSlug(this.slug)) {
        return rejectUpgrade(CLOSE.invalidSlug, "invalid-slug");
      }
      if (this.blocked) {
        return rejectUpgrade(CLOSE.removed, "pad-removed");
      }
      const existing = this.ctx.getWebSockets();
      if (existing.length >= MAX_CONNECTIONS) {
        return rejectUpgrade(CLOSE.busy, "pad-busy");
      }

      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      writeAttachment(server, { awareness: {} });

      this.send(server, this.encodeSyncStep1());

      const states = this.awareness.getStates();
      if (states.size > 0) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(
          enc,
          awarenessProtocol.encodeAwarenessUpdate(this.awareness, Array.from(states.keys())),
        );
        this.send(server, encoding.toUint8Array(enc));
      }
      // If existing sockets survived hibernation without their presence in RAM,
      // ask them to announce themselves to the newly joined peer.
      if (existing.length > 0) {
        const query = encoding.createEncoder();
        encoding.writeVarUint(query, MESSAGE_QUERY_AWARENESS);
        const queryMsg = encoding.toUint8Array(query);
        for (const peer of existing) {
          const att = readAttachment(peer);
          const missing = Object.keys(att.awareness).some((id) => !states.has(Number(id)));
          if (missing || Object.keys(att.awareness).length === 0) {
            this.send(peer, queryMsg);
          }
        }
      }

      if (this.overCap) this.sendCustomMessage(server, MSG_PAD_FULL);
      return new Response(null, { status: 101, webSocket: client });
    }

    // `?op=status`: what a visitor may learn about a pad that was removed. The
    // category and date only; the operator's reason never leaves the room
    // (ADR-0002). Reveals nothing about pads that exist and are not blocked.
    const op = new URL(request.url).searchParams.get("op");
    if (op !== "status" || request.method !== "GET") {
      return Response.json({ error: "unknown-op" }, { status: 404 });
    }
    const blocked = this.ctx.storage.kv.get<BlockRecord>(BLOCKED_KEY);
    return Response.json({
      removed: blocked ? { at: blocked.at, category: blocked.category } : null,
    });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.blocked) {
      closeQuietly(ws, CLOSE.removed, "pad-removed");
      return;
    }
    const size =
      typeof message === "string"
        ? new TextEncoder().encode(message).byteLength
        : message.byteLength;
    if (size > MAX_MESSAGE_BYTES) {
      closeQuietly(ws, CLOSE.tooLarge, "message-too-large");
      return;
    }

    // Custom string messages from clients are ignored (all custom messages are
    // server-to-client).
    if (typeof message === "string") return;

    try {
      let bytes = new Uint8Array(message);
      if (bytes[0] === MESSAGE_SYNC_PART) {
        const result = this.transfers.receive(ws, bytes);
        if (result === "pending") return;
        if (result === "restart") return closeQuietly(ws, RESTART_SYNC, "restart-sync");
        if (result === "too-large") return closeQuietly(ws, CLOSE.tooLarge, "message-too-large");
        bytes = result;
      }
      const decoder = decoding.createDecoder(bytes);
      const messageType = decoding.readVarUint(decoder);

      if (messageType === MESSAGE_SYNC) {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_SYNC);
        const syncType = decoding.readVarUint(decoder);
        switch (syncType) {
          case syncProtocol.messageYjsSyncStep1:
            syncProtocol.readSyncStep1(decoder, encoder, this.document);
            break;
          case syncProtocol.messageYjsSyncStep2:
            if (!this.hardFrozen) syncProtocol.readSyncStep2(decoder, this.document, ws);
            break;
          case syncProtocol.messageYjsUpdate:
            if (!this.hardFrozen) syncProtocol.readUpdate(decoder, this.document, ws);
            break;
          default:
            return;
        }
        if (encoding.length(encoder) > 1) {
          this.send(ws, encoding.toUint8Array(encoder));
        }
        // A reconnect can replay edits that are already durable without causing another save.
        if (syncType === syncProtocol.messageYjsSyncStep1 && this.savedState !== null) {
          this.sendCustomMessage(ws, this.savedState);
        }
      } else if (messageType === MESSAGE_AWARENESS) {
        const awarenessData = decoding.readVarUint8Array(decoder);
        this.trackAwareness(ws, awarenessData);
        awarenessProtocol.applyAwarenessUpdate(this.awareness, awarenessData, ws);

        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(encoder, awarenessData);
        const broadcast = encoding.toUint8Array(encoder);
        for (const peer of this.ctx.getWebSockets()) {
          if (peer !== ws) this.send(peer, broadcast);
        }
      }
    } catch (error) {
      console.error("malformed room message", error);
    }
  }

  /**
   * Records `{ clientID -> clock }` in the WebSocket attachment so presence can
   * be cleanly removed on disconnect even after a hibernation cycle clears RAM.
   */
  private trackAwareness(ws: WebSocket, update: Uint8Array): void {
    try {
      const dec = decoding.createDecoder(update);
      const count = decoding.readVarUint(dec);
      const att = readAttachment(ws);
      let changed = false;
      for (let i = 0; i < count; i++) {
        const clientID = decoding.readVarUint(dec);
        const clock = decoding.readVarUint(dec);
        const stateStr = decoding.readVarString(dec);
        const key = String(clientID);
        if (stateStr === "null") {
          if (key in att.awareness) {
            delete att.awareness[key];
            changed = true;
          }
        } else if (
          key in att.awareness ||
          Object.keys(att.awareness).length < MAX_AWARENESS_IDS_PER_SOCKET
        ) {
          if (att.awareness[key] !== clock) {
            att.awareness[key] = clock;
            changed = true;
          }
        }
      }
      if (changed) writeAttachment(ws, att);
    } catch {
      /* malformed awareness payload will be ignored by applyAwarenessUpdate */
    }
  }

  private broadcastAwarenessRemoval(ws: WebSocket): void {
    const att = readAttachment(ws);
    const entries = Object.entries(att.awareness);
    if (entries.length === 0) return;

    const ids = entries.map(([id]) => Number(id));
    awarenessProtocol.removeAwarenessStates(this.awareness, ids, null);

    // Encode removal directly using the persisted clocks so peers clear ghost
    // cursors even when this DO just woke from hibernation with empty RAM.
    const payload = encoding.createEncoder();
    encoding.writeVarUint(payload, entries.length);
    for (const [id, clock] of entries) {
      encoding.writeVarUint(payload, Number(id));
      encoding.writeVarUint(payload, clock + 1);
      encoding.writeVarString(payload, "null");
    }
    const frame = encoding.createEncoder();
    encoding.writeVarUint(frame, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(frame, encoding.toUint8Array(payload));
    const bytes = encoding.toUint8Array(frame);

    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws) this.send(peer, bytes);
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    this.transfers.discard(ws);
    this.broadcastAwarenessRemoval(ws);
    closeQuietly(ws, code, reason);
    // Flush any debounced edit before the room can hibernate or be evicted.
    if (this.dirty) await this.onSave();
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.transfers.discard(ws);
    this.broadcastAwarenessRemoval(ws);
    if (this.dirty) await this.onSave();
  }
}
