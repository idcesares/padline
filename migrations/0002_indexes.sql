-- Phase 2: partial and covering indexes for admin queries.
-- `pads_blocked` only indexes blocked rows, so normal live pad saves pay zero
-- index write amplification while blocked counts and the blocked tab stay O(blocked).
CREATE INDEX pads_blocked ON pads (last_edit DESC) WHERE status = 'blocked';

-- Cover open-report ordering by created DESC per slug (replaces reports_open).
DROP INDEX IF EXISTS reports_open;
CREATE INDEX reports_open ON reports (slug, created DESC) WHERE resolved_at IS NULL;
