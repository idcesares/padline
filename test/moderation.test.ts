/// <reference types="vite/client" />
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CLOSE, TEXT_KEY } from "../shared/limits";
import worker from "../worker/index";
import { resetJwksCache } from "../worker/access";
import type { PadRoom } from "../worker/pad-room";
import { type AccessKey, makeAccessKey, signJwt } from "./access-helpers";

const TEAM = "team.test.cloudflareaccess.com";
const ORIGIN = "https://padline.test";
const uniqueSlug = () => `t-${crypto.randomUUID().slice(0, 8)}`;

let key: AccessKey;
let token: string;

beforeAll(async () => {
  key = await makeAccessKey();
  token = await signJwt(key, {
    iss: `https://${TEAM}`,
    aud: ["test-aud"],
    exp: Math.floor(Date.now() / 1000) + 3600,
    email: "op@example.com",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetJwksCache();
});

/** Serves the test key as the team's JWKS; every other fetch goes through. */
function serveJwks() {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new Request(input as RequestInfo).url;
    if (url === `https://${TEAM}/cdn-cgi/access/certs`) return Response.json(key.jwks);
    return real(input as RequestInfo, init);
  });
}

const admin = (path: string, init: RequestInit = {}, withToken = true) =>
  SELF.fetch(`${ORIGIN}/api/admin/${path}`, {
    ...init,
    headers: {
      ...(init.method === "POST"
        ? { "content-type": "application/json", origin: ORIGIN }
        : {}),
      ...(withToken ? { "cf-access-jwt-assertion": token } : {}),
    },
  });

const report = (body: unknown) =>
  SELF.fetch(`${ORIGIN}/api/report`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const room = (slug: string) => env.PadRoom.getByName(slug);

/** Writes text into a room and runs the save, as a keystroke plus the debounce would. */
async function typeInto(slug: string, text: string) {
  const stub = room(slug);
  await runInDurableObject(stub, async (instance: PadRoom) => {
    instance.document.getText(TEXT_KEY).insert(0, text);
    await instance.onSave();
  });
}

const padRow = (slug: string) =>
  env.DB.prepare("SELECT * FROM pads WHERE slug = ?").bind(slug).first<{
    size: number;
    edits: number;
    status: string;
  }>();

describe("public report", () => {
  it("answers the same for a pad that exists and one that does not", async () => {
    const real = uniqueSlug();
    await typeInto(real, "something");
    const a = await report({ slug: real, category: "spam" });
    const b = await report({ slug: uniqueSlug(), category: "spam" });
    expect(a.status).toBe(b.status);
    expect(await a.text()).toBe(await b.text());
  });

  it("stores no address, header or fingerprint", async () => {
    const { results } = await env.DB.prepare("PRAGMA table_info(reports)").all<{ name: string }>();
    expect(results.map((c) => c.name).sort()).toEqual(
      ["category", "contact", "created", "id", "note", "resolved_at", "slug"].sort(),
    );
  });

  it("rejects an unknown category and an empty slug", async () => {
    expect((await report({ slug: "x", category: "nope" })).status).toBe(400);
    expect((await report({ slug: "", category: "spam" })).status).toBe(400);
  });

  it("accepts a reserved address with the same answer but stores nothing", async () => {
    const response = await report({ slug: "admin", category: "spam" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const row = await env.DB.prepare("SELECT id FROM reports WHERE slug = 'admin'").first();
    expect(row).toBeNull();
  });

  const post = (body: BodyInit, init: RequestInit = {}) =>
    SELF.fetch(`${ORIGIN}/api/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      ...init,
    });

  it("refuses a body by its declared length alone", async () => {
    // The body itself is small and valid, so only the declared length can refuse it.
    const slug = uniqueSlug();
    const request = new Request(`${ORIGIN}/api/report`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "5000" },
      body: JSON.stringify({ slug, category: "other" }),
    });
    expect((await worker.fetch(request, env)).status).toBe(400);
    expect(await env.DB.prepare("SELECT id FROM reports WHERE slug = ?").bind(slug).first()).toBeNull();
  });

  it("accepts a body of exactly 4 KiB and refuses one byte more", async () => {
    const sized = (bytes: number) => {
      const body = JSON.stringify({ slug: uniqueSlug(), category: "other", note: "" });
      return new TextEncoder().encode(body.replace('""', `"${"a".repeat(bytes - body.length)}"`));
    };
    const chunked = (bytes: Uint8Array) =>
      post(new Response(bytes).body!.pipeThrough(new TransformStream()), {
        duplex: "half",
      } as RequestInit);
    expect((await chunked(sized(4096))).status).toBe(200);
    expect((await chunked(sized(4097))).status).toBe(400);
  });

  it("stops reading an undeclared oversize body at the limit", async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1024;
        controller.enqueue(new Uint8Array(1024).fill(97));
        if (sent >= 1024 * 1024) controller.close();
      },
    });
    const request = new Request(`${ORIGIN}/api/report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect((await worker.fetch(request, env)).status).toBe(400);
    expect(sent).toBeLessThan(16 * 1024);
  });

  it("counts the limit in bytes when no length is declared", async () => {
    // 3000 characters, about 6000 bytes, in a chunked body.
    const slug = uniqueSlug();
    const bytes = new TextEncoder().encode(
      JSON.stringify({ slug, category: "other", note: "é".repeat(3000) }),
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const response = await post(stream, { duplex: "half" } as RequestInit);
    expect(response.status).toBe(400);
    expect(await env.DB.prepare("SELECT id FROM reports WHERE slug = ?").bind(slug).first()).toBeNull();
  });

  it("refuses an oversize body that declares no length", async () => {
    // A stream is sent chunked, so there is no content-length to refuse early.
    const slug = uniqueSlug();
    const bytes = new TextEncoder().encode(
      JSON.stringify({ slug, category: "other", note: "a".repeat(5000) }),
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const response = await post(stream, { duplex: "half" } as RequestInit);
    expect(response.status).toBe(400);
    expect(await env.DB.prepare("SELECT id FROM reports WHERE slug = ?").bind(slug).first()).toBeNull();
  });

  it("answers a non-JSON body without reading it into a report", async () => {
    const response = await post("not json at all", { headers: { "content-type": "text/plain" } });
    expect(response.status).toBe(400);
  });

  it("caps the note", async () => {
    const slug = uniqueSlug();
    await report({ slug, category: "other", note: "a".repeat(1000) });
    const row = await env.DB.prepare("SELECT note FROM reports WHERE slug = ?")
      .bind(slug)
      .first<{ note: string }>();
    expect(row!.note.length).toBe(280);
  });
});

describe("admin access", () => {
  it("answers 401 without an assertion", async () => {
    serveJwks();
    expect((await admin("pads", {}, false)).status).toBe(401);
    const shell = await SELF.fetch(`${ORIGIN}/admin`);
    expect(shell.status).toBe(401);
    const sub = await SELF.fetch(`${ORIGIN}/admin/anything`);
    expect(sub.status).toBe(401);
  });

  it("does not fetch JWKS when a token is expired", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(key.jwks));
    const expired = await signJwt(key, {
      iss: `https://${TEAM}`,
      aud: ["test-aud"],
      exp: Math.floor(Date.now() / 1000) - 60,
      email: "op@example.com",
    });
    const response = await SELF.fetch(`${ORIGIN}/api/admin/pads`, {
      headers: { "cf-access-jwt-assertion": expired },
    });
    expect(response.status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 401 for an assertion signed by another key", async () => {
    serveJwks();
    const other = await makeAccessKey();
    const forged = await signJwt(other, {
      iss: `https://${TEAM}`,
      aud: ["test-aud"],
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const response = await SELF.fetch(`${ORIGIN}/api/admin/pads`, {
      headers: { "cf-access-jwt-assertion": forged },
    });
    expect(response.status).toBe(401);
  });

  it("fails closed when Access is not configured", async () => {
    const bare = { ...env, ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" };
    const response = await worker.fetch(
      new Request(`${ORIGIN}/api/admin/pads`, {
        headers: { "cf-access-jwt-assertion": token },
      }),
      bare,
    );
    expect(response.status).toBe(403);
  });

  it("ignores the dev bypass off localhost", async () => {
    const response = await worker.fetch(
      new Request(`${ORIGIN}/api/admin/pads`),
      { ...env, ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ADMIN_DEV_BYPASS: "1" },
    );
    expect(response.status).toBe(403);
  });

  it("lets a valid assertion read the index", async () => {
    serveJwks();
    const response = await admin("pads");
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("pads");
  });

  it("refuses a state change from another origin", async () => {
    serveJwks();
    const response = await SELF.fetch(`${ORIGIN}/api/admin/pads/${uniqueSlug()}/dismiss`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "cf-access-jwt-assertion": token,
      },
    });
    expect(response.status).toBe(403);
  });
});

describe("pad index", () => {
  it("creates no row for a room nobody typed in", async () => {
    const slug = uniqueSlug();
    const response = await SELF.fetch(`${ORIGIN}/parties/pad-room/${slug}`, {
      headers: { Upgrade: "websocket" },
    });
    response.webSocket!.accept();
    await new Promise((r) => setTimeout(r, 150));
    response.webSocket!.close();
    expect(await padRow(slug)).toBeNull();
    const keys = await runInDurableObject(room(slug), async (_i, state) => [
      ...(await state.storage.list()).keys(),
    ]);
    expect(keys).toEqual([]);
  });

  it("inserts on the first save and throttles the next to an alarm", async () => {
    const slug = uniqueSlug();
    await typeInto(slug, "one");
    expect((await padRow(slug))?.edits).toBe(1);

    await typeInto(slug, " two");
    expect((await padRow(slug))?.edits).toBe(1);
    const stub = room(slug);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it("ignores a late index flush once D1 has recorded a block", async () => {
    const slug = uniqueSlug();
    await typeInto(slug, "old text");
    // Model an index write already in flight when the block batch commits.
    await env.DB.prepare("UPDATE pads SET status = 'blocked', size = 0 WHERE slug = ?").bind(slug).run();
    const blocked = await padRow(slug);
    await runInDurableObject(room(slug), (instance: PadRoom) => instance.alarm());
    expect(await padRow(slug)).toEqual(blocked);
  });
});

describe("operator actions", () => {
  it("clear leaves the pad open with empty text and logs it", async () => {
    serveJwks();
    const slug = uniqueSlug();
    await typeInto(slug, "to be removed");
    const response = await admin(`pads/${slug}/clear`, { method: "POST" });
    expect(response.status).toBe(200);

    const stub = room(slug);
    const state = await stub.adminExcerpt();
    expect(state.length).toBe(0);
    expect((await padRow(slug))?.status).toBe("emptied");
    const log = await env.DB.prepare("SELECT action, slug FROM actions WHERE slug = ?")
      .bind(slug)
      .all();
    expect(log.results).toEqual([{ action: "clear", slug }]);

    // Clear must not schedule a phantom debounced save that bumps edits or status.
    await new Promise((r) => setTimeout(r, 1200));
    const after = await padRow(slug);
    expect(after?.status).toBe("emptied");
    expect(after?.edits).toBe(1);
  });

  it("an emptied pad stays emptied through an index flush until someone writes again", async () => {
    serveJwks();
    const slug = uniqueSlug();
    await typeInto(slug, "to be removed");
    await admin(`pads/${slug}/clear`, { method: "POST" });
    const stub = room(slug);
    await runInDurableObject(stub, (instance: PadRoom) => instance.alarm());
    expect((await padRow(slug))?.status).toBe("emptied");

    await typeInto(slug, "fresh");
    await runInDurableObject(stub, (instance: PadRoom) => instance.alarm());
    expect((await padRow(slug))?.status).toBe("live");
  });

  it("block closes open sockets with 4404 and exposes only the category", async () => {
    serveJwks();
    const slug = uniqueSlug();
    await typeInto(slug, "bad text");
    const socket = await SELF.fetch(`${ORIGIN}/parties/pad-room/${slug}`, {
      headers: { Upgrade: "websocket" },
    });
    const ws = socket.webSocket!;
    ws.accept();
    const closed = new Promise<CloseEvent>((resolve) =>
      ws.addEventListener("close", (e) => resolve(e as CloseEvent)),
    );

    const blocked = await admin(`pads/${slug}/block`, {
      method: "POST",
      body: JSON.stringify({ category: "scam" }),
    });
    expect(blocked.status).toBe(200);
    expect((await closed).code).toBe(CLOSE.removed);

    const status = await SELF.fetch(`${ORIGIN}/parties/pad-room/${slug}?op=status`);
    const body = (await status.json()) as { removed: { at: number; category: string } };
    expect(body.removed.category).toBe("scam");
    expect(Object.keys(body.removed).sort()).toEqual(["at", "category"]);
    expect((await padRow(slug))?.status).toBe("blocked");

    // A new visitor is refused, and the stored text is gone.
    const again = await SELF.fetch(`${ORIGIN}/parties/pad-room/${slug}`, {
      headers: { Upgrade: "websocket" },
    });
    again.webSocket!.accept();
    const refused = await new Promise<CloseEvent>((resolve) =>
      again.webSocket!.addEventListener("close", (e) => resolve(e as CloseEvent)),
    );
    expect(refused.code).toBe(CLOSE.removed);
    const stub = room(slug);
    const kept = await runInDurableObject(stub, (_i, state) => state.storage.get("doc"));
    expect(kept).toBeUndefined();
  });

  it("clear on a blocked pad is refused and leaves the status and the log alone", async () => {
    serveJwks();
    const slug = uniqueSlug();
    await admin(`pads/${slug}/block`, { method: "POST", body: JSON.stringify({ category: "spam" }) });
    const response = await admin(`pads/${slug}/clear`, { method: "POST" });
    expect(response.status).toBe(409);
    expect((await padRow(slug))?.status).toBe("blocked");
    const log = await env.DB.prepare("SELECT action FROM actions WHERE slug = ?").bind(slug).all();
    expect(log.results).toEqual([{ action: "block" }]);
  });

  it("block works on a slug the index has never seen", async () => {
    serveJwks();
    const slug = uniqueSlug();
    const blocked = await admin(`pads/${slug}/block`, {
      method: "POST",
      body: JSON.stringify({ category: "spam" }),
    });
    expect(blocked.status).toBe(200);
    expect((await padRow(slug))?.status).toBe("blocked");
  });

  it("a second block keeps the first record and adds nothing to the log", async () => {
    serveJwks();
    const slug = uniqueSlug();
    await admin(`pads/${slug}/block`, { method: "POST", body: JSON.stringify({ category: "scam" }) });
    const again = await admin(`pads/${slug}/block`, {
      method: "POST",
      body: JSON.stringify({ category: "spam" }),
    });
    expect(again.status).toBe(409);
    const status = await SELF.fetch(`${ORIGIN}/parties/pad-room/${slug}?op=status`);
    const body = (await status.json()) as { removed: { category: string } };
    expect(body.removed.category).toBe("scam");
    const log = await env.DB.prepare("SELECT action FROM actions WHERE slug = ?").bind(slug).all();
    expect(log.results).toEqual([{ action: "block" }]);
  });

  it.each(["clear", "block"])("keeps a block when an earlier %s batch arrives late", async (verb) => {
    serveJwks();
    const slug = uniqueSlug();
    await typeInto(slug, "text");
    await report({ slug, category: "spam" });
    // Run a second request after the first room action but before its D1 batch.
    const db = {
      exec: env.DB.exec.bind(env.DB),
      withSession: env.DB.withSession.bind(env.DB),
      dump: env.DB.dump.bind(env.DB),
      prepare: env.DB.prepare.bind(env.DB),
      async batch<T>(statements: D1PreparedStatement[]) {
        const second = await admin(`pads/${slug}/block`, {
          method: "POST", body: JSON.stringify({ category: "spam" }),
        });
        expect(second.status).toBe(200);
        await report({ slug, category: "other" });
        return env.DB.batch<T>(statements);
      },
    };
    const late = await worker.fetch(new Request(`${ORIGIN}/api/admin/pads/${slug}/${verb}`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "cf-access-jwt-assertion": token },
      body: JSON.stringify({ category: "scam" }),
    }), { ...env, DB: db });
    expect(late.status).toBe(verb === "clear" ? 200 : 409);
    expect(await padRow(slug)).toMatchObject({ status: "blocked", size: 0 });
    const log = await env.DB.prepare("SELECT category FROM actions WHERE slug = ? AND action = 'block'")
      .bind(slug).all();
    expect(log.results).toEqual([{ category: verb === "block" ? "scam" : "spam" }]);
    const clears = await env.DB.prepare("SELECT id FROM actions WHERE slug = ? AND action = 'clear'")
      .bind(slug).all();
    expect(clears.results).toHaveLength(verb === "clear" ? 1 : 0);
    const open = await env.DB.prepare("SELECT category FROM reports WHERE slug = ? AND resolved_at IS NULL")
      .bind(slug).all();
    expect(open.results).toEqual([{ category: "other" }]);
  });

  it("repairs the index and logs one block when a retry follows a failed D1 batch", async () => {
    serveJwks();
    const slug = uniqueSlug();
    await typeInto(slug, "reported text");
    expect((await report({ slug, category: "scam" })).status).toBe(200);

    // Abort the log insert so the real D1 batch must roll back report resolution.
    await env.DB.prepare(`CREATE TRIGGER fail_block_log BEFORE INSERT ON actions
      WHEN NEW.slug = '${slug}' AND NEW.action = 'block'
      BEGIN SELECT RAISE(ABORT, 'test block log failure'); END`).run();
    const block = (category: string) =>
      admin(`pads/${slug}/block`, { method: "POST", body: JSON.stringify({ category }) });
    try {
      expect((await block("scam")).status).toBe(503);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_block_log").run();
    }

    const publicStatus = () => SELF.fetch(`${ORIGIN}/parties/pad-room/${slug}?op=status`);
    const originalStatus = await (await publicStatus()).json<{ removed: { at: number; category: string } }>();
    expect(originalStatus).toEqual({ removed: { category: "scam", at: expect.any(Number) } });
    const detail = () => admin(`pads/${slug}`);
    expect(await (await detail()).json()).toMatchObject({
      pad: { status: "live" },
      reports: [expect.objectContaining({ category: "scam" })],
    });
    const actions = async () => {
      const log = await (await admin("actions")).json<{ actions: Array<{ slug: string }> }>();
      return log.actions.filter((action) => action.slug === slug);
    };
    expect(await actions()).toEqual([]);

    // A report filed after the original block is outside its resolution window.
    await report({ slug, category: "other" });
    expect((await block("spam")).status).toBe(200);
    expect((await block("spam")).status).toBe(409);
    expect(await (await publicStatus()).json()).toEqual(originalStatus);
    expect(await (await detail()).json()).toMatchObject({
      pad: { status: "blocked", size: 0 },
      reports: [expect.objectContaining({ category: "other" })],
      excerpt: null,
    });
    expect(await actions()).toEqual([
      expect.objectContaining({ action: "block", slug, category: "scam", at: originalStatus.removed.at }),
    ]);
  });

  it("clear on a slug the index has never seen is a 404 and logs nothing", async () => {
    serveJwks();
    const slug = uniqueSlug();
    const response = await admin(`pads/${slug}/clear`, { method: "POST" });
    expect(response.status).toBe(404);
    expect(await padRow(slug)).toBeNull();
    const log = await env.DB.prepare("SELECT action FROM actions WHERE slug = ?").bind(slug).all();
    expect(log.results).toEqual([]);
  });

  it("a malformed percent-escape in the path is a 400, not a 503", async () => {
    serveJwks();
    const response = await admin("pads/%E0%A4%A", { method: "POST" });
    expect(response.status).toBe(400);
  });

  it("dismiss resolves the open reports", async () => {
    serveJwks();
    const slug = uniqueSlug();
    await report({ slug, category: "other" });
    const before = await (await admin("pads?filter=reported")).json<{ pads: { slug: string }[] }>();
    expect(before.pads.some((p) => p.slug === slug)).toBe(true);

    await admin(`pads/${slug}/dismiss`, { method: "POST" });
    const after = await (await admin("pads?filter=reported")).json<{ pads: { slug: string }[] }>();
    expect(after.pads.some((p) => p.slug === slug)).toBe(false);
  });

  it("rejects a block without a category from the list", async () => {
    serveJwks();
    const response = await admin(`pads/${uniqueSlug()}/block`, {
      method: "POST",
      body: JSON.stringify({ category: "because" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("admin tab counts and the blocked list", () => {
  type Counts = { reported: number; blocked: number; active: number };
  const counts = async () => (await admin("counts")).json<Counts>();
  const list = async (query: string) =>
    (await admin(`pads?${query}`)).json<{ pads: { slug: string; status: string }[] }>();

  it("counts open reports by pad, blocked pads and pads edited in the last day", async () => {
    serveJwks();
    const before = await counts();
    const reported = uniqueSlug();
    await report({ slug: reported, category: "spam" });
    await report({ slug: reported, category: "scam" });
    const blocked = uniqueSlug();
    await typeInto(blocked, "x");
    await admin(`pads/${blocked}/block`, { method: "POST", body: JSON.stringify({ category: "spam" }) });

    const after = await counts();
    expect(after.reported).toBe(before.reported + 1);
    expect(after.blocked).toBe(before.blocked + 1);
    expect(after.active).toBe(before.active + 1);

    await admin(`pads/${reported}/dismiss`, { method: "POST" });
    expect((await counts()).reported).toBe(before.reported);
  });

  it("answers counts as numbers only", async () => {
    serveJwks();
    const body = await counts();
    expect(Object.keys(body).sort()).toEqual(["active", "blocked", "reported"]);
    for (const value of Object.values(body)) expect(typeof value).toBe("number");
  });

  it("lists only blocked pads under the blocked filter, and keeps the search", async () => {
    serveJwks();
    const blocked = uniqueSlug();
    const live = uniqueSlug();
    await typeInto(blocked, "x");
    await typeInto(live, "y");
    await admin(`pads/${blocked}/block`, { method: "POST", body: JSON.stringify({ category: "other" }) });

    const hit = await list(`filter=blocked&q=${blocked}`);
    expect(hit.pads.map((p) => p.slug)).toEqual([blocked]);
    expect(hit.pads[0].status).toBe("blocked");
    expect((await list(`filter=blocked&q=${live}`)).pads).toEqual([]);
  });

  it("refuses counts without an assertion", async () => {
    expect((await admin("counts", {}, false)).status).toBe(401);
  });
  it("uses partial and covering indexes for blocked counts, blocked list and open reports", async () => {
    const plan = async (sql: string, ...binds: unknown[]) => {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...binds)
        .all<{ detail: string }>();
      return results.map((r) => r.detail).join(" | ");
    };
    expect(await plan("SELECT COUNT(*) FROM pads WHERE status = 'blocked'")).toContain(
      "pads_blocked",
    );
    expect(
      await plan("SELECT slug FROM pads WHERE status = 'blocked' ORDER BY last_edit DESC LIMIT 50"),
    ).toContain("pads_blocked");
    const reportPlan = await plan(
      "SELECT id, category, note, contact, created FROM reports WHERE slug = ? AND resolved_at IS NULL ORDER BY created DESC LIMIT 20",
      "demo",
    );
    expect(reportPlan).toContain("reports_open");
    expect(reportPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  });
});

describe("invariants in the source", () => {
  const sources = import.meta.glob("../worker/*.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;
  const migrations = import.meta.glob("../migrations/*.sql", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  it("never updates or deletes an actions row", () => {
    const all = [...Object.values(sources), ...Object.values(migrations)].join("\n");
    expect(all).not.toMatch(/UPDATE\s+actions/i);
    expect(all).not.toMatch(/DELETE\s+FROM\s+actions/i);
    expect(all).not.toMatch(/DROP\s+TABLE\s+actions/i);
  });

  it("never reads a request address or Cloudflare header in the report path", () => {
    expect(sources["../worker/moderation.ts"]).not.toMatch(/cf-connecting-ip|x-forwarded-for|request\.cf/i);
  });
});
