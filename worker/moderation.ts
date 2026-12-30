// ADR-0002: the public report endpoint and the operator's admin API. Pad
// content never passes through here except as a live excerpt for the operator,
// which is read from the room per request and not stored anywhere.

import {
  ADMIN_FILTERS,
  ADMIN_LIST_LIMIT as LIST_LIMIT,
  type AdminFilter,
  CONTACT_MAX,
  NOTE_MAX,
  isCategory,
} from "../shared/moderation";
import { isValidSlug, normalizeSlug } from "../shared/slug";
import { authorizeAdmin } from "./access";
import type { Env } from "./pad-room";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_LIMIT = 30;
/** Reports kept open per slug. Past it a report is accepted and dropped. */
const OPEN_REPORTS_PER_SLUG = 50;
const MAX_BODY_BYTES = 4 * 1024;

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

/**
 * The body, or null once it passes MAX_BODY_BYTES or the client goes away. Past
 * the limit the rest is cancelled, not buffered, because the caller may be
 * unauthenticated.
 */
async function readBounded(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const body = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body.subarray(0, size);
      if (size + value.byteLength > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      body.set(value, size);
      size += value.byteLength;
    }
  } catch {
    return null;
  }
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) return null;
  // Refuse a declared oversize body before reading any of it; the check below covers chunked bodies.
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  const bytes = await readBounded(request);
  if (!bytes) return null;
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Consumes a body the handler did not read, so an unread one cannot break the
 * next request on a kept-alive connection.
 */
async function discardBody(request: Request): Promise<void> {
  if (!request.bodyUsed) await readBounded(request);
}

const cleanText = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim().slice(0, max);
  return text === "" ? null : text;
};

/**
 * `POST /api/report`. The answer is the same whether or not the pad exists:
 * the slug is never looked up, and no request header, address or fingerprint is
 * read or stored (ADR-0002). A bad shape is the only thing that answers
 * differently, and it does so before any slug is considered.
 */
export async function handleReport(request: Request, env: Env): Promise<Response> {
  const response = await reportResponse(request, env);
  await discardBody(request);
  return response;
}

async function reportResponse(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method-not-allowed" }, 405);
  const body = await readJson(request);
  const slug = typeof body?.slug === "string" ? normalizeSlug(body.slug) : "";
  if (!body || slug === "" || !isCategory(body.category)) {
    return json({ error: "invalid-report" }, 400);
  }
  // A reserved or malformed address can never be a pad, and the operator could
  // never act on it, so it would only sit in the queue. Same answer, no row.
  if (!isValidSlug(slug)) return json({ ok: true });
  const note = cleanText(body.note, NOTE_MAX);
  const contact = cleanText(body.contact, CONTACT_MAX);
  try {
    await env.DB.prepare(
      `INSERT INTO reports (slug, category, note, contact, created)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE (SELECT COUNT(*) FROM reports WHERE slug = ?1 AND resolved_at IS NULL) < ?6`,
    )
      .bind(slug, body.category, note, contact, Date.now(), OPEN_REPORTS_PER_SLUG)
      .run();
  } catch (error) {
    console.error("report write failed", error);
    return json({ error: "unavailable" }, 503);
  }
  return json({ ok: true });
}

type PadRow = {
  slug: string;
  size: number | null;
  created: number | null;
  last_edit: number | null;
  edits: number | null;
  status: string;
  reports: number;
};

const query = (sql: string, params: (string | number | null)[]) => ({ sql, params });

function listQuery(filter: AdminFilter, q: string, now: number) {
  const like = q ? `%${q}%` : null;
  if (filter === "reported") {
    return query(
      `SELECT r.slug AS slug, p.size AS size, p.created AS created,
              p.last_edit AS last_edit, p.edits AS edits,
              COALESCE(p.status, 'live') AS status, COUNT(*) AS reports
         FROM reports r LEFT JOIN pads p ON p.slug = r.slug
        WHERE r.resolved_at IS NULL AND (?1 IS NULL OR r.slug LIKE ?1)
        GROUP BY r.slug
        ORDER BY COUNT(*) DESC, MAX(r.created) DESC
        LIMIT ${LIST_LIMIT}`,
      [like],
    );
  }
  const order =
    filter === "largest"
      ? "p.size DESC"
      : filter === "active"
        ? "p.edits DESC, p.last_edit DESC"
        : "p.last_edit DESC";
  return query(
    `SELECT p.slug, p.size, p.created, p.last_edit, p.edits, p.status,
            (SELECT COUNT(*) FROM reports r
              WHERE r.slug = p.slug AND r.resolved_at IS NULL) AS reports
       FROM pads p
      WHERE (?1 IS NULL OR p.slug LIKE ?1)
        AND (?2 IS NULL OR p.last_edit > ?2)
        AND (?3 IS NULL OR p.status = ?3)
      ORDER BY ${order}
      LIMIT ${LIST_LIMIT}`,
    [like, filter === "active" ? now - DAY_MS : null, filter === "blocked" ? "blocked" : null],
  );
}

/**
 * The numbers on the filter tabs. Counts only: no slug and no text. "reported"
 * counts pads with an open report, matching the rows the reported tab lists.
 */
async function adminCounts(env: Env, now: number) {
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(DISTINCT slug) FROM reports WHERE resolved_at IS NULL) AS reported,
       (SELECT COUNT(*) FROM pads WHERE status = 'blocked') AS blocked,
       (SELECT COUNT(*) FROM pads WHERE last_edit > ?1) AS active`,
  )
    .bind(now - DAY_MS)
    .first<{ reported: number; blocked: number; active: number }>();
  return { reported: row?.reported ?? 0, blocked: row?.blocked ?? 0, active: row?.active ?? 0 };
}

const roomOf = (env: Env, slug: string) => env.PadRoom.getByName(slug);

/**
 * Everything under `/api/admin/`. Every request is authorized first, and a
 * state change must come from this site's own origin. The room is always asked
 * first: the D1 rows below are the record of what the room already did.
 */
export async function handleAdmin(request: Request, env: Env): Promise<Response> {
  const response = await adminResponse(request, env);
  await discardBody(request);
  return response;
}

async function adminResponse(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const auth = await authorizeAdmin(request, env);
  if (!auth.ok) return json({ error: auth.status === 401 ? "unauthorized" : "forbidden" }, auth.status);

  const isRead = request.method === "GET";
  if (!isRead && request.headers.get("origin") !== url.origin) {
    return json({ error: "forbidden" }, 403);
  }

  const path = url.pathname.slice("/api/admin/".length).split("/");
  const now = Date.now();

  try {
    if (isRead && path[0] === "pads" && path.length === 1) {
      const raw = url.searchParams.get("filter") ?? "recent";
      const filter = (ADMIN_FILTERS as readonly string[]).includes(raw)
        ? (raw as AdminFilter)
        : "recent";
      const q = (url.searchParams.get("q") ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 64);
      const { sql, params } = listQuery(filter, q, now);
      const { results } = await env.DB.prepare(sql).bind(...params).all<PadRow>();
      return json({ pads: results });
    }

    if (isRead && path[0] === "counts" && path.length === 1) {
      return json(await adminCounts(env, now));
    }

    if (isRead && path[0] === "actions" && path.length === 1) {
      const { results } = await env.DB.prepare(
        `SELECT at, action, slug, category FROM actions ORDER BY id DESC LIMIT ${LOG_LIMIT}`,
      ).all();
      return json({ actions: results });
    }

    if (path[0] === "pads" && path.length >= 2) {
      let slug: string;
      try {
        slug = decodeURIComponent(path[1]);
      } catch {
        return json({ error: "invalid-slug" }, 400);
      }
      if (!isValidSlug(slug)) return json({ error: "invalid-slug" }, 400);
      const verb = path[2];

      if (isRead && verb === undefined) {
        const pad = await env.DB.prepare(
          "SELECT slug, size, created, last_edit, edits, status FROM pads WHERE slug = ?",
        )
          .bind(slug)
          .first();
        const { results: reports } = await env.DB.prepare(
          `SELECT id, category, note, contact, created FROM reports
            WHERE slug = ? AND resolved_at IS NULL ORDER BY created DESC LIMIT 20`,
        )
          .bind(slug)
          .all();
        // The excerpt is read from the room each time and never stored. Only
        // for pads the index knows, so a lookup cannot spin up empty rooms.
        const live = pad && pad.status !== "blocked";
        const excerpt = live ? await roomOf(env, slug).adminExcerpt() : null;
        return json({ slug, pad, reports, excerpt });
      }

      if (request.method === "POST" && verb === "clear") {
        // Only pads the index knows: clearing an unknown slug would create and log a pad that never existed.
        const known = await env.DB.prepare("SELECT 1 AS ok FROM pads WHERE slug = ?").bind(slug).first();
        if (!known) return json({ error: "not-found" }, 404);
        const { size, blocked } = await roomOf(env, slug).adminClear();
        if (blocked) return json({ error: "blocked" }, 409);
        await recordRoomAction(env, slug, { action: "clear", at: now, size });
        return json({ ok: true });
      }

      if (request.method === "POST" && verb === "block") {
        const body = await readJson(request);
        if (!body || !isCategory(body.category)) return json({ error: "invalid-category" }, 400);
        const block = await roomOf(env, slug).adminBlock(body.category);
        const recorded = await recordRoomAction(env, slug, { action: "block", ...block });
        return recorded ? json({ ok: true }) : json({ error: "blocked" }, 409);
      }

      if (request.method === "POST" && verb === "dismiss") {
        await env.DB.batch([
          resolveReports(env, slug, now),
          logAction(env, now, "dismiss", slug),
        ]);
        return json({ ok: true });
      }
    }
  } catch (error) {
    console.error("admin request failed", error);
    return json({ error: "unavailable" }, 503);
  }

  return json({ error: "not-found" }, 404);
}

// Check the index inside the same batch that records the room outcome. A retry
// can repair an absent block record, but two batches cannot both claim it.
const NO_BLOCK_ROW = "NOT EXISTS (SELECT 1 FROM pads WHERE slug = ?1 AND status = 'blocked')";

async function recordRoomAction(
  env: Env,
  slug: string,
  result: { action: "clear"; at: number; size: number } | { action: "block"; at: number; category: string },
): Promise<boolean> {
  const resolve = env.DB.prepare(
    `UPDATE reports SET resolved_at = ?2
     WHERE slug = ?1 AND created <= ?2 AND resolved_at IS NULL AND ${NO_BLOCK_ROW}`,
  ).bind(slug, result.at);
  if (result.action === "clear") {
    // The room really did clear the text. Log it even if a later block won.
    await env.DB.batch([
      resolve,
      env.DB.prepare(
        "UPDATE pads SET status = 'emptied', size = ?2 WHERE slug = ?1 AND status <> 'blocked'",
      ).bind(slug, result.size),
      logAction(env, result.at, "clear", slug),
    ]);
    return true;
  }
  const [, log] = await env.DB.batch([
    resolve,
    env.DB.prepare(
      `INSERT INTO actions (slug, at, action, category)
       SELECT ?1, ?2, 'block', ?3 WHERE ${NO_BLOCK_ROW}`,
    ).bind(slug, result.at, result.category),
    env.DB.prepare(
      `INSERT INTO pads (slug, size, created, last_edit, edits, status)
       VALUES (?1, 0, ?2, ?2, 0, 'blocked')
       ON CONFLICT (slug) DO UPDATE SET status = 'blocked', size = 0 WHERE status <> 'blocked'`,
    ).bind(slug, result.at),
  ]);
  return log.meta.changes === 1;
}

const resolveReports = (env: Env, slug: string, now: number) =>
  env.DB.prepare(
    "UPDATE reports SET resolved_at = ?2 WHERE slug = ?1 AND resolved_at IS NULL",
  ).bind(slug, now);

const logAction = (
  env: Env,
  now: number,
  action: "clear" | "dismiss",
  slug: string,
) =>
  env.DB.prepare(
    "INSERT INTO actions (at, action, slug) VALUES (?, ?, ?)",
  ).bind(now, action, slug);
