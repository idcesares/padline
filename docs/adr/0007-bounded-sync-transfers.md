# ADR-0007: Send large Yjs updates in bounded parts

**Status:** accepted (2026-12-14).

## Context

Several small offline edits can become one Yjs sync reply larger than the
256 KiB message limit, even while the pad fits within 1 MiB. Individual byte
ranges of that reply are not valid Yjs updates.

## Decision

Keep ordinary messages unchanged. For a large sync reply or update, the
browser sends ordered, numbered parts on the same WebSocket. The room holds
one unfinished transfer per socket in memory and applies only a complete
message. The assembled limit is 1 MiB plus five bytes of sync framing.

## Consequences

Disconnects discard partial data. The room checks the byte count against
the Yjs update length. A failed send, an incomplete final part or a missing
first part after wake triggers a new handshake from the local document.
No fragment enters storage or reaches peers. The existing room limits and
save checks still apply to the merged document.
