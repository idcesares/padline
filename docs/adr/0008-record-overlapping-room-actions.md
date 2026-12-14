# ADR-0008: Record overlapping room actions in D1

**Status:** accepted (2026-12-14).

## Context

The room acts before the Worker records a clear or block in D1 (ADR-0002).
Two requests can finish those steps in different orders.

## Decision

The room returns the original block category and date on every attempt.
The Worker checks the index inside the D1 batch that resolves reports,
appends the action and marks the pad blocked. Only the first batch to
record the block can resolve reports or append a block action.

## Consequences

A failed batch can still be retried. A clear that the room performed before
a block still belongs in the log. If the block was already recorded by the
time the clear reaches D1, the clear leaves the index and open reports alone.
Late index flushes skip blocked rows. Reports filed after a clear or block
stay open even if the Worker has to retry recording the block.
The room continues to enforce the block independently of D1.
