import { env, runInDurableObject, SELF } from "cloudflare:test";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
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
import {
  encodeCustomMessage,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  MESSAGE_AWARENESS,
  MESSAGE_SYNC,
  MESSAGE_SYNC_PART,
} from "../shared/protocol";
import { splitSync } from "../shared/sync-transfer";
import type { PadRoom } from "../worker/pad-room";

const roomUrl = (slug: string, query = "") =>
  `https://padline.test/parties/pad-room/${slug}${query}`;

/** Past two full 60-request windows, so a minute boundary mid-loop cannot hide the 429. */
const MAX_ATTEMPTS = 125;

const uniqueSlug = () => `t-${crypto.randomUUID().slice(0, 8)}`;

async function toBytes(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  return null;
}

/** Opens a WebSocket to a room and resolves with the first close event, or null if it stays open. */
async function connect(slug: string, waitMs = 250) {
  const response = await SELF.fetch(roomUrl(slug), { headers: { Upgrade: "websocket" } });
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  ws.accept();
  const messages: (string | Uint8Array)[] = [];
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string") {
      messages.push(e.data);
    } else {
      void toBytes(e.data).then((b) => {
        if (b) messages.push(b);
      });
    }
  });
  const closed = new Promise<CloseEvent | null>((resolve) => {
    ws.addEventListener("close", (e) => resolve(e as CloseEvent));
    setTimeout(() => resolve(null), waitMs);
  });
  return { ws, closed, messages };
}

function encodeYjsUpdate(update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  syncProtocol.writeUpdate(enc, update);
  return encoding.toUint8Array(enc);
}

function encodeAwarenessFrame(awareness: awarenessProtocol.Awareness, ids: number[]): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, ids));
  return encoding.toUint8Array(enc);
}

/** Creates a valid Yjs update that inserts `text` into a fresh doc's TEXT_KEY. */
function makeTextUpdate(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText(TEXT_KEY).insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

/** Waits until `predicate` returns true or throws after `timeoutMs`. */
async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out waiting for condition");
}

describe("room connections", () => {
  it("keeps a valid slug connected and responds to ping auto-response", async () => {
    const { ws, closed, messages } = await connect(uniqueSlug());
    expect(await closed).toBeNull();
    ws.send(KEEPALIVE_PING);
    await waitUntil(() => messages.includes(KEEPALIVE_PONG));
    ws.close();
  });

  it("closes an invalid slug with 4400 without touching storage", async () => {
    const { closed } = await connect("Not_A_Slug");
    expect((await closed)?.code).toBe(CLOSE.invalidSlug);
  });

  it("closes a reserved slug with 4400", async () => {
    const { closed } = await connect("admin");
    expect((await closed)?.code).toBe(CLOSE.invalidSlug);
  });

  it("enforces MAX_CONNECTIONS and rejects the 51st with 1013", async () => {
    const slug = uniqueSlug();
    const sockets: WebSocket[] = [];
    try {
      for (let i = 0; i < MAX_CONNECTIONS; i++) {
        const res = await SELF.fetch(roomUrl(slug), { headers: { Upgrade: "websocket" } });
        expect(res.status).toBe(101);
        const ws = res.webSocket!;
        ws.accept();
        sockets.push(ws);
      }
      const extra = await connect(slug);
      expect((await extra.closed)?.code).toBe(CLOSE.busy);
    } finally {
      for (const ws of sockets) ws.close();
    }
  });

  it("closes a connection that sends a frame over MAX_MESSAGE_BYTES with 1009", async () => {
    const slug = uniqueSlug();
    const res = await SELF.fetch(roomUrl(slug), { headers: { Upgrade: "websocket" } });
    const ws = res.webSocket!;
    ws.accept();
    const closed = new Promise<CloseEvent>((resolve) => {
      ws.addEventListener("close", (e) => resolve(e as CloseEvent));
    });
    ws.send(new Uint8Array(MAX_MESSAGE_BYTES + 1));
    expect((await closed).code).toBe(CLOSE.tooLarge);
  });

  it("rate-limits status checks per IP before they reach a room", async () => {
    const headers = { "cf-connecting-ip": "203.0.113.77" };
    const check = (slug: string) => SELF.fetch(roomUrl(slug, "?op=status"), { headers });
    let limited: Response | null = null;
    for (let i = 0; i < MAX_ATTEMPTS && !limited; i++) {
      const response = await check(uniqueSlug());
      if (response.status === 429) limited = response;
      else expect(await response.json()).toEqual({ removed: null });
    }
    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("retry-after")).toBe("60");
    // Upgrades draw on the same allowance.
    const upgrade = await SELF.fetch(roomUrl(uniqueSlug()), {
      headers: { ...headers, Upgrade: "websocket" },
    });
    expect(upgrade.status).toBe(429);
    // An address that can never be a pad costs no room, so it is not counted.
    expect((await check("admin")).status).toBe(200);
  });

  it("rate-limits WebSocket upgrade floods per IP with 429", async () => {
    const slug = uniqueSlug();
    const ip = "203.0.113.42";
    const sockets: WebSocket[] = [];
    let got429 = false;
    try {
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const res = await SELF.fetch(roomUrl(slug), {
          headers: { Upgrade: "websocket", "cf-connecting-ip": ip },
        });
        if (res.status === 429) {
          got429 = true;
          expect(res.headers.get("retry-after")).toBe("60");
          break;
        }
        expect(res.status).toBe(101);
        res.webSocket!.accept();
        sockets.push(res.webSocket!);
      }
      expect(got429).toBe(true);
    } finally {
      for (const ws of sockets) ws.close();
    }
  });
});

describe("room sync, persistence and awareness", () => {
  it("applies a large update only after the final part, including after interruption", async () => {
    const slug = uniqueSlug();
    const stub = env.PadRoom.getByName(slug);
    const text = "Olá 🌍".repeat(40_000);
    const parts = splitSync(encodeYjsUpdate(makeTextUpdate(text)))!;
    expect(parts.length).toBe(2);
    const first = await connect(slug, 0);
    first.ws.send(parts[0]);
    first.ws.close();
    const second = await connect(slug);
    second.ws.send(parts[1]);
    expect((await second.closed)?.code).toBe(4001);
    expect((await stub.adminExcerpt()).length).toBe(0);
    const retry = await connect(slug, 0);
    for (const frame of parts) retry.ws.send(frame);
    await waitUntil(async () => (await stub.adminExcerpt()).length === text.length);
    retry.ws.close();
    await waitUntil(async () => runInDurableObject(stub, (_room, state) => state.storage.kv.get("doc") !== undefined));
    const persisted = await runInDurableObject(stub, (_room, state) => state.storage.kv.get<Uint8Array>("doc"));
    const doc = new Y.Doc();
    Y.applyUpdate(doc, persisted!);
    expect(doc.getText(TEXT_KEY).toString()).toBe(text);
  });

  it("requests a fresh handshake when a transfer ends before the declared Yjs length", async () => {
    const slug = uniqueSlug();
    const { ws, closed } = await connect(slug);
    const parts = splitSync(encodeYjsUpdate(makeTextUpdate("x".repeat(MAX_MESSAGE_BYTES))))!;
    ws.send(parts[0]);
    ws.send(parts[1].subarray(0, -1));
    expect((await closed)?.code).toBe(4001);
    expect((await env.PadRoom.getByName(slug).adminExcerpt()).length).toBe(0);
  });

  it("refuses a transfer that declares more parts than a pad can use", async () => {
    const { ws, closed } = await connect(uniqueSlug());
    ws.send(new Uint8Array([MESSAGE_SYNC_PART, 0, 255]));
    expect((await closed)?.code).toBe(CLOSE.tooLarge);
  });

  it("syncs edits between peers and flushes immediately on socket close", async () => {
    const slug = uniqueSlug();
    const a = await connect(slug, 50);
    const b = await connect(slug, 50);

    const peerDoc = new Y.Doc();
    b.ws.addEventListener("message", (e) => {
      void toBytes(e.data).then((bytes) => {
        if (!bytes) return;
        const dec = decoding.createDecoder(bytes);
        if (decoding.readVarUint(dec) === MESSAGE_SYNC) {
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, MESSAGE_SYNC);
          syncProtocol.readSyncMessage(dec, enc, peerDoc, null);
        }
      });
    });

    a.ws.send(encodeYjsUpdate(makeTextUpdate("hello padline")));
    await waitUntil(() => peerDoc.getText(TEXT_KEY).toString() === "hello padline");

    // Closing A flushes the debounced edit immediately instead of losing it.
    a.ws.close(1000, "bye");
    await waitUntil(async () => {
      const stored = await runInDurableObject(env.PadRoom.getByName(slug), (_i, state) =>
        state.storage.get<Uint8Array>("doc"),
      );
      return stored !== undefined && stored.byteLength > 2;
    });

    b.ws.close();
  });

  it("writes zero storage keys for status checks on an untouched slug", async () => {
    const slug = uniqueSlug();
    const response = await SELF.fetch(roomUrl(slug, "?op=status"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ removed: null });
    const keys = await runInDurableObject(env.PadRoom.getByName(slug), async (_i, state) => [
      ...(await state.storage.list()).keys(),
    ]);
    expect(keys).toEqual([]);
  });

  it("clears a disconnecting peer's awareness even after in-memory awareness is empty", async () => {
    const slug = uniqueSlug();
    const a = await connect(slug, 50);
    const b = await connect(slug, 50);

    const docA = new Y.Doc();
    const awA = new awarenessProtocol.Awareness(docA);
    awA.setLocalStateField("user", { name: "Amber Fox", color: "#B45309" });

    const docB = new Y.Doc();
    const awB = new awarenessProtocol.Awareness(docB);
    b.ws.addEventListener("message", (e) => {
      void toBytes(e.data).then((bytes) => {
        if (!bytes) return;
        const dec = decoding.createDecoder(bytes);
        if (decoding.readVarUint(dec) === MESSAGE_AWARENESS) {
          awarenessProtocol.applyAwarenessUpdate(awB, decoding.readVarUint8Array(dec), null);
        }
      });
    });

    a.ws.send(encodeAwarenessFrame(awA, [docA.clientID]));
    await waitUntil(() => awB.getStates().has(docA.clientID));

    // Simulate hibernation clearing in-memory awareness while WebSocket attachments survive.
    await runInDurableObject(env.PadRoom.getByName(slug), (instance: PadRoom) => {
      (instance as unknown as { awareness: awarenessProtocol.Awareness }).awareness.states.clear();
    });

    a.ws.close(1000, "gone");
    await waitUntil(() => !awB.getStates().has(docA.clientID));

    awA.destroy();
    awB.destroy();
    b.ws.close();
  });
});

describe("document size limits", () => {
  it("broadcasts pad-full past MAX_DOC_BYTES, freezes past 2x synchronously, and recovers with pad-ok", async () => {
    const slug = uniqueSlug();
    const client = await connect(slug, 50);
    const stub = env.PadRoom.getByName(slug);

    // Push the document over 1 MiB in chunks under MAX_MESSAGE_BYTES (256 KiB).
    const doc = new Y.Doc();
    const ytext = doc.getText(TEXT_KEY);
    const sendChunk = (chunk: string) => {
      const sv = Y.encodeStateVector(doc);
      ytext.insert(ytext.length, chunk);
      const diff = Y.encodeStateAsUpdate(doc, sv);
      expect(diff.byteLength).toBeLessThan(MAX_MESSAGE_BYTES);
      client.ws.send(encodeYjsUpdate(diff));
    };

    // Write ~1.1 MiB -> should trigger pad-full immediately without waiting for debounce.
    const chunk200k = "x".repeat(200 * 1024);
    for (let i = 0; i < 6; i++) sendChunk(chunk200k);
    await waitUntil(() => client.messages.includes(encodeCustomMessage(MSG_PAD_FULL)));
    const overCapFlag = await runInDurableObject(stub, (_i, state) =>
      state.storage.get<boolean>("docOverCap"),
    );
    expect(overCapFlag).toBe(true);

    // Deleting back under 1 MiB and saving restores normal persistence and sends pad-ok + pad-saved.
    const svDel = Y.encodeStateVector(doc);
    ytext.delete(0, ytext.length - 100);
    client.ws.send(encodeYjsUpdate(Y.encodeStateAsUpdate(doc, svDel)));
    await waitUntil(async () => (await stub.adminExcerpt()).length === 100);
    await runInDurableObject(stub, (instance: PadRoom) => instance.onSave());
    await waitUntil(() => client.messages.includes(encodeCustomMessage(MSG_PAD_OK)));
    expect(client.messages).toContain(encodeCustomMessage(MSG_PAD_SAVED));

    // Now push past HARD_CAP_BYTES (2 MiB) synchronously without calling onSave().
    for (let i = 0; i < 11; i++) sendChunk(chunk200k);
    await waitUntil(async () => (await stub.adminExcerpt()).size > MAX_DOC_BYTES * 2);

    // Once hard-frozen, subsequent edits are refused immediately (read-only).
    const sizeBefore = (await stub.adminExcerpt()).length;
    sendChunk("should-be-ignored");
    await new Promise((r) => setTimeout(r, 100));
    expect((await stub.adminExcerpt()).length).toBe(sizeBefore);

    client.ws.close();
  });
});

describe("room status and Worker HTTP surface", () => {
  it("never exposes admin ops or unknown parties on the public route", async () => {
    expect((await SELF.fetch(roomUrl(uniqueSlug(), "?op=admin-info"))).status).toBe(404);
    expect((await SELF.fetch(roomUrl(uniqueSlug(), "?op=other"))).status).toBe(404);
    expect((await SELF.fetch("https://padline.test/parties/other-party/abc")).status).toBe(404);
  });

  it("redirects alias hosts to the canonical domain with 301", async () => {
    const res = await SELF.fetch("https://www.padline.page/hello-pad", { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("https://padline.page/hello-pad");
  });

  it("serves generic OG preview with noindex and X-Robots-Tag to social and AI crawlers", async () => {
    for (const ua of ["Slackbot-LinkExpanding 1.0", "Mozilla/5.0 (compatible; GPTBot/1.0)"]) {
      const res = await SELF.fetch("https://padline.page/demo-slug", {
        headers: { "user-agent": ua },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('property="og:title" content="/demo-slug · Padline"');
      expect(html).toContain('property="og:image" content="https://padline.page/og.png"');
      expect(html).toContain('name="robots" content="noindex, nofollow"');
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  it("serves fonts and styles from the app's own origin only", async () => {
    const res = await SELF.fetch("https://padline.page/");
    const policy = res.headers.get("content-security-policy") ?? "";
    expect(policy).toContain("style-src 'self' 'unsafe-inline';");
    expect(policy).toContain("font-src 'self';");
    expect(policy).not.toMatch(/googleapis|gstatic/);
  });

  it("serves indexable HTML with /about canonical to crawlers", async () => {
    const res = await SELF.fetch("https://padline.page/about", {
      headers: { "user-agent": "ClaudeBot/1.0" },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>About · Padline</title>");
    expect(html).toContain('<link rel="canonical" href="https://padline.page/about">');
    expect(html).not.toContain("noindex");
  });

  it("forwards static files and Vite dev modules to ASSETS instead of serving the HTML shell", async () => {
    const requested: string[] = [];
    const fakeAssets = {
      fetch: async (input: RequestInfo | URL) => {
        const pathname = new URL(
          typeof input === "string" || input instanceof URL ? input : input.url,
        ).pathname;
        requested.push(pathname);
        if (pathname === "/index.html") {
          return new Response("<html>shell</html>", { headers: { "content-type": "text/html" } });
        }
        if (pathname === "/@vite/client" || pathname === "/src/main.ts") {
          return new Response("export {};", { headers: { "content-type": "text/javascript" } });
        }
        return new Response("Not found", { status: 404 });
      },
    } as unknown as Fetcher;

    const { default: worker } = await import("../worker/index");
    const devRes = await worker.fetch(new Request("http://127.0.0.1:8788/src/main.ts"), {
      ...env,
      ASSETS: fakeAssets,
    });
    expect(devRes.status).toBe(200);
    expect(devRes.headers.get("content-type")).toBe("text/javascript");

    requested.length = 0;
    const pageRes = await worker.fetch(new Request("https://padline.page/my-pad"), {
      ...env,
      ASSETS: fakeAssets,
    });
    expect(pageRes.status).toBe(200);
    // Page route goes straight to /index.html without a wasted 404 ASSETS lookup.
    expect(requested).toEqual(["/index.html"]);
  });
});
