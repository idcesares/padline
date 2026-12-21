# Architecture

How Padline is built. For why, see the [ADRs](adr/); for exact names and codes, see the [reference](reference/).

## Overview

One Cloudflare Worker serves the static assets and a small HTTP surface, and routes WebSockets to one Durable Object per pad. The browser is a plain TypeScript app with no framework.

```mermaid
flowchart LR
    B["Browser<br/>CodeMirror + Yjs"] -->|"WebSocket"| W[Worker]
    W --> R["PadRoom<br/>(one Durable Object per slug)"]
    W --> A[Static assets]
    B <--> IDB[(IndexedDB)]
```

## Modules

| Path | Job |
| --- | --- |
| `shared/slug.ts` | Normalize and validate slugs, the reserved list, random slugs. Used by client and Worker. |
| `shared/limits.ts` | Every limit, close code and custom message, in one module. |
| `shared/protocol.ts` | Shared room wire frame types, custom message framing, keepalives, terminal close codes, and awareness timer helper. |
| `shared/sync-transfer.ts` | Splits large sync replies and updates in the browser and reassembles them per room socket. |
| `worker/index.ts` | Entry. Host redirect, `/parties` routing, `/api/health`, crawler previews, security headers, the HTML shell. |
| `worker/pad-room.ts` | `PadRoom`: connections, the Yjs document, persistence, limits, block enforcement, `?op=status`. |
| `worker/moderation.ts` | `/api/report` and the operator API under `/api/admin/*`: validation, D1 reads and writes, calls to the room. |
| `worker/access.ts` | Cloudflare Access JWT verification (RS256, isolate + edge-cached JWKS); fails closed. |
| `shared/moderation.ts` | Report categories, field limits, admin filters. |
| `migrations/` | D1 schema and indexes: `pads`, `reports`, `actions`. |
| `src/main.ts` | Router: loads the editor and admin on demand and disposes the previous view. Failed loads offer retry. |
| `src/route-loader.ts` | Prevents a delayed route load from mounting after navigation. |
| `src/landing.ts` | The landing page: address input, "Opens as ..." preview, random address, recent pads. |
| `src/editor.ts` | The pad, loaded on demand: CodeMirror, Yjs, presence, status, banners, menu, share dialog, print sheet. |
| `src/pad-session.ts` | Tracks connectivity, revision confirmation and size warnings for the visible pad. |
| `src/sync.ts` | Native browser Yjs WebSocket + BroadcastChannel provider with `"ping"`/`"pong"` hibernation keepalives and dead-socket recovery. |
| `src/preview.ts` | Markdown preview: the editor's Lezer parse rendered with DOM calls and `textContent` only, never as HTML. |
| `src/about.ts` | The static About page at `/about`. |
| `src/report.ts` | The public report form at `/report`. |
| `src/admin.ts`, `src/admin.css` | The moderation workspace at `/admin`, loaded with its own styles on demand. |
| `src/notice.ts` | Full-screen states: reserved or invalid address, busy, removed. |
| `src/prefs.ts` | Theme, language, identity and recent pads, in localStorage. |
| `src/i18n.ts` | Lazy locale loader and formatting helpers; `src/locales/en.ts` defines the keys and `src/locales/{pt,es,fr,de,it}.ts` are typed against it and loaded on demand ([ADR-0005](adr/0005-interface-languages.md)). |
| `src/style.css` | All styles, as design tokens plus components. |

## Flows

### Opening a pad

1. The Worker serves `index.html` for any page route (assets are served by Cloudflare directly, [ADR-0004](adr/0004-cloudflare-native-delivery-and-tests.md)).
2. `main.ts` normalizes the path into a slug. A reserved or invalid slug shows a notice; a path that differs from its normal form is rewritten in place.
3. `editor.ts` creates a `Y.Doc`, loads it from IndexedDB (`padline:<slug>`), mounts CodeMirror bound to the `text` Y.Text, and connects a `YProvider` to `/parties/pad-room/<slug>`.
4. The room validates the slug, checks for a block, checks the connection cap, then runs the standard Yjs sync handshake.

### Printing

CodeMirror only draws the lines in view, so the editor itself cannot be printed. On `beforeprint`, `editor.ts` fills `#printSheet` from the whole `Y.Text`: a `<pre>` of the raw text, or the rendered preview when Preview is on. Print CSS in `src/style.css` hides everything else on the editor screen and forces light colours; `afterprint` empties the sheet.

### Saving

The room persists the full document state synchronously to SQLite-backed Durable Object KV (`ctx.storage.kv` / `transactionSync`) under the `doc` key, debounced (1 second, at most every 5 seconds) and flushed immediately when a WebSocket closes so edits are not lost to hibernation or eviction. An untouched document performs zero storage writes, so a typo, status probe, or crawler creates nothing. WebSockets use Cloudflare's WebSocket Hibernation API with `"ping"`/`"pong"` auto-response and attachment-backed awareness cleanup across wake cycles.

After committing `doc`, the room broadcasts a confirmation containing a fingerprint of the persisted Yjs state vector and delete set. Every document update, including one from another tab, the room or IndexedDB, waits for a matching confirmation. An untouched pad needs no write. A full pad shows "Not synced". The room also sends its last persisted fingerprint alongside sync so a reconnect can confirm an edit that was already committed. The bare `pad-saved` notification remains available to older connected clients.

### Hitting the size limit

Document growth is checked synchronously on incoming updates as well as on save. Once the state exceeds 1 MB the room stops persisting `doc`, stores `docOverCap`, and broadcasts `pad-full`; every client shows a banner. Edits keep working in the warm room and in each device cache. When a later save fits again the room persists, clears the flag, and broadcasts `pad-ok`. Past twice the limit (2 MB) the room immediately becomes read-only to stop unbounded growth. See [ADR-0003](adr/0003-pad-lifecycle-and-limits.md).

### Offline

IndexedDB holds the document, so edits made offline are kept and merge on reconnect. The provider splits large updates and sync replies into messages of at most 256 KiB. The room applies only complete transfers. An interrupted transfer starts over from the next sync handshake ([ADR-0007](adr/0007-bounded-sync-transfers.md)).

### Blocking

A block is a record under the `blocked` key. The room refuses new connections to a blocked slug with close code `4404`, and the client then asks `?op=status` for the category and date to show a removed notice. Nothing outside the room decides whether a pad is blocked ([ADR-0002](adr/0002-lean-moderation.md)).

### Pad index and admin

After the first non-empty save the room writes one row to the D1 `pads` table (slug, size, created, last edit, edit count), then at most once a minute, with an alarm to flush the last change. The index never holds content. The admin page, behind Cloudflare Access, lists pads from D1 and asks the room for a short excerpt. Clear and block go to the room first; the Worker then writes the `actions` row and the report updates in one D1 batch. A visitor's report goes to `reports` and answers the same way whether or not the pad exists.

The batch guards against overlapping requests. A recorded block takes precedence over a delayed clear and only one block action is logged ([ADR-0008](adr/0008-record-overlapping-room-actions.md)).

The moderation workspace groups pad filters and search with the index, shows
reports above the live excerpt in the pad details, and gives the action log
its own panel. On wide screens the details stay beside the index and log. On
narrow screens selecting a pad brings its details into view. Use `/` for
search, the arrow keys to move within the index, and Esc to cancel a confirmation.
The admin screen in the design mockup shows the earlier layout.

## Storage

| Where | Key | Holds |
| --- | --- | --- |
| Durable Object storage | `doc` | Full Yjs state as one update |
| Durable Object storage | `docOverCap` | `true` while the pad is over the limit |
| Durable Object storage | `blocked` | `{ at, category }` when blocked |
| Durable Object storage | `lastIndexAt` | Unix time (ms) of the last D1 index write, preserving the 1-minute throttle across hibernation |
| IndexedDB (browser) | `padline:<slug>` | The local copy of a pad |
| localStorage (browser) | prefs keys | Theme, language, identity, recent pads |

## Security boundaries

- Pads are public. The boundary that matters is the room: it enforces slug validity, blocks, the connection cap, the message size and the document size.
- The Worker pre-validates slugs and public HTTP operations on `/parties/pad-room/*` before touching any Durable Object, so invalid addresses, reserved slugs, and `admin-*` probes never instantiate a room.
- `/admin` and `/api/admin/*` require a valid Access JWT checked in the Worker, and same-origin `Origin` on `POST`. With the Access variables empty they answer `403`.
- The Content Security Policy forbids inline scripts, and every script, style and font comes from the app's own origin: the fonts are bundled ([ADR-0009](adr/0009-first-party-assets-and-a-lean-editor.md)). HSTS and the CSP are set in production only.
- Pad content never appears in logs or in link previews: the preview for a crawler is generic.

## Tests

`npm test` runs a Workers-runtime suite against Durable Objects and D1 and a
`happy-dom` suite for client modules. The moderation tests cover a D1 batch
failure after a block and check that retrying repairs the index, resolves the
reports and adds one action.

`npm run test:browser` drives the built app in Chromium against an isolated
local Worker, Durable Objects and migrated D1. It covers offline editing and
reconnect across browser contexts, plus the report-to-block flow. The Worker
tests exercise Access JWT verification. The browser suite uses the localhost
admin bypass. See [Contributing](../CONTRIBUTING.md#browser-smoke-tests).
