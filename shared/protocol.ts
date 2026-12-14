// Shared room wire protocol between worker/pad-room.ts and src/sync.ts.

import { toBase64UrlEncoded } from "lib0/buffer";
import { digest } from "lib0/hash/sha256";
import type * as awarenessProtocol from "y-protocols/awareness";
import { encodeSnapshot, snapshot, type Doc } from "yjs";
import { CLOSE, MSG_PAD_SAVED } from "./limits";

/** Yjs WebSocket binary frame types (y-protocols sync and awareness). */
export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;
export const MESSAGE_QUERY_AWARENESS = 3;
export const MESSAGE_SYNC_PART = 4;
/** Transient close. The next handshake retries from the current Yjs state vector. */
export const RESTART_SYNC = 4001;

export const CUSTOM_PREFIX = "__YPS:";
export const KEEPALIVE_PING = "ping";
export const KEEPALIVE_PONG = "pong";

export const encodeCustomMessage = (message: string): string => `${CUSTOM_PREFIX}${message}`;

export const decodeCustomMessage = (raw: string): string | null =>
  raw.startsWith(CUSTOM_PREFIX) ? raw.slice(CUSTOM_PREFIX.length) : null;

export const PAD_SAVED_STATE_PREFIX = `${MSG_PAD_SAVED}:`;

/** The state vector and delete set identify a revision, including delete-only edits. */
export const padSavedStateMessage = (doc: Doc): string =>
  `${PAD_SAVED_STATE_PREFIX}${toBase64UrlEncoded(digest(encodeSnapshot(snapshot(doc))))}`;

/**
 * Room close codes that mean reconnecting will not succeed: invalid or
 * reserved slug (4400), blocked pad (4404), connection cap (1013), or
 * oversized frame (1009).
 */
export const TERMINAL_CLOSE_CODES: ReadonlySet<number> = new Set(Object.values(CLOSE));

export const isTerminalCloseCode = (code: number): boolean => TERMINAL_CLOSE_CODES.has(code);

/**
 * PadRoom tracks presence by WebSocket lifecycle rather than timers, so clear
 * y-protocols' 30-second periodic cleanup interval on both sides.
 */
export function disableAwarenessTimer(awareness: awarenessProtocol.Awareness): void {
  const interval = (
    awareness as unknown as { _checkInterval?: ReturnType<typeof setInterval> }
  )._checkInterval;
  if (interval !== undefined) clearInterval(interval);
}
