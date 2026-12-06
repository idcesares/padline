# ADR-0006: Deploy from main after CI, with manual D1 migrations

**Status:** accepted (2026-12-06)

## Context

`padline.page` was published by hand with `npm run deploy` from a local
checkout of `main`. Merged pull requests could sit unpublished, and production
could drift from `main` without anyone noticing.

## Decision

- The `Verify` workflow gains a `deploy` job. It runs on pushes to `main` in
  `idcesares/padline` only, needs the `verify` job, and runs `npm run deploy`,
  so production gets exactly what a manual deploy would publish, and only after
  the tests, the build and the browser smoke suite pass.
- Deploys share one concurrency group and never cancel one in progress.
- The job authenticates with the repository secrets `CLOUDFLARE_API_TOKEN` and
  `CLOUDFLARE_ACCOUNT_ID`, then checks `/api/health` on `padline.page`.
- D1 migrations are never applied by CI. Whoever merges a change that adds one
  applies it with `wrangler d1 migrations apply padline --remote` first.
  Durable Object migrations in `wrangler.jsonc` still ship with the deploy, as
  they always did.

## Consequences

- Every green merge to `main` is live within minutes; a red one publishes
  nothing.
- A merged migration that was not applied first reaches production before its
  schema. The PR that adds a migration must say so.
- Forks run the same workflow without deploying.

## Rejected

- Cloudflare Workers Builds (connect the repository in the dashboard): simpler,
  but it deploys on every push whether or not the tests pass.
- Applying D1 migrations in CI: a merge could change the production database
  without the operator seeing it.
