# ADR-0010: Deploy from main after CI, with manual D1 migrations

**Status:** accepted (2026-12-29), post-deploy checks amended (2026-12-30)

## Context

`padline.page` was published by hand with `npm run deploy` from a local
checkout of `main`. Merged pull requests could sit unpublished, and production
could drift from `main` without anyone noticing.

## Decision

- The `Verify` workflow gains a `deploy` job. It runs on pushes to `main` in
  `idcesares/padline` only, after the tests, the build and the browser smoke
  suite pass.
- Only the tip of `main` is published. A run whose commit has been overtaken
  skips the deploy, and a re-run of an old deploy job fails instead of
  publishing. Deploys share one concurrency group and never cancel one in
  progress.
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are secrets of the
  `production` environment, which accepts deployments from `main` only, so a
  workflow edited on another branch cannot read them. Only the
  `wrangler deploy` step and the step that asks Cloudflare for the active
  version receive them; the build runs without them.
- After publishing, the job makes two checks. It asks Cloudflare which version
  is active and fails unless it is the one just deployed, with all the traffic.
  Then it requests `/api/health` on `padline.page` and fails unless the answer
  is `{"ok":true}`, with one exception: a response that Cloudflare marks with
  `cf-mitigated: challenge` leaves a warning on the run and passes. Bot Fight
  Mode stays on, and the first deploy (2026-12-30) showed that it challenges
  GitHub's runners.
- D1 migrations are never applied by CI. Whoever merges a change that adds one
  applies it with `wrangler d1 migrations apply padline --remote` first.
  Durable Object migrations in `wrangler.jsonc` still ship with the deploy.

## Consequences

- The newest green commit on `main` is live within minutes; a red one publishes
  nothing. If a newer commit is red, an overtaken green one is not published.
- A merged migration that was not applied first reaches production before its
  schema. The PR that adds a migration must say so.
- A green deploy proves that the new version is active. It proves that
  `padline.page` answers only when the run has no challenge warning; with one,
  someone has to open `/api/health` from a browser. Neither check exercises D1.
- Forks run the same workflow without deploying.

## Rejected

- Cloudflare Workers Builds (connect the repository in the dashboard): simpler,
  but it deploys on every push whether or not the tests pass.
- Turning off Bot Fight Mode so the check always gets through: it would drop
  the zone's bot protection for the sake of one request per deploy. WAF custom
  rules cannot make an exception to it.
- Passing on any 403: a real block or a broken route would look like a
  successful deploy.
- Applying D1 migrations in CI: a merge could change the production database
  without the operator seeing it.
