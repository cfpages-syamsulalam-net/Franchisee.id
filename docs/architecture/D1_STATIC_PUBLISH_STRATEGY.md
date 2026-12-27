# D1 Static Publish Strategy

Last updated: 2026-06-19 21:21 (Asia/Jakarta)

## Problem

D1 is the source of truth for franchise listings, but public franchise detail pages are static HTML for SEO. A D1 write does not automatically rebuild Cloudflare Pages. We need a publish strategy that keeps pages fresh without wasting Cloudflare Pages builds.

## External Constraints

- GitHub Actions scheduled workflows can run as often as every 5 minutes, but scheduled jobs can be delayed or dropped during high-load periods. Avoid scheduling at the exact start of the hour. Source: GitHub Actions schedule docs, <https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule>.
- Scheduled workflows run on the default branch. Source: GitHub Actions schedule docs, <https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule>.
- GitHub Actions is free for standard GitHub-hosted runners in public repositories. Private repositories receive included monthly minutes by plan; GitHub Free currently lists 2,000 minutes per month. Source: GitHub Actions billing docs, <https://docs.github.com/en/billing/concepts/product-billing/github-actions>.
- Cloudflare Pages build quota must be treated as scarce on the current plan. Do not trigger a Pages build for every D1 edit.
- Cloudflare Pages Deploy Hook mode depends on the Pages project build settings. The project must run a build command (`pnpm run build` preferred, or `pnpm run build:astro`) and output `dist`; otherwise Pages skips dependency installation and npm-backed Functions imports fail during bundling.
- If GitHub Actions commits generated files back to the default branch, the connected Cloudflare Pages Git integration can treat that commit as a normal repository push and trigger a Cloudflare Pages build. Content polling workflows must not commit generated output unless that build trigger is intentional.

## Strategy Options

| Strategy | Freshness | Cloudflare Pages build usage | GitHub Actions usage | Complexity | Main Risk |
| --- | --- | --- | --- | --- | --- |
| Twice-daily scheduled publish | Up to about 12 hours stale | Very low; at most 2 content builds/day if dirty | Very low or none | Low | Too slow for franchisor self-service edits |
| GitHub Actions polling every 30 minutes, Cloudflare builds via Deploy Hook | Usually 0-30 minutes stale | Only when dirty, and capped by our own guardrails | Low checker cost | Medium | Still consumes Cloudflare build quota when dirty |
| GitHub Actions polling every 30 minutes, GitHub builds and deploys `dist/` directly | Usually 0-30 minutes stale | Avoids Cloudflare build quota for content publishes | Moderate; install/build/deploy only when dirty | Medium-high | More secrets and deployment logic in GitHub Actions |
| GitHub Actions polling every 15 minutes, GitHub builds and deploys `dist/` directly | Usually 0-15 minutes stale | Avoids Cloudflare build quota for content publishes | Higher; twice as many checks as 30-minute polling | Medium-high | Can waste private-repo Actions minutes and create operational noise |
| GitHub Actions builds, commits generated output, then pushes | Depends on schedule | Can accidentally trigger a Cloudflare Git build after every generated commit | Moderate | Medium | Double work: GitHub builds/commits, then Cloudflare builds again |
| Immediate per-write deploy hook | Fastest | Worst; one build per edit burst unless heavily throttled | Low | Medium | Too easy to burn build quota |

## Recommendation

Use a staged hybrid that balances both free tiers:

1. Keep the twice-daily strategy as the safe baseline until the rebuild queue exists.
2. Implement a D1-backed dirty queue: `site_rebuild_requests` plus `site_publish_state`.
3. Move to **GitHub Actions polling every 30 minutes** after the queue is stable.
4. Use **GitHub Actions as the checker and scheduler**:
   - GitHub Action checks D1.
   - If nothing is dirty, the workflow exits quickly.
   - If dirty, it decides whether a publish is allowed based on daily cap, minimum interval, and concurrency.
5. Use **Cloudflare Pages Deploy Hook as the first publish mode**:
   - This uses Cloudflare Pages build quota only when D1 has pending public-page changes.
   - GitHub Actions usage stays low because it mostly performs quick checks.
   - Start with a conservative content build cap, such as 8-12 Cloudflare content publishes per day for `franchisee.id`.
6. Keep **GitHub direct `dist/` deploy** as the fallback/upgrade mode:
   - Use this if Cloudflare Pages build quota becomes the bottleneck.
   - In that mode, GitHub runs `pnpm install`, `pnpm run build:astro`, then deploys `dist/` with Wrangler.
   - This shifts content build cost from Cloudflare Pages builds to GitHub Actions minutes.
7. Do not let the poller commit generated `dist/`, root HTML, snapshot JSON, or manifests back to `main`; that can trigger an extra Cloudflare Git build and waste both systems.
8. Keep normal code pushes on the existing Cloudflare Pages Git integration unless we later decide to consolidate all deploys through GitHub.
9. Keep an admin-only manual publish for urgent edits.

Do not start with 15-minute polling. It is attractive, but it doubles the polling volume. Use 30 minutes first, observe real edit frequency, build time, and monthly Actions usage, then lower to 15 minutes only if freshness becomes a real business problem.

## Proposed 30-Minute Flow

1. Any public-page-affecting D1 mutation writes or upserts a pending `site_rebuild_requests` row scoped by:
   - `site_id`
   - `franchise_id`
   - `reason`
   - `status = 'pending'`
   - `created_at`
2. The same mutation updates `site_publish_state` for that `site_id`:
   - `dirty_since`
   - `last_change_at`
   - `pending_count`
3. GitHub Actions scheduled workflow runs every 30 minutes, ideally off the top of the hour, for example minute 7 and 37.
4. The workflow queries D1 for pending work for `site_franchisee_id`.
5. If there are no pending requests, it exits successfully without installing dependencies or building.
6. If pending requests exist, it checks guardrails:
   - last successful publish is older than the minimum publish interval
   - daily publish count is below the configured maximum
   - no other publish workflow is already running
7. If allowed, first publish mode calls the Cloudflare Pages Deploy Hook. Cloudflare then runs the configured Pages build command, including `pnpm run build:astro`.
8. If Cloudflare Pages build quota becomes constrained, switch publish mode to GitHub direct deploy: install dependencies, run `pnpm run build:astro`, then deploy `dist/` with Wrangler.
9. After deploy success, the workflow marks relevant requests as `deployed` and updates `site_publish_state.last_published_at`.
10. After deploy failure, requests remain pending or move to `failed_retryable` so the next run can retry.

## GitHub Commit/Push Rule

The polling workflow must not commit generated output back to the repository.

Bad pattern for this project:

1. GitHub Actions detects dirty D1.
2. GitHub Actions runs the build.
3. GitHub Actions commits generated HTML/JSON to `main`.
4. Cloudflare Pages sees the commit and runs another Git-triggered build.

That can spend both GitHub Actions minutes and Cloudflare Pages build quota for the same content update. It also adds generated-file churn to git history.

Good patterns:

- GitHub checks D1, then calls a Cloudflare Pages Deploy Hook when dirty.
- GitHub checks D1, builds `dist/`, then uses `wrangler pages deploy dist` without committing generated output.
- Normal developer code pushes still trigger Cloudflare's Git-connected build.

## Guardrails

- Use GitHub Actions `concurrency` so only one publish workflow runs per site at a time.
- Add a daily max Cloudflare content publish count, starting around 8-12/day for `franchisee.id`.
- Add a minimum interval between successful content publishes, starting at 30 minutes.
- Add `workflow_dispatch` for manual admin publishing.
- Do not compare full database exports on every poll. Use the D1 dirty queue as the primary signal.
- For manual SQL changes outside the app, require an admin "mark site dirty" command or a manual workflow dispatch.
- Keep all site-specific state scoped by `site_id` because the shared D1 serves multiple network domains.
- Track publish mode per site: `cloudflare_deploy_hook` first, `github_direct_deploy` if Cloudflare build quota becomes constrained.

## Why This Beats Twice Daily After Launch

Twice daily is excellent while the system is still being built because it is predictable and cheap. After franchisor self-service editing goes live, 12-hour freshness can feel broken: a franchisor may edit a phone number, price, description, or social link and expect the public page to update the same day.

The 30-minute GitHub polling strategy gives a better product experience while still avoiding per-edit builds. Multiple edits inside one 30-minute window collapse into one publish.

## Why Not Pure Immediate Publishing

Immediate publishing is technically simpler to explain but worse operationally. A franchisor editing five fields could cause five publish attempts unless every mutation path is carefully throttled. The queue-plus-polling model makes batching the default behavior.

## Working Decision

Adopt this as the target direction:

- Short term: twice-daily scheduled publishing remains acceptable.
- Near term: implement D1 dirty queue and GitHub Actions 30-minute polling.
- Preferred first content publish mode: GitHub Actions polls and calls the Cloudflare Pages Deploy Hook only when D1 is dirty and guardrails allow a publish.
- Fallback/upgrade content publish mode: GitHub builds Astro and deploys `dist/` directly to Cloudflare Pages when Cloudflare build quota needs stronger protection.
- Never commit generated publish output from the poller to the default branch unless intentionally accepting a Cloudflare Git-triggered build.
- Revisit 15-minute polling only after measuring actual edit frequency and Actions usage.

## Implementation Status

Implemented on 2026-06-18, redesigned 2026-12-26 around durable attempts and verified receipts:

- `migrations/0003_site_publish_queue.sql` creates `site_rebuild_requests` and `site_publish_state`.
- `migrations/0048_site_publish_attempts.sql` (additive) adds `site_publish_attempts`, one active attempt per site, guarded transitions, budget reservation, queue-row advancement/finalization/release, and exact `pending_count`/`queued_count` reconciliation.
- `functions/_site-publish-queue.js` provides `siteRebuildStatements()`. It writes the queue row and reconciles `site_publish_state` from indexed rows (including `queued_count`); it coalesces only `pending`/`failed_retryable` rows and never mutates a `queued` snapshot. It accepts `guardSql`/`guardParams` so a review decision can enqueue only when its winning conditional update exists.
- `/form-submit` brand and claim submissions do not queue a build while pending; they queue only after approval. Profile owner edits, dashboard list-edit approvals, claim approvals, Premium publications and media uploads use the same producer.
- `scripts/d1-static-publish-poller.mjs` and `.github/workflows/d1-static-publish.yaml` implement the six phases:
  1. **Poll**: reads one allowlisted `site_publish_state` row and a bounded queue read (`site_rebuild_requests`, column `error_message`). Missing state, unknown mode/site, malformed counts, disabled flag, daily cap or interval gate means no dispatch; configuration errors are reported separately from an idle poll. `FORCE_PUBLISH` bypasses only the interval gate. Daily date/count are UTC.
  2. **Claim**: one guarded insert claims a bounded oldest set of text ids ordered by `created_at,id` (snapshot digest includes status/created_at/metadata). A queued-rows-without-active-attempt state becomes an `unconfirmed` `recovery` attempt and is never auto-retried.
  3. **Reserve and dispatch once**: `reserve` (claimed → reserved) atomically records `reserved_at`/`reservation_date` and increments the daily count and last-trigger timestamp. Only the matching attempt can dispatch. Hook mode requires `DEPLOY_HOOK_URL` and a valid JSON acknowledgement (`success: true`, optional `result.id`). Direct mode requires no hook URL and reserves before build/seal/upload.
  4. **Hook outcomes**: 4xx (except 408/425/429) is a confirmed provider refusal — the attempt and its queued rows go to `failed_retryable` with sanitized `error_message` and the budget unit stays used. 5xx, 429, network failure, redirects, or an invalid acknowledgement leave the attempt `dispatched` as an unknown outcome with a sanitized note and are never retried by age. There is no blind re-dispatch.
  5. **Verify**: the poller fetches the production `/publish-receipt.json`, checks schema/attempt/site/mode/target ref/snapshot digest/source revision/routes/removed routes and every artifact sha256/size, and checks removed routes return 404/410. Hook acceptance alone never reports live. Direct mode seals a deterministic receipt and verifies the staged distribution before upload and the production receipt afterwards.
  6. **Finalize/recover**: only the exact site, `queued` status, attempt and matching row set may advance to `deployed` with `deployed_at`; confirmed failures set `failed_at` and sanitized `error_message`. Reconciliation runs on every `run` (including zero-work runs with an unfinished attempt): claimed attempts with an intact snapshot can continue, reserved-before-dispatch attempts are released, `dispatched` waits for proof, `unconfirmed` requires operator reconciliation. State `pending_count`, `queued_count`, `dirty_since` and `last_published_at` are recomputed from indexed rows.
- Every workflow step has a timeout, the poller passes a validated `--attempt-id` between steps, and the hook call happens inside the poller (redirects rejected, deadline enforced) instead of an unverified `curl`.
- Direct mode runs `prepare-receipt` after the build and before `seal-dist`. `prepare-receipt` derives the expected public listing routes and removed/renamed routes from D1 plus the claimed attempt snapshot, verifies every expected route artifact exists (and every removed route is absent) in `dist/`, and writes `dist/publish-receipt.json`. `seal-dist` refuses to seal without that real template; it no longer self-signs a template from whatever files happened to exist. Hook-mode builds now bind their dispatched attempt through `scripts/host-publish-build.mjs` as described in "Part 2a changes" below; a hook deployment is still never reported live without a verified production receipt.
- `scripts/test-d1-static-publish-poller.mjs` is the executable contract test: it applies the supplied `live-schema.sql` baseline plus additive migrations, separately replays `migrations/` and compares schema objects (excluding `d1_migrations`), then runs both sites/modes, text-id ordering, recovery, two pollers, UTC rollover, cap/interval, 4xx vs unknown outcomes, receipt mismatch, failed staging and CLI entry. `scripts/check-site-publish-queue.ts` runs the producer statements against the same baseline.

### Part 2a changes (2026-12-26)

- `migrations/0050`/`0054` add private declaration evidence and capture the home-site legacy pending cohort in `legacy_declaration_holds`; public reads exclude held listings lacking declarations. `0051`/`0055` add private visitor reports, admin moderation holds and `operation_token` write binding; `0052`/`0057` add the immutable one-time legacy queue settlement ledger/trigger tightened to the exact July/August 2026 cohort dates; `0053` adds nullable `site_publish_attempts.source_revision`; `0056` adds `listing_contacts` snapshot table for declared self-submissions.
- Legacy queue: `scripts/settle-legacy-queue.mjs plan`, `apply --digest <64 lowercase hex>`, `readback` is the controlled release sequence. It accepts only the exact home-site 35-row 2026 queued cohort (34 `proposal_media_migration` created `2026-07-03` + 1 `dashboard_listing_edit` created `2026-07-06`, all `queued_at`/`updated_at` on `2026-08-14`, null/object metadata, no deployed/failed evidence, no active/historical attempt binding), hashes a canonical sorted snapshot, refuses digest mismatch before mutation, cancels exactly those rows in one guarded ledger-trigger transaction, queues one deterministic `legacy_full_refresh` pending request, leaves the November work and sibling site byte-identical, and is a verified no-op after success. `readback` queries the 35 ledger IDs in chunks (no 200-row limit), permits `legacy_full_refresh` lifecycle transitions (`pending`/`queued`/`deployed` with `deployed_at`/`failed_retryable`), and checks state counters against actual work even after later unrelated queue rows. Poller `run` refuses the unsettled exact July/August cohort before the orphan-insert path (`legacy_queue_settlement_required`) while keeping the ordinary orphan path for unrelated queued work. Existing recovery attempts require private operator reconciliation and are never deleted or auto-retried.
- Hook delivery producer/verifier: the poller pins the full production SHA on claim and reads the stored `source_revision` for later verification; receipt preparation/sealing allow only `(direct,reserved)` and `(hook,dispatched)`. `package.json` release build runs `scripts/host-publish-build.mjs` after the two release gates (`pnpm run build` / `pnpm run build:astro` -> `auth:status:check && resolver:parity:check && node scripts/host-publish-build.mjs`; direct deploy uses `build:astro:site`). `classifyHostBuild` distinguishes known previews from incomplete `CF_PAGES=1` production identity (missing project/branch/commit SHA fails closed). In a production Pages build (both hook and ordinary no-context branches) the wrapper moves any existing `dist/` by same-filesystem `fs.renameSync` to a private sibling backup directory before building (leaving the original untouched if backup fails; restoring on build/prepare/seal failure; preserving backup and logging `recovery_path` if restore fails). In hook mode it captures the single matching dispatched home hook attempt, snapshot digest/ref and exact queued set before the fresh D1 export, creates a private `0o700` staging directory bound to the attempt, passes `PUBLISH_EXPORT_STAGING_FILE` only inside the build (`scripts/build-d1-franchise-pages.ts`), and removes staging in `finally` on every path. Both `scripts/build-d1-franchise-pages.ts` and `scripts/d1-static-publish-poller.mjs` use the shared bounded streaming reader `scripts/d1-public-export.mjs` (`50 MiB` ceiling, `LIMIT 5001` overflow probe, truncation check for public exports; `2 MiB` streaming ceiling retained for ordinary queue/state reads). The shared finite aggregate distribution limit (`MAX_TOTAL_BYTES`) is `384 MiB` (sized for the complete post-copy 602-listing fixture while rejecting 1 byte over budget and preserving per-file `50 MiB`, stream, concurrency, and deadline limits). Before writing any receipt (in both hook mode and direct mode), `prepareReceiptForAttempt` verifies the fresh D1 set and row digests match the staged export 1:1, runs `scripts/render-expected-distribution.ts` using the exact same `renderListingPage` and `renderDetailPage` functions used by Astro, stores expected route + SHA-256 pairs outside `dist/`, and compares the final post-copy, post-sitemap directory and every per-slug detail HTML byte-for-byte via `normalizeAstroWrapper` (no stripping of text, prices, links, or markup). It rejects missing, extra, or removed routes, rechecks the captured attempt and exact queued set, and then atomically writes and seals `dist/publish-receipt.json` last. Verification maps HTML files to served routes on `PUBLISH_BASE_URL`, limits streamed decoded bytes before buffering (including receipt fetch and absent `content-length` headers), checks exact bytes/hashes, rejects redirects/soft-404/stale pages, requires 404/410 for removed routes, bounds concurrency/bytes/time and never downgrades to a hook 2xx. A dispatched attempt whose receipt is not yet confirmed is retried for verification only on later polls; unknown dispatch is never re-sent. The workflow hook finalize step that swallowed errors was removed and `skip_reason`/`verification_status`/`verification_error` are written to GitHub output. Direct mode passes `PUBLISH_EXPORT_STAGING_FILE` / `--export-file` and cleans `.publish-export-stage` with `if: always()`.
- Tests: `scripts/check-hook-publication.ts` (host context capture, ordinary build, hook A publish/finalize, tampered visible name/price with intact stamps, rename-based backup/rollback of previous `dist/` including failed backup and failed restore with preserved `recovery_path`, staging cleanup, overlapping poll, direct mode, 602-row >2 MiB public export sealed and served-byte verified under `384 MiB` with exact `384 MiB + 1` byte rejection before reading/sealing, 5,001-row overflow probe, over-limit stream cancellation, hide/remove A, publish B, writes during build, and three full gated offline `pnpm run build:astro` cycles carrying A, B, and removal of A from a synthetic stale snapshot with fake D1 active from before capture and an empty private profile directory), `check-legacy-settlement.ts` (plan/apply/readback/refusals/rollback/lost ack/poll interlock), `test-d1-static-publish-poller.mjs` and the remaining part 2a `check-*` scripts.
- Pause/rollback: keep the schedule paused during transition (`site_publish_state.is_enabled = 0`), stop new deployments, restore the last known good application commit and built `dist/` through the normal release path. Keep declaration evidence, reports, moderation holds, the settlement ledger and unresolved attempts intact; do not reopen settled legacy queued rows or re-dispatch an uncertain hook. After rollback keep consent, hold and moderation filters enforced or pause affected writes until compatible code is back.
- `scripts/check-auth-status.ts` runs against local `migrations/` and reports `UNVERIFIED` (nonzero outside a Cloudflare Pages build sandbox) if `node:sqlite` or migrations are missing; `scripts/check-clerk-resolver-parity.mjs` reports `UNVERIFIED` (exit 2 outside `CF_PAGES=1`) when no sibling checkout exists instead of exiting 0.
- `package.json` exposes `pnpm run publish:d1:poll` for local poller execution when the required environment variables are present, `pnpm run build:astro` as the release-gated build (runs `auth:status:check` and `resolver:parity:check`), and `pnpm run build:astro:site` as the deploy-path site build (astro sync/build/copy/sitemap only, no release gates). The direct-deploy workflow calls `build:astro:site` so GitHub Actions Node 20 without `node:sqlite` or a sibling checkout can build and verify; the release gates stay loud outside the deploy build. `scripts/check-deploy-build-path.ts` verifies this separation.
- `wrangler.toml` declares `pages_build_output_dir = "dist"` and must not include `account_id`.
- The Pages build runs `pnpm run build`; the D1 static builder uses the Cloudflare D1 HTTP API when `CLOUDFLARE_API_TOKEN` is present (strict envelope validation, shared public visibility predicate, staged atomic promotion with rollback). The Pages build output is hybrid: `astro build` writes D1-backed pages first, then `scripts/copy-legacy-static.mjs` copies legacy static files without overwriting Astro output.

Unknown-outcome handling and owner check:

- A `dispatched` attempt without a matching production receipt is unknown. Do not reset it, do not dispatch again by age, and do not mark it live. Use the operator runbook below.
- `mark-failed` only releases `claimed` or `reserved` attempts (work definitely not dispatched). It refuses `dispatched`/`unconfirmed`.
- The poller's configured identity is checked against the repository, site id, Pages project, Cloudflare account/database ids, target ref (must equal the allowlisted production branch `main`), hook URL (when required) and full source revision before any D1 read/write.

Safe recovery for existing stuck rows (operator, after authorization; do not run automatically):

1. Pause dispatch for the site (`is_enabled = 0`) and prevent concurrent manual runs. Snapshot the exact stuck ids, status, timestamps, reason, metadata and publication targets; stop on drift.
2. Match each queued row to provider activity and the served version/removal. Finalize only proven deliveries with their real delivery time; hold ambiguous outcomes; move only confirmed failed or never-dispatched rows to `failed_retryable` using original site/id/queued-time/version/status as compare-and-set preconditions. Never reset all queued rows by age.
3. Inspect the pending row separately. If draft-only, preserve the review and cancel only the demonstrably obsolete public request with an audit reason; never approve a brand as a recovery side effect.
4. For remaining eligible work, run the normal poller (one bounded site build) and verify intended additions/removals against the production receipt before finalizing exactly those ids. Compare counts/last-published time/proof, then re-enable the site. A rerun must dispatch nothing for already proven rows.
5. On mismatch stop and keep the snapshot. If bad output was served, restore the last verified artifact through the authorized release process and record that delivery truthfully. A database rollback cannot undo a sent hook.

Still required before GitHub automation is live:

- Add GitHub secret `CLOUDFLARE_API_TOKEN` with D1 query/write permission for `franchise_db`.
- Add GitHub secret `PAGES_DEPLOY_HOOK_FRANCHISEE_ID` containing the full Cloudflare Pages Deploy Hook URL (not required for `github_direct_deploy` mode).
- In Cloudflare Pages project settings, set build command to `pnpm run build` and output directory to `dist` for both Git push builds and Deploy Hook builds.
- Add Cloudflare Pages secret `CLOUDFLARE_API_TOKEN` so the build can read D1 through the Cloudflare HTTP API. Optional Pages variables: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_D1_DATABASE_ID`.
- Optionally add GitHub variables `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_D1_DATABASE_ID`, and `PAGES_PROJECT_NAME`; defaults are present for the current `franchisee.id` project.
- Apply additive migrations `0048`/`0049` to D1 before enabling the new workflow and run the check suite where both network repositories are checked out (sibling resolver parity).
- Push the workflow to GitHub and verify the first dirty D1 edit triggers exactly one dispatch and a verified receipt.
