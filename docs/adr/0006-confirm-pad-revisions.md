# ADR-0006: Confirm the saved pad revision

**Status:** accepted (2026-12-11).

## Context

A room can commit an earlier revision while a visitor is still typing. A timer
or an unqualified save notification cannot establish that the current document
has reached Durable Object storage. A reconnect can also miss the notification
for an edit that was already committed.

## Decision

Confirm the committed revision with a fixed-size fingerprint of the Yjs state
vector and delete set. The delete set distinguishes a deletion from the prior
revision when the state vector is unchanged. The room derives the fingerprint
from its persisted state on wake and sends it during sync as well as after a
commit. The editor compares it with its current document before clearing Saving.

## Consequences

The room remains the authority for saving, with the same SQLite keys and save
schedule. Untouched pads still perform no writes. The bare save notification
continues to work for already-open editors from earlier builds.
