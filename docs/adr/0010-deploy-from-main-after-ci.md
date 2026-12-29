# ADR-0010: Deploy from main after CI, with manual D1 migrations

**Status:** accepted (2026-12-29)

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
  `wrangler deploy` step receives them; the build runs without them.
- D1 migrations are never applied by CI. Whoever merges a change that adds one
  applies it with `wrangler d1 migrations apply padline --remote` first.
  Durable Object migrations in `wrangler.jsonc` still ship with the deploy.

## Consequences

- The newest green commit on `main` is live within minutes; a red one publishes
  nothing. If a newer commit is red, an overtaken green one is not published.
- A merged migration that was not applied first reaches production before its
  schema. The PR that adds a migration must say so.
- The final check on `/api/health` proves only that a Worker answers on the
  domain. It does not identify the version or exercise D1.
- Forks run the same workflow without deploying.

## Rejected

- Cloudflare Workers Builds (connect the repository in the dashboard): simpler,
  but it deploys on every push whether or not the tests pass.
- Applying D1 migrations in CI: a merge could change the production database
  without the operator seeing it.
