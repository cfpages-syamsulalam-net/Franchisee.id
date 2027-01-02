# AGENTS.md - Working Rules

Last updated: 2026-07-18 02:35 (Asia/Jakarta)

## Free Plan Hard Limits (mandatory)

Franchisee.id runs on free plans. Going over a limit can stop publishing or take features offline. Every change must fit inside what is **left** of each limit, because the limits are shared with other sites and features on the same account. Never turn on a paid plan or add a paid service without the owner's yes.

| Resource | Free limit (checked 2026-12-27) | Rule for this repository |
|---|---|---|
| Pages builds | 500 a month, whole account; 1 at a time | Automatic publishing: at most 4 a day, at least 3 hours apart (enforced in `scripts/d1-static-publish-poller.mjs`; do not raise). Put related changes in one push. Start the commit message with `[CF-Pages-Skip]` when nothing in the built site changes. Do not push side branches (each one builds a preview). Above 350 builds in a month, push only urgent fixes. |
| Pages files | 20,000 per site, 25 MiB each | Large or growing files go to R2. |
| Functions requests | 100,000 a day, whole account | Public pages stay static. Bake data in at build time; never add a per-visitor request just to show it. |
| Function CPU | 10 ms per request, 50 subrequests | Measure heavy work (PDF reading, signature checks, image work) before shipping; if it does not fit, do it in the build or a GitHub Action. |
| D1 rows | 5,000,000 read and 100,000 written a day, whole account | Check every new or changed query with `EXPLAIN QUERY PLAN`; no per-row scan of a table. The build query reads about 3,000 rows with `idx_franchise_packages_listing`. |
| D1 query shape | 100 columns per result, 100 bound values | Test with these limits (`scripts/db-fixtures.ts` sets them); a default SQLite accepts more. |
| D1 storage | 500 MB per database, 5 GB account | Keep files and long text out of D1. |
| R2 | 10 GB, 1,000,000 writes and 10,000,000 reads a month | Delete what is no longer used. |
| Email (Resend) | 100 a day, 3,000 a month, sent and received together | Batch or skip messages that are not needed. |
| Other services (sign-in, AI, OCR) | Their free plan | Check the current limit before adding use. |

A plan for a new feature says what it costs against this table. If it cannot fit, it does not ship until the owner decides.

**Use as little as possible, and limit every server address** (owner, 2027-01-01):

- Keep normal use under 20% of each daily limit, so there is a wide margin before any ceiling.
- Answer from files made at build time when you can. A page view by a signed-out visitor should ask the server for nothing.
- Before shipping, count the rows a new query reads and writes per call, and what many repeated calls would cost.
- Every address in `functions/` has a limit in `functions/_request-limits.js`, goes through the sign-in check, or is exempt with a reason in `scripts/check-request-limits.mjs`. The build fails otherwise. Never raise or remove a limit to get something working without the owner's yes.

**Nothing that can be foreseen to fail ships** (owner, 2027-01-02). A known way to cause an error is prevented before release, not noted for later.

- Every upload has a size limit in `functions/_upload-limits.js`, set from what such a file normally weighs, refused by the server before the file is read and by the page before it is sent, with the limit shown next to the picker. `scripts/check-upload-limits.mjs` runs in the build and fails otherwise.
- A request gets 10 ms of processing time. Never work through a file's bytes in JavaScript: pass a body or response straight on, read it with one native call, or search it with native methods. Measure on a temporary program with generated files before raising a size, and delete the program afterwards.
- Work the visitor's browser can do from public files (such as the brochure PDF, `js/proposal-pdf.js`) stays off the server.

## Persistent Rules
- **Immediate Live Deployment Upon Fix**: Always commit and push code immediately upon completing and validating a fix/repair without delay so that users directly experience and test the fix on the live site. Never hold back validated bug fixes or wait for subsequent batch prompts to deploy. This stays inside the Free Plan Hard Limits above: one push per finished fix, and no extra builds for documents.
- Every file create/update/delete in this repository must be recorded in `CHANGELOG.md` in the same work session.
- Keep `CODEBASE.md` current whenever relevant files, functions, data contracts, routes, generated assets, or backend responsibilities change. Treat stale codebase maps as a project risk.
- Keep high-level migration decisions in `docs/architecture/TECH_STACK_DECISIONS.md`; do not duplicate long strategy notes across model-specific docs.
- Keep per-session context snapshots in `/.context` using timestamped Markdown files (`session-YYYYMMDD-HHmm.md`) for new-session continuity.
- Be proactive with engineering judgment: when a request can be improved for maintainability, security, performance, UX, data integrity, or migration safety, surface the recommendation clearly before or during implementation. Prefer actionable suggestions with tradeoffs while respecting explicit user decisions.
- Keep `SUGGESTION.md` as the assistant-owned improvement backlog. This file is exclusively for Codex/assistant suggestions, not user instructions. You are free to add or update entries whenever you see opportunities to improve product value, UX, reliability, performance, security, data quality, operations, migration safety, or developer workflow; keep the table current and actionable.
- Before validation in every implementation session, do a short suggestion pass based on what changed or what was learned. Add a new `SUGGESTION.md` row for any concrete improvement discovered, update existing rows when work changes their priority/status, or explicitly say `No further suggestion for this session.` in the final response when nothing useful emerged. Do this without waiting for the user to ask.
- Make the suggestion pass dependency-aware, not feature-isolated. For every implemented decision, inspect at least one step upstream and downstream: what creates the data/URL/state, what consumes or links to it, what old shape remains, how existing users or crawlers recover, and what operational or test coverage proves the transition. A logically necessary, low-risk follow-through such as redirects, internal-link migration, stored/generated artifact cleanup, navigation reachability, or regression coverage is part of completing the current feature and must be implemented in the same session rather than omitted or left as an optional suggestion.
- If a newly discovered suggestion is closely related to the current work and is a low-risk maintainability step, such as extracting duplicated logic into a modular file/helper, implement it in the same work session before validation instead of leaving it as a backlog-only item. This is especially mandatory when the current change creates or exposes duplicated contracts across UI/backend/test/docs, because centralizing that contract is part of finishing the original work rather than optional follow-up.
- Treat reachability, documentation, and operational affordances as part of the feature when they are the reason the feature exists. If a same-session suggestion says a newly added public page, policy page, integration guide, warning, or action is not discoverable from the normal user/admin path, wire the obvious link/CTA/navigation in the same session unless the user explicitly asks not to. Do not leave directly related discoverability work as a backlog item merely because the route already works by direct URL.
- Treat canonical URL and route changes as migrations, not isolated link edits. Before marking one complete: inventory every producer and consumer; update templates, renderers, browser scripts, copied legacy content, tracked/generated snapshots, navigation, breadcrumbs, schema, sitemap/canonical metadata where relevant; add permanent redirects for every known old path/query/alias shape while preserving unrelated query state; centralize alias normalization; run a repo-wide old-URL scan; and add a focused redirect/link regression check. If static redirect syntax cannot match the old URL shape, implement the narrowest server/edge handler needed instead of silently relying on client JavaScript.
- Do not treat a small, additive, replayable SQL migration as a reason to defer a closely related suggestion when it materially improves correctness, data integrity, operations visibility, or UX. Implement the migration, apply it to the active remote D1 database when required by this session's code, and document the result instead of leaving the item as backlog-only.
- Be proactive from now on: do not wait only for user-directed tasks. When project context reveals useful improvements, propose them clearly and, when the task is already agreed or low-risk, implement the next sensible step while keeping scope controlled.
- Code modularly by default. Prefer small, purpose-owned files/modules for new or touched runtime logic instead of growing monolithic scripts, functions, or Astro pages. When refactoring, preserve behavior first, validate, then update `AUDIT.md`, `CODEBASE.md`, `TECHNICAL_INVENTORY.md`, and `CHANGELOG.md`.
- During each implementation session, auto-detect touched or closely related files that are long enough to be a maintainability risk, especially files over roughly 500 lines or files accumulating multiple responsibilities. If a long file does not need immediate refactor, document that finding and a concrete future refactor plan in `AUDIT.md`; if the current change materially worsens the risk and a low-risk extraction is available, do the extraction in the same session before validation.
- Do not leave a same-session maintainability extraction as a numbered `SUGGESTION.md` backlog item when all of these are true: the touched file is already over roughly 500 lines, the extraction boundary is obvious and behavior-preserving, and the current change added or clarified that responsibility. In that case, create the helper/module immediately, validate it, and mark the suggestion `Done` in the same session.
- Prioritize finishing the current pending task over progress narration. Keep user-facing updates minimal and reserve final reporting for work that is actually completed or genuinely blocked.
- When an agreed task has remaining planned steps, continue implementing them before final reporting instead of stopping at the plan. If decisions are genuinely blocking, ask for confirmation using the available user-input tools when present; otherwise make a conservative, documented implementation choice and keep working. For product/UX work that needs structure, brainstorm in the appropriate `.md` tracker first, then implement the plan in the same work session unless the user explicitly asks to pause.
- Before implementing stateful or externally integrated flows, do a scenario matrix pass from the existing codebase and data contracts. At minimum consider: happy path, unauthenticated/unauthorized, expired/stale session or token, missing permission/scope, cancelled third-party callback, duplicate/retry, empty/non-JSON/error response, old data shape, missing related rows/assets, concurrency or double-click, storage/quota limits, and mobile/layout constraints when UI is touched. Convert relevant scenarios into code branches, user-facing recovery copy, and focused regression checks where practical.
- Do not rely on "handled the obvious path" for high-risk surfaces such as auth, payments, migrations, OCR/data enrichment, dashboard admin actions, file/R2/D1 storage, publication, or sales workflow state. For these areas, identify the state machine or lifecycle first, centralize boundary/error normalization where possible, and add or update a focused check script for the exact bug class when a new edge case is fixed.
- Public-facing copy must be clear, plain, and user-centered. Do not expose infrastructure or implementation terms such as D1, Clerk, onboarding flow, webhooks, static rebuilds, field names, hidden/collapsed/default state, internal sync, migration, backend, debug, or developer notes in UI text; make the site mechanism handle those details and only tell users what they need to do next.
- Before editing or shipping public UI copy, scan the touched surface for internal-facing phrases such as `sistem akan`, `default`, `field`, `backend`, `debug`, `dev`, `hidden`, `collapsed`, `Clerk`, `D1`, and `Google Sheets`. Rewrite them into user-facing guidance unless the page is explicitly an internal admin/staff tool.
- Warning, error, empty-state, and blocked-action messages must be actionable. If the user cannot continue from the current state, the UI should explain what to do next and provide an obvious CTA/link/button to do it, preferably prefilled with `next` or the relevant role/context so the user does not have to figure out the path manually.
- Tooltips and hover hints must use the shared custom tooltip component: `data-fr-tooltip` plus `css/shared-tooltip.css` and `js/shared-tooltip.js`. Do not add browser `title` attributes for UI hints. Existing interactive `title` hints should be removed or converted so only the shared instant tooltip appears.
- Dashboard text-pill actions that sit beside similar pill links/buttons must use the shared dashboard utility helpers (`renderPillActionButton` / `renderPillActionLink`) and shared `.dash-pill-action` styling instead of hand-built one-off pill markup.
- Use pnpm exclusively. Run `pnpm install`, `pnpm run <script>`, and `pnpm exec <tool>`. Keep `pnpm-lock.yaml` committed and do not create alternate lockfiles.
- `node --check` is only valid for browser/non-module JavaScript in this repository. Cloudflare Functions files under `functions/*.js` are ESM and local `node --check` reports `Cannot use import statement outside a module` even when the code is valid for Cloudflare. Validate Functions through the repo checks (`pnpm run ocr:check`, `pnpm run ocr:runner:check`, `pnpm exec wrangler pages functions build ...`, `pnpm exec tsc --noEmit --pretty false`, or a focused repo script) instead of `node --check` on Functions ESM files.
- Do not start local dev or preview servers by default. Manual browser QA happens directly on the production site `https://franchisee.id` after the user pushes code. Use local static/build/type checks for validation, and start a local server only when the user explicitly asks for one.

## Syamsul Collaboration Calibration
- `SYAMSULALAM.md` is a project-work calibration note, not a personal profile. It is kept only on the maintainer's computer and is not tracked. Use it to anticipate the user's preferred product/engineering standards for this repository, while treating direct user instructions and `AGENTS.md` as authoritative.
- When the user gives a short or broad product request, infer a compact acceptance contract before implementing: goal, primary user, must show, must not show, failure/blocked state, and done condition. Do not stop to ask unless a wrong assumption would be risky; state the inferred contract briefly when it affects scope or UX.
- Pair the acceptance contract with an edge-case contract for the touched flow. If the request is short, infer the likely edge cases from adjacent code and prior incidents; do not wait for the user to enumerate callback expiry, stale permissions, storage limits, duplicate actions, or old data shapes.
- Protect scope actively. When a request combines product policy, UI, backend, data migration, SEO, and docs, classify work with `docs/product/SCOPE_TRIAGE.md`: `P0` must ship now, `P1` same-session low-risk related work, and `P2` documented backlog. Implement `P0` and appropriate `P1`; record `P2` in the relevant tracker or `SUGGESTION.md` instead of letting the task sprawl.
- Treat direct critical feedback as clarified acceptance criteria, not merely a complaint. If the feedback reveals a repeatable failure mode, update `AGENTS.md`, `SUGGESTION.md`, or the relevant tracker so the same mistake is less likely to recur.
- For admin/staff workflows, optimize for operational usefulness: what to do next, why it matters, who owns it, proof/evidence, granular action controls, status/metrics, and recovery instructions. Do not treat internal tools as secondary UI.
- For OCR, enrichment, and franchise canonical data, default to trust-first behavior. Every proposed canonical value should have visible source basis when reviewed; ambiguous business terms need canonical definitions and accepted synonyms; do not infer totals or convert source text into facts unless the source or an explicit formula supports it.
- For public, legal/compliance, directory, profile, or dashboard UI work, pick the closest existing Franchisee.id visual pattern from `docs/ux/UI_REFERENCE_MAP.md` before styling. New pages should look like part of the same site, include reachable navigation/footer links when appropriate, and avoid detached one-off page shells unless explicitly requested.
- When adding assistant-owned suggestions, compensate for the user's likely blind spots: add concrete acceptance criteria, data-definition work, proof requirements, UI-reference guidance, or scope-control steps instead of vague "improve UX" notes.

## Current Stack Direction
- Astro static routes are the target for public SEO pages. `/peluang-usaha/` is the canonical directory hub with query-param states for temporary recommendation, popularity, alphabetical sorting, search, and mixed filters; `/peluang-usaha/kategori/[slug]` is the canonical indexable category landing route; `/peluang-usaha/[slug]` is the canonical detail route.
- Cloudflare D1 `franchise_db` is the shared source of truth across Franchisee.id, Franchisor.id, Franchise.id, Waralaba.id, Franchise.co.id, Waralaba.co.id, and future owned network sites.
- Cloudflare R2 is the target for franchise media and proposal assets.
- Clerk handles login/register and identity; D1 authorizes roles and permissions.
- Clerk integration uses custom UI and existing CSS. Do not switch to Clerk prebuilt components unless the user explicitly asks.
- Keep Clerk and D1 synchronized: Clerk user lifecycle flows into D1 through `/clerk-webhook`; D1 role changes must use `/user-role` or be followed by `/sync-clerk-metadata`. D1 remains authoritative for authorization; Clerk metadata is only a UI/routing snapshot.
- TypeScript is the default for new app, backend, importer, schema, and migration-adjacent work.
- Zod validates untrusted runtime data before business logic or D1 writes: form submissions, query params, CSV/Sheets imports, Clerk webhooks, environment/config, and admin actions.
- D1 schema changes must go through committed SQL migrations. Do not rely on ad hoc production table edits as the database contract.
- When a committed SQL migration is necessary for the code in the same work session to run correctly, apply it to the active remote D1 database for the user before final reporting, unless the user explicitly asks not to. If remote apply is blocked by credentials/network/tooling, report the blocker clearly and include the exact command the user must run.
- Roles are D1-authoritative: `franchisee`, `franchisor`, `admin`, and `staff`. Clerk metadata can be a UI hint only. `admin` may satisfy protected-role checks globally; `staff` is limited to staff-level dashboard/operations access and must not be treated as admin.
- For users who should have admin/staff access before their first Clerk login, use `email_role_grants` keyed by normalized email. Do not create fake `users` rows; `users.clerk_user_id` must come from Clerk after Google/email login.
- Current bootstrap admin email grants in remote D1 are `admin@alampintar.org` and `email@franchisor.id`; both remain pending until a real Clerk login creates the D1 `users` row.
- Google Sheets is archive/import-only. Do not add new Google Sheets write paths; new writes must target D1 after validation and authorization.
- `/form-submit` writes require Clerk session tokens and D1 role checks. Do not reintroduce anonymous D1 writes for franchisee/franchisor/profile/listing/claim/test-data actions.
- Existing CSS remains the styling foundation unless the user explicitly approves a styling dependency.

## D1 And Cloudflare Rules
- The active D1 binding/database is `franchise_db`; UUID: `812cd8ac-edd0-45d9-981f-c9a15358317b`.
- Multi-site writes must preserve source-site attribution and update shared canonical records rather than duplicating brands per domain.
- Use `network_sites`, `franchise_site_publications`, subscriptions, entitlements, and `audit_events` to track where data came from and where it is published.
- Use `cfman` for Cloudflare multi-account operations. Prefer an explicit account alias such as `franchise-network`: `npx cfman wrangler --account franchise-network d1 list`.
- The `franchise-network` token may be valid but unable to call Cloudflare `/memberships`; for Wrangler D1 remote commands, set `CLOUDFLARE_ACCOUNT_ID=0ba63b7f0096bc267a93fe5c80b1f571` in the shell if account discovery fails with authentication error `10000`.
- Do not conclude Cloudflare D1/R2 work is blocked after testing only the ambient `CLOUDFLARE_API_TOKEN`. This repo has two token paths: the shell env token and the saved `cfman` token for `franchise-network` in the user config. If one fails with `7403`, `10000`, account discovery, or Wrangler availability errors, test the other path directly by reading the saved `cfman` token into the child process environment without printing it, setting `CLOUDFLARE_ACCOUNT_ID=0ba63b7f0096bc267a93fe5c80b1f571`, and running `pnpm exec wrangler ...`. The 2026-07-15 OCR text migration showed the env token was unauthorized while the saved `cfman` token could access both D1 and R2.
- Do not expose one-time data backfills as ordinary dashboard/product controls when the steady-state write path is already corrected. For storage migrations such as OCR text D1-to-R2, run the migration as an operator task/CLI, verify old rows are cleared and new writes go directly to R2, then remove or hide the temporary maintenance UI so staff do not think future data is expected to land in the wrong storage.
- Run `cfman wrangler` commands sequentially; repeated immediate invocations can intermittently fail in this environment.
- Never run remote `cfman`/Wrangler verification commands in parallel. Parallel remote D1 checks are known to fail with Wrangler availability/account-discovery errors; run them one by one only.
- Do not add `account_id` to `wrangler.toml`; Cloudflare Pages config validation rejects it. Use the Cloudflare Pages project/account context, `cfman`, or GitHub `CLOUDFLARE_ACCOUNT_ID` env/vars for account selection.
- Never commit Cloudflare tokens or paste them into repository files. Store tokens only through `cfman token add` or the local shell environment.
- Never commit Clerk secret keys. Clerk publishable keys (`pk_*`) are browser-safe and may be used as public fallbacks, but secret keys (`sk_*`) must stay only in Cloudflare Pages secrets. Prefer Astro-style `PUBLIC_CLERK_PUBLISHABLE_KEY` for the browser publishable key; `/auth-config` also accepts `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `CLERK_PUBLISHABLE_KEY` as compatibility fallbacks. Clerk env requirements are documented in `docs/architecture/CLERK_SETUP.md`.
- The custom Clerk browser loader must set the resolved publishable key on `window.__clerk_publishable_key` and the script tag before loading `clerk.browser.js`; Clerk's browser bundle can throw `Missing publishableKey` during script evaluation if the key is only passed later to `clerk.load()`.
- The custom Clerk browser bootstrap must call Clerk's OAuth redirect callback handler before any session-token or dashboard role checks. Google sign-in/sign-up is redirect-based and must use `/sso-callback/` as the hidden technical callback route; keep `/dashboard` as the visible admin/staff login URL.
- Keep the `/dashboard` masked Auth Debug panel and `window.FranchiseAuth.getDebugSnapshot()` available until Google SSO reliably produces a Clerk session/token and `/dashboard-data` confirms D1 admin/staff authorization. Debug output must mask tokens/secrets.
- Clerk webhook signing secrets are required for `/clerk-webhook`; do not accept unverified webhook payloads.

## Public Page Generation
- Public franchise listing/detail pages must be generated from D1 for SEO.
- Current bridge: `scripts/build-d1-franchise-pages.ts` queries D1, renders legacy template HTML, writes `json/d1-franchise-static-data.json`, updates `json/d1-generated-pages-manifest.json`, and refreshes `json/unclaimed-brands.json`.
- Astro target: `src/pages/peluang-usaha/index.astro` and `src/pages/peluang-usaha/[slug].astro` consume the D1 snapshot through `src/lib/franchise-static.ts` and generate static HTML during `pnpm run build:astro`.
- Directory permalink policy: `/peluang-usaha` owns general directory/search/sort/mixed-filter states. Category discovery that is meant to be indexable must use `/peluang-usaha/kategori/[slug]`, not `/peluang-usaha?kategori=...`. Legacy `/direktori-franchise`, `/rekomendasi`, `/populer`, `/abjad`, `/kategori`, `/kategori/*`, `/category/*`, and known top-level category aliases should redirect to the closest canonical `/peluang-usaha`, `/peluang-usaha/kategori/`, or `/peluang-usaha/kategori/[slug]` route instead of creating duplicate indexable archives.
- Dashboard route policy: `/dashboard` is the Franchisee.id admin/staff operations surface and internal login surface. It is static HTML that shows a login-only Clerk form for unauthenticated users, keeps operational panels hidden until authorization succeeds, and loads protected data from `/dashboard-data`; server-side access requires D1 role `staff` or elevated `admin`. Staff edit suggestions use guided field rows backed by shared editable-field definitions, admin approvals apply field-by-field to D1, and approved public listing/claim changes must enqueue static rebuild requests.
- Auth UI policy: `/login` and `/register` use custom Clerk forms with existing CSS for public franchisee/franchisor users, including Google sign-in/sign-up. Public Google registration only proves identity and syncs the selected self-assignable D1 role; the user still must complete the relevant profile/listing form before becoming a complete member. `/dashboard` uses the same custom Clerk runtime but only the login panel, with no register tab and no franchisee/franchisor role picker. Login, daftar, and verification panels must remain mutually exclusive; preserve explicit `[hidden]` handling because legacy display rules can otherwise expose inactive panels.
- Directory list cards must use the CSS-only placeholder from `src/lib/franchise-static.ts` when a franchise has no cover/logo URL. Do not point missing images at legacy WooCommerce placeholder assets unless that asset is restored and intentionally owned.
- Franchise listing detail pages are directory/listing pages, not blog posts. Do not show fake WordPress author/date blocks such as `By admin`; show franchise facts and real D1 timestamps only after the snapshot/query includes trustworthy publication/submission dates.
- Unclaimed franchise detail pages may still show public imported phone, office address, and social/contact data when D1 has it. Label that data as public/unclaimed, include a claim CTA for corrections, and parse messy Indonesian phone text into labeled rows instead of hiding contact information just because the listing is not yet claimed.
- Franchise detail physical output should be flat `/peluang-usaha/[slug].html`, with extensionless links `/peluang-usaha/[slug]` for Cloudflare Pages routing.
- D1 writes do not automatically trigger static rebuilds. Public-page-affecting writes enqueue `site_rebuild_requests` through `functions/_site-publish-queue.js`; `/form-submit` queues franchisor listing, claim, and dev test listing changes, and `/dashboard-data` queues approved listing edits / approved claims. `.github/workflows/d1-static-publish.yaml` polls D1 every 30 minutes and calls the Cloudflare Pages Deploy Hook only when dirty and allowed by guardrails. GitHub direct `dist/` deploy is the fallback if Cloudflare build quota becomes constrained. Do not let the poller commit generated output to `main`, because that can trigger an extra Cloudflare Git build. Manual admin deploys are for urgent exceptions. See `docs/architecture/D1_STATIC_PUBLISH_STRATEGY.md` before changing publish automation.
- Cloudflare Pages Git/Deploy Hook builds must have the project build command set to `pnpm run build` or `pnpm run build:astro`, with output directory `dist`. Without a build command, Pages skips dependency installation and Functions bundling fails on npm imports such as `zod` and `@clerk/backend`.
- Cloudflare Pages builds also need `CLOUDFLARE_API_TOKEN` as a Pages secret so `scripts/build-d1-franchise-pages.ts` can read remote D1 through the Cloudflare D1 HTTP API during `pnpm run build`. GitHub secrets do not automatically exist inside Cloudflare Pages builds.
- The Cloudflare Pages output is hybrid. `astro build` creates D1-backed routes, then `scripts/copy-legacy-static.mjs` copies the legacy static export into `dist` without overwriting Astro output. Keep legacy directory duplicates excluded from that copy and rewrite copied legacy HTML links to canonical `/peluang-usaha` query URLs.
- When cleaning stale generated franchise pages, delete only pages tracked in `json/d1-generated-pages-manifest.json` and marked with `d1-generated:franchisee.id`. Do not delete untracked legacy/example `/peluang-usaha` folders during the transition.

## Form Rules
- Before making form/logic edits, check `FORM_SCHEMA.md`, `FORM_PRESERVATION_MANDATE.md`, `TECHNICAL_INVENTORY.md`, and relevant files under `docs/forms/`.
- **Critical**: read `FORM_PRESERVATION_MANDATE.md` before editing `/daftar/index.html` or any form-related files. Never remove form fields without explicit user request.
- Preserve strict claim-search brand sanitization consistently across `functions/get-franchises.js`, `scripts/import-csv-to-d1.ts`, `scripts/build-d1-franchise-pages.ts`, and modular form scripts.
- Do not reintroduce naive CSV parsing for sheet/CSV fallbacks; keep quote-aware parsing to avoid `brand_name` column shifts.
- Keep form runtime logic modular in flat prefixed files (`js/form-01-*.js` through `js/form-09-*.js`); avoid reintroducing monolithic `js/form-franchise.js` logic.
- For large legacy files such as `/daftar/index.html`, avoid full rewrites; use targeted edits with enough surrounding context to prevent accidental loss.
- After editing files larger than 500 lines, verify line count immediately to catch unintended truncation.
- When adding or refactoring form/logic features, sync `FORM_SCHEMA.md`, `TECHNICAL_INVENTORY.md`, `CODEBASE.md`, and `CHANGELOG.md` if fields, functions, or key variables change.

## Documentation Map
- `docs/README.md`: centralized documentation index and source-of-truth rules.
- `CODEBASE.md`: living map of relevant logic, data flows, routes, and contracts.
- `AUDIT.md`: technology migration audit and progress tracker.
- `docs/architecture/TECH_STACK_DECISIONS.md`: stack decisions, D1/Clerk/R2/Drizzle direction, migration status.
- `docs/architecture/CLERK_SETUP.md`: Clerk env setup, custom auth UI, D1 user sync, and role authorization rules.
- `DASHBOARD.md`: admin/staff dashboard brainstorm and implementation plan.
- `FORM_SCHEMA.md`: canonical form input inventory.
- `FORM_PRESERVATION_MANDATE.md`: binding form preservation constraints.
- `TECHNICAL_INVENTORY.md`: key functions/variables in `/js`, `/functions`, `/scripts`, and `/src`.
- `docs/product/SCOPE_TRIAGE.md`: P0/P1/P2 triage format for compound product requests.
- `docs/ux/UI_REFERENCE_MAP.md`: visual reference map for public pages, generated franchise pages, profile, dashboard, and review surfaces.
- `docs/seo/TOPICAL_AUTHORITY_AND_DIRECTORY_SEO_PLAN.md`: SEO and topical-authority plan for `/peluang-usaha`, category pages, personas, and content clusters.
- `docs/seo/CATEGORY_CONTENT_BACKLOG.md`: category/article editorial tracker with canonical taxonomy decisions, status, audience, intent, funnel stage, CTA, and evidence guardrails.
- `docs/forms/*.md`: detailed form behavior, claim flow, validation, autosave, and franchise form UX references.
- `docs/testing/*.md`: debug/test-data references.
- `README.md`: currently generated sitemap URL listing; treat as generated artifact.
- `SUGGESTION.md`: assistant-owned proactive recommendation backlog for product, UX, reliability, performance, security, data quality, operations, migration safety, and developer workflow improvements.
- `CHANGELOG.md`: mandatory running log of repository modifications.
- `/.context/*.md`: timestamped session continuity snapshots.

## Historical Notes
- `/daftar/index.html` was historically developed under `/pendaftaran/index.html`; older commits and notes may use the old path.
- The large WordPress-exported HTML files are mostly static surface. Prefer learning runtime behavior from `/js`, `/functions`, `/scripts`, `/src`, `/templates`, `/json`, `/csv`, and the docs above.

<!-- BEGIN MANAGED ARTICLE WORKFLOW -->
## Repository-local article workflow

- Article work is local to this repository. Do not inspect, edit, or borrow content from another project.
- Before editing anything under `artikel/`, read `ARTICLE-GUIDE.md` completely and then open only the one article file explicitly assigned by the user.
- Treat the assigned `artikel/[slug].md` file as the complete task packet. Preserve its article ID, slug, parent topic, publication date, `editorial_backfill` basis, intent, scope boundary, evidence gates, and final route.
- Preserve the assigned root-domain reader community and opening salutation. Use `Sobat`, `Kawan`, or `Teman [root domain]` naturally at a few warranted conversational pivots, not in every paragraph.
- Expand the existing outline in place. Do not create a second draft, change another article, regenerate the catalog, or perform portfolio-wide work.
- Cite original source links embedded in the assigned outline. Never cite `GLOBAL_RESEARCH.md`, `ARTICLE-GUIDE.md`, or another article as evidence.
- Do not invent facts, numbers, standards clauses, prices, project experience, quotations, test results, product performance, legal duties, or Syamsul's personal experience.
- Use only internal routes listed in the assigned outline unless a route is verified from this repository. A planned sibling article is not live until its status says so.
- Do not hydrate HTML, deploy, edit sitemaps, submit to GSC, or push Git unless the user explicitly asks for that later stage.
- If the assigned file contains an unresolved consequential evidence gate, write within the safe boundary or leave a visible `[NEEDS ...]` marker for review; never fill the gap by guessing.
<!-- END MANAGED ARTICLE WORKFLOW -->

<!-- BEGIN MANAGED ARTICLE IMAGE WORKFLOW -->
## Repository-local article image workflow

- `IMAGE_CATALOG.md` is the coordinator inventory; the exact assignment for a writer is copied into the assigned `artikel/[slug].md`.
- Do not make the lower-capability writer load the full image catalog. Its assigned outline is the compact authoritative packet.
- Use only the exact local relative URL or approved external hotlink embedded in the assigned image plan. Do not browse for, download, generate, or substitute another image.
- Never use a logo, favicon, header/hero/banner, icon, tracking asset, plugin/theme asset, WordPress thumbnail derivative, or ambiguous filename as article media.
- Image selection in this stage is based on repository path, filename, and source metadata only. Do not invent visible details, people, brands, conditions, project location, or performance from an image.
- Keep the specified placement, alt-text brief, caption, source link, creator, license, and attribution. External images without complete provenance must not be published.
- Do not describe a repository asset or stock image as Syamsul's project, client, installation, result, or case study.
- If an assigned URL is unavailable or its license metadata changes, leave `[NEEDS IMAGE REVIEW]` and continue the prose within scope; do not guess a replacement.
<!-- END MANAGED ARTICLE IMAGE WORKFLOW -->

<!-- BEGIN ARTICLE PROGRESS REVIEW RULE -->
## Article progress and non-destructive review

- Read `ARTICLE_PROGRESS.md` before drafting, reviewing, correcting, or accepting any article.
- Reviewers do not delete, rename, or rewrite article prose merely because an article fails review. They update only the matching tracker row to `⚠️ Needs correction`, add a concise actionable note, and record the review date unless a separate explicit correction assignment authorizes prose changes.
- A later article corrector retains the article and its history, uses the recorded note, marks `🛠️ Correction in progress`, then `🟡 Corrected; re-review needed`. Only a fresh independent reviewer may return the row to `✅ Accepted and pushed`.
- Never erase useful earlier notes. Tracker edits must preserve article IDs, titles, and paths from `ARTICLE_CATALOG.md`.
- Tracker status does not by itself prove publication or acceptance; receipts, Git history, remote parity, and the portfolio ledger remain authoritative.
<!-- END ARTICLE PROGRESS REVIEW RULE -->

- Feature status: every feature in `PRD.md` carries ✅, 🟡 or ❌. Update the symbol in the same commit as the change, and record any document/site disagreement in `CONFLICTS.md`.

## UI rules (owner, 2026-12-29)

- The next step is understood without reading: guide franchisee and franchisor step by step.
- Little text, but never vague (owner, 2026-12-30). Specific and complete comes first: say who the reader is, whose thing is meant and what happens. Extra detail not everyone needs goes into a tooltip (`data-fr-tooltip`, `js/shared-tooltip.js`). Never shorten away warnings, declarations, error messages or rules links.
- Name the role (owner, 2026-12-30): a next-step heading or instruction says who it is for, for example `Langkah berikutnya untuk Franchisor`. Example of complete copy: `Lengkapi profil brand gratis Anda agar orang yang mencari peluang usaha seperti milik Anda merasa cocok dan punya alasan jelas untuk menghubungi Anda.`
- Never send someone away from a form (owner, 2026-12-30): inside sign-up or any form, links to terms, policy or help open in a closable window on the same page (`js/info-window.js`); typed data stays. The page keeps its own address.
- No form without the sanitizer (owner, 2026-12-30, strict): every field of every form is handled by `js/form-sanitizer.js` in the browser and by `functions/_sanitize.js` on the server. The same field has the same control everywhere. `node scripts/check-form-sanitizers.mjs` runs in the build and fails on any uncovered field.
- Phone views are planned per page (owner, 2026-12-30): follow and update `docs/ux/mobile/README.md` and the page's own plan there before changing how a page looks on a phone.
- Keep the look of the site: header banners, spacing and colours stay unless the owner asks to change them. "Less text" means less text, not a tighter page.
- Change only what the task names. New styles are scoped to the new element (its id or class); never override theme or layout classes (`.elementor-*`) or use `!important` on them.
- Removing content can move a layout: check the page after deleting anything.
- Navigation items are aligned.
- Every page carries the site's main top bar and footer (owner, 2026-12-30). A new standalone page is added to `FRAMED_PAGES` in `src/lib/site-shell.mjs`; it does not get a header of its own.
- No custom decorative styling (owner, 2026-12-30): use the WordPress theme's type, buttons, colours and plain boxes. No gradients, dark feature cards, rounded corners or eyebrow labels.
- Links must be readable: the theme's default link colour is white, so links on light backgrounds need their own colour.
- Done work stays marked ✅ in `PRD.md`; read it before redoing anything.

## Layout guard

`node scripts/check-layout.mjs` compares the spacing, backgrounds, widths and centring of the sign-up, login and main public pages, and of the signed-in `/profil`, with `tests/layout-baseline.json`, at phone, tablet and laptop size. A new page or profile view that matters goes into `PAGES` in that script.

- Run it before every push that touches HTML or CSS. It must pass.
- A worker that changes a page must run it; a job that forbids rendering pages is not accepted until someone has run it and looked.
- `--update` accepts a new layout. Use it only for a change the owner asked for, after looking at `--shots <folder>`, and say so in the commit.
- On the owner's laptop `.git/hooks/pre-push` runs it; the `Layout check` workflow runs it on GitHub.
- Signed-in pages are not covered: open them after a release.

## Who sees what after sign-in

`docs/product/PROFILE_ROLES.md` is the page map for each role. Read it before changing `/profil` or `/daftar`, keep it in step with the change, and run `node scripts/check-profile-roles.mjs`.

## Releasing

A page that answers 200 is not proof that the site works. After every push to main:

1. Run `node scripts/check-live-signin.mjs` once the deployment is live. It must pass.
2. For a change to sign-in, account, profile or dashboard code, also open one signed-in page and see it load.
3. If either fails, restore the previous behaviour first, then investigate.

Files copied from a review copy may hold dummy settings. Compare every changed setting with the version before the release. Never weaken or skip the build's dummy check to get a build through.
