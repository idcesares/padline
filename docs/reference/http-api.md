# HTTP and WebSocket reference

Everything a client can call. There is no REST API for pads: a pad is a WebSocket room.

## Pages

| Request | Response |
| --- | --- |
| `GET /` and any `GET /<path>` | The HTML shell (`index.html`). The client decides what the path means. |
| `GET /<slug>` from a known search, AI or link-preview crawler | A small generic HTML page with Open Graph tags, `og:image`, `noindex, nofollow`, and `X-Robots-Tag`. Never reads the pad. |
| `GET /about` from a known search, AI or link-preview crawler | A static HTML summary of `/about` with its own canonical URL so non-JS crawlers can index it directly. |
| `GET /assets/*` | Served by Cloudflare, not the Worker. A missing file is a plain 404. |
| Any request on `www.padline.page` or `padline.dcesares.dev` | `301` to the same path on `padline.page`. |

## HTTP

| Request | Response |
| --- | --- |
| `GET /api/health` | `200` `{"ok":true}` |
| `POST /api/report` | Files a report. Always `200` `{"ok":true}` for a well-formed body, whether or not the pad exists. |
| `/api/admin/*` | Operator API, see [Admin API](#admin-api). |
| `GET /admin` | The admin page (same shell, lazy chunk). Behind Cloudflare Access. |
| `GET /api/*` (anything else) | `404` `{"error":"not-found"}` |

### `POST /api/report`

JSON body, at most 4 KiB, no cookies and no IP address stored:

```json
{ "slug": "some-pad", "category": "spam", "note": "optional, 280 characters", "contact": "optional, 120" }
```

`category` is one of the fixed list in `shared/moderation.ts`. A malformed body is `400`; a slug with 50 open reports still answers `200`, and so does a reserved or invalid address (nothing is stored for it).

### Admin API

Every call needs a valid Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`); without one, or with `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` empty, the answer is `403`. `POST` also requires a same-origin `Origin`.

| Request | Response |
| --- | --- |
| `GET /api/admin/pads?filter=&q=` | `{ "pads": [...] }`. `filter` is `recent`, `largest`, `active`, `reported` or `blocked`. At most 50 rows. |
| `GET /api/admin/counts` | `{ reported, blocked, active }`: numbers only. `reported` is distinct slugs with an open report, `blocked` is pads with status `blocked`, `active` is pads edited in the last 24 hours. Feeds the tab badges. |
| `GET /api/admin/pads/<slug>` | `{ slug, pad, reports, excerpt }`; `excerpt` is `null` when the pad has no text or is blocked. |
| `POST /api/admin/pads/<slug>/clear` | Empties the document in the room, then logs the action. `409` `{"error":"blocked"}` if the pad is blocked; `404` `{"error":"not-found"}` if the index has never seen the slug. |
| `POST /api/admin/pads/<slug>/block` | Body `{ "category" }`. Deletes the document, closes sockets with `4404`, logs the action. Works on a slug the index has not seen. `409` `{"error":"blocked"}` if already blocked: the first category and date stay. |
| `POST /api/admin/pads/<slug>/dismiss` | Closes the open reports for the slug and logs the action. |
| `GET /api/admin/actions` | `{ "actions": [{ at, action, slug, category }] }`, newest first. |

A slug that is invalid or has a malformed percent-escape is `400` `{"error":"invalid-slug"}`.

If the room acted but the database write failed, the answer is `503` and the action stays in effect. Repeating a `block` then finishes the record using the original category and date. Of two overlapping block requests, only the first to record the block returns `200`. A duplicate returns `409`. A clear already performed by the room can finish after a block without changing the blocked index entry.

## Pad room

The party is `pad-room`; the room name is the slug. Both routes live under `/parties/pad-room/<slug>`.

### `GET /parties/pad-room/<slug>?op=status`

What a visitor may learn about a pad that was removed.

```json
{ "removed": null }
```

```json
{ "removed": { "at": 1767225600000, "category": "spam" } }
```

`at` is a Unix time in milliseconds; `category` may be `null`. The operator's reason is never returned. A pad that exists and is not blocked looks the same as one that does not exist.

Checks share the per-IP limit on WebSocket upgrades: past 60/min combined the answer is `429` (`Retry-After: 60`) before touching a room.

Any other `op`, or any method other than `GET`, returns `404` `{"error":"unknown-op"}` from the Worker before instantiating a room.

### WebSocket `/parties/pad-room/<slug>`

Speaks the Yjs sync and awareness binary protocol (`y-protocols`), plus `__YPS:`-prefixed custom string messages and a `"ping"` / `"pong"` hibernation auto-response. The shared text is the Y.Text named `text`.

Invalid or reserved slugs are closed with `4400` directly by the Worker before touching a room. Bursts past 60/min per IP, counting upgrades and status checks together, are answered with `429` (`Retry-After: 60`) before touching a room. Valid slugs are accepted by the room only if the pad is not blocked and the room has fewer than 50 connections.

For browser-to-room sync step 2 and update messages over 256 KiB, each binary part starts with three bytes giving the type (`4`), zero-based part number, and part count. The remaining bytes carry the original framed message in order. All parts except the last fill 256 KiB including the header. The assembled message fits within 1 MiB plus five framing bytes. A new connection always starts a fresh handshake.

#### Close codes

| Code | Reason string | Meaning |
| --- | --- | --- |
| `4400` | `invalid-slug` | The slug is invalid or reserved. |
| `4404` | `pad-removed` | The pad is blocked. Ask `?op=status` for the category and date. |
| `1013` | `pad-busy` | The room is at its connection cap. Retry later. |
| `1009` | `message-too-large` | An incoming message exceeded 256 KiB or the transfer exceeded its size limit. |
| `4001` | `restart-sync` | An incomplete or out-of-order transfer needs a new handshake. The browser reconnects automatically. |

#### Custom messages

Sent by the room as `__YPS:`-prefixed custom text messages (`shared/protocol.ts`):

| Message | When |
| --- | --- |
| `pad-full` | The document crossed 1 MiB, and to anyone who connects while it is over. |
| `pad-ok` | The document is back under the limit. |
| `pad-saved` | The room committed the document update to Durable Object storage. Kept for older clients. |
| `pad-saved:<fingerprint>` | Identifies the committed document revision. The fingerprint is a Base64url-encoded SHA-256 digest of the encoded Yjs snapshot (state vector and delete set). Sent after commit and during sync if a persisted revision exists. |

## Security headers

See [Configuration](configuration.md#headers).
