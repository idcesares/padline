import { createDecoder, readVarUint } from "lib0/decoding";
import { messageYjsSyncStep2, messageYjsUpdate } from "y-protocols/sync";
import { MAX_DOC_BYTES, MAX_MESSAGE_BYTES } from "./limits";
import { MESSAGE_SYNC, MESSAGE_SYNC_PART } from "./protocol";

// ADR-0007. WebSockets preserve order. Only the browser splits a sync reply or
// update, and the room applies the original Yjs message exactly once, at the end.
const HEADER = 3; // type, zero-based part number, total parts
const PART_BYTES = MAX_MESSAGE_BYTES - HEADER;
// Sync type, subtype and up to three bytes for the update length.
const MAX_TRANSFER = MAX_DOC_BYTES + 5;
const MAX_PARTS = Math.ceil(MAX_TRANSFER / PART_BYTES);

function isUpdate(bytes: Uint8Array): boolean {
  return bytes[0] === MESSAGE_SYNC &&
    (bytes[1] === messageYjsSyncStep2 || bytes[1] === messageYjsUpdate);
}

/** Only called for a message that cannot fit in one frame. */
export function splitSync(bytes: Uint8Array): Uint8Array[] | null {
  if (!isUpdate(bytes) || bytes.length <= MAX_MESSAGE_BYTES || bytes.length > MAX_TRANSFER) return null;
  const parts = Math.ceil(bytes.length / PART_BYTES);
  return Array.from({ length: parts }, (_, index) => {
    const chunk = bytes.subarray(index * PART_BYTES, (index + 1) * PART_BYTES);
    const frame = new Uint8Array(HEADER + chunk.length);
    frame.set([MESSAGE_SYNC_PART, index, parts]);
    frame.set(chunk, HEADER);
    return frame;
  });
}

/** At most one bounded, incomplete update per socket. Nothing is persisted. */
export class SyncTransfers {
  private readonly pending = new WeakMap<WebSocket, { size: number; chunks: Uint8Array[] }>();

  discard(ws: WebSocket): void {
    this.pending.delete(ws);
  }

  receive(ws: WebSocket, frame: Uint8Array): Uint8Array<ArrayBuffer> | "pending" | "restart" | "too-large" {
    const [, index, count] = frame;
    const chunk = frame.subarray(HEADER);
    let current = this.pending.get(ws);
    this.discard(ws);
    const offset = index * PART_BYTES;
    if (count > MAX_PARTS || offset + chunk.length > MAX_TRANSFER) return "too-large";
    if (!chunk.length || count < 2 || index >= count) return "restart";
    if (index === 0) {
      if (current || !isUpdate(chunk)) return "restart";
      // Both sync subtypes carry a length-prefixed Yjs update. Check the exact
      // byte count before handing it to Yjs, which swallows decoding errors.
      const decoder = createDecoder(chunk.subarray(2));
      try {
        const updateLength = readVarUint(decoder);
        const size = 2 + decoder.pos + updateLength;
        if (size > MAX_TRANSFER) return "too-large";
        current = { size, chunks: [] };
      } catch {
        return "restart";
      }
    }
    // A cold wake may have lost the beginning. Reconnect for a fresh state vector.
    if (!current || current.chunks.length !== index) return "restart";
    if (Math.ceil(current.size / PART_BYTES) !== count) return "restart";
    if (chunk.length !== Math.min(PART_BYTES, current.size - offset)) return "restart";
    if (index < count - 1) {
      current.chunks.push(chunk);
      this.pending.set(ws, current);
      return "pending";
    }
    const bytes = new Uint8Array(current.size);
    current.chunks.forEach((part, i) => bytes.set(part, i * PART_BYTES));
    bytes.set(chunk, offset);
    return bytes;
  }
}
