# Configuration and limits

Exact values. For the reasons, see [ADR-0003](../adr/0003-pad-lifecycle-and-limits.md) and [ADR-0004](../adr/0004-cloudflare-native-delivery-and-tests.md).

## Limits

The base limits live in `shared/limits.ts`. The framing allowance is in `shared/sync-transfer.ts`.

| Limit | Value | Behavior past it |
| --- | --- | --- |
| Document state per pad (`MAX_DOC_BYTES`) | 1 MiB | Room stops saving and broadcasts `pad-full`. |
| Hard ceiling | 2 MiB | Room refuses edits (read-only). |
| Incoming WebSocket message (`MAX_MESSAGE_BYTES`) | 256 KiB | Browser splits larger sync replies and updates. The room closes oversized messages with `1009`. |
| Assembled sync transfer | 1 MiB plus 5 framing bytes | The editor stops syncing and offers recovery. |
| Live connections per pad (`MAX_CONNECTIONS`) | 50 | Extra connections close with `1013`. |
| Slug length | 1 to 64 | The address is invalid (`4400`). |

Slug rules and the reserved list are in `shared/slug.ts`.

## Cloudflare bindings

Defined in `wrangler.jsonc`.

| Binding | Type | Notes |
| --- | --- | --- |
| `PadRoom` | Durable Object (SQLite-backed) | One instance per slug, with WebSocket hibernation. |
| `ASSETS` | Static assets | `not_found_handling: "none"`; `run_worker_first` excludes `/assets/*` and static root files (`/favicon.svg`, `/apple-touch-icon.png`, `/og.png`, `/site.webmanifest`, `/robots.txt`, `/sitemap.xml`, `/llms.txt`, `/humans.txt`). |
| `DB` | D1 database `padline` | Pad index, reports and the action log ([ADR-0002](../adr/0002-lean-moderation.md)). Schema and partial indexes in `migrations/`. |
| `ROOM_CONNECT_LIMIT` | Workers Rate Limit | 60 WebSocket upgrades and `?op=status` checks combined / 60s per IP on `/parties/pad-room/*` (`429` with `Retry-After: 60`). Ephemeral edge counter; never stored. |

Worker types are generated from `wrangler.jsonc` into `worker-configuration.d.ts` via `npm run cf-typegen`.

| Variable | Default | Notes |
| --- | --- | --- |
| `ACCESS_TEAM_DOMAIN` | empty | Your Access team domain, for example `team.cloudflareaccess.com`. Not a secret. |
| `ACCESS_AUD` | empty | The Access application's AUD tag. Not a secret. |
| `ADMIN_DEV_BYPASS` | unset | Set to `1` in `.dev.vars` to open the admin page on `localhost` and `127.0.0.1` only. Ignored on any other host. |

With `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` empty, the admin surface answers `403` to everyone. There are no secrets.

Database scripts: `npm run db:migrate:local` applies `migrations/` to the local dev database. Remote: `npx wrangler d1 migrations apply padline --remote`.

## Migrations

| Tag | Change |
| --- | --- |
| `v1` | Adds `PadRoom` (SQLite-backed) |
| `v2` | Added `ModerationLedger` (later retired) |
| `v3` | Deletes `ModerationLedger` (`deleted_classes`) |

Applied migrations are append-only; never edit or reorder applied tags.

## Routes and exposure

`padline.page`, `www.padline.page` and `padline.dcesares.dev`, as custom domains. `www` and the alternate domain redirect (301) to `padline.page`. `workers_dev` and `preview_urls` are explicitly `false` so no `*.workers.dev` URL can bypass zone WAF rules or Cloudflare Access. Replace `routes` in a fork (or re-enable `workers_dev` if deploying without a custom domain).

## Observability

Workers observability is enabled in `wrangler.jsonc` with `redact_query_string: true` and invocation logs on, so query parameters (such as `/report?pad=...` or admin search terms) are never persisted in Worker logs.

## Headers

- Security headers on Worker responses: `x-content-type-options: nosniff`, `referrer-policy: no-referrer`.
- In production only: `strict-transport-security: max-age=31536000; includeSubDomains` and a Content Security Policy (`script-src 'self'`; styles and fonts from `self` only, the fonts being bundled from `@fontsource-variable`; `connect-src 'self'` plus `wss://<host>`; `frame-ancestors 'none'`).
- `/assets/*` bypasses the Worker, so `public/_headers` sets its cache and security headers.

## Public files

`public/favicon.svg`, `public/apple-touch-icon.png`, `public/og.png`, `public/site.webmanifest`, `public/robots.txt`, `public/sitemap.xml`, `public/llms.txt`, `public/humans.txt`.

## Free tier

Cloudflare's free-tier figures for Workers requests and Durable Objects change over time and have not been verified for this project. Check the official pages before launch.
