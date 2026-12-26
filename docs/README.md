# Documentation Index

**Latest code review:** [2026-09-28 latest-diff re-audit](testing/RECENT_CODE_REAUDIT_2026-09-28.md), following the [initial recent-code audit](testing/RECENT_CODE_AUDIT_2026-09-28.md). Read their open identity, deletion, R2 cleanup and publication gates before describing those journeys as production complete.

**Network context, 2026-09-25:** This repository owns the current shared D1 and Premium implementation. The Franchisor.id extension is specified in its [membership rollout plan](https://github.com/cfpages-admtravelbos/Franchisor.id/blob/main/docs/product/NETWORK_MEMBERSHIP_ROLLOUT_PLAN.md) and [user journeys](https://github.com/cfpages-admtravelbos/Franchisor.id/blob/main/docs/product/FRANCHISOR_USER_JOURNEYS.md). Use [this site's journeys](product/USER_JOURNEYS.md), [next steps](product/NEXT_STEPS.md), [Premium plan](architecture/PREMIUM_MONETIZATION_PLAN.md), and [controlled account QA](product/AUTH_AND_DASHBOARD_QA.md) for the shared baseline. The Franchisor July port is not proof of production parity.

Last updated: 2026-09-28 (Asia/Jakarta)

This repository previously accumulated many root-level Markdown files. Going forward, root Markdown should stay small and operational. Longer references live under `docs/` and should be linked instead of duplicated.

- [Controlled account and dashboard QA](product/AUTH_AND_DASHBOARD_QA.md): disposable roles, owner review, publication and visual acceptance.

## Source Of Truth
- `AGENTS.md`: working rules for coding sessions.
- `CODEBASE.md`: living map of project-owned logic, routes, files, data contracts, and data flows.
- `AUDIT.md`: migration audit and progress tracker.
- `docs/architecture/TECH_STACK_DECISIONS.md`: stack decisions for Astro, D1, R2, Clerk, TypeScript, Zod, SQL migrations, roles, and Drizzle timing.
- `docs/architecture/D1_STATIC_PUBLISH_STRATEGY.md`: comparison of twice-daily static publishing versus GitHub Actions polling/direct deploy for D1-backed SEO pages.
- `docs/architecture/AUTH_ONBOARDING_NAV_PLAN.md`: implementation tracker for public login/register, role-first onboarding, `/daftar` completion, and logged-in navbar state.
- `docs/architecture/PROFILE_PAGE_PLAN.md`: implementation tracker for `/profil`, read-only identity fields in `/daftar`, profile/listing ownership UX, and owner-facing profile APIs.
- `docs/architecture/INTERNATIONAL_FRANCHISOR_POLICY.md`: low-friction defaults and public-display rules for Indonesian vs overseas franchisor origin/target-market metadata.
- `docs/architecture/OCR_PROVIDER_STRATEGY.md`: ranked OCR free-tier providers, quota-aware rotation policy, encrypted dashboard credentials, admin-triggered OCR job integration, and protected worker/backfill controls.
- `docs/architecture/OCR_BATCH_SCHEDULING.md`: scheduler/cron provider ranking and recommended persisted-batch design for draining up to 100 OCR jobs with delay/rate limiting.
- `docs/architecture/OCR_LISTING_ENRICHMENT_PLAN.md`: OCR result sampling, AI extraction/review plan, supplemental insight data model, and dynamic public listing tab recommendations.
- `docs/architecture/DASHBOARD_INTEGRATION_GUIDE.md`: focused step-by-step third-party setup reference for `/dashboard` warnings and in-app integration guide anchors.
- `docs/architecture/NEW_BRAND_REVIEW.md`: private new-brand applications, independent admin verification, D1 guards and acceptance criteria.
- `docs/architecture/STATE_TRANSITION_AUDIT.md`: cross-system audit tracker for auth, OAuth, dashboard actions, OCR, Premium, outreach, claims, publishing, and migration state transitions.
- `docs/architecture/R2_D1_MIGRATION_RUNBOOK.md`: replayable checklist for one-time moves of large D1 payloads into R2 with verification and cleanup.
- `docs/data/FRANCHISE_FIELD_DICTIONARY.md`: canonical labels, aliases, proof rules, and no-infer notes for ambiguous franchise listing fields.
- `docs/product/SCOPE_TRIAGE.md`: P0/P1/P2 triage format for compound product requests.
- `docs/ux/UI_REFERENCE_MAP.md`: visual reference map for public, directory, profile, dashboard, and review surfaces.
- `docs/seo/TOPICAL_AUTHORITY_AND_DIRECTORY_SEO_PLAN.md`: SEO/topical-authority plan for `/peluang-usaha`, category pages, personas, and content clusters.
- `docs/seo/CATEGORY_CONTENT_BACKLOG.md`: P2 editorial tracker with canonical category decisions, article ideas, intent, funnel stage, status, CTA, and evidence guardrails.
- `TOPICAL_AUTHORITY.md`: complete buyer/operator authority map, audited route/sitemap risks, legal/financial evidence gates, consolidation decisions, and bounded first publication cluster.
- `ARTICLE_CATALOG.md`: 96 non-cannibalizing buyer/operator briefs across 16 lifecycle topics, with explicit intent, scope, evidence, links, priority, and wave.
- `data/country-metadata.json`: canonical supported-country metadata for country codes, flags, aliases, WhatsApp validation, and international phone parsing.
- `docs/ux/TRAFFIC_FUNNEL_UX_AUDIT.md`: traffic-readiness and UX tracker for homepage-to-member-to-Premium conversion flow.
- `docs/ux/LISTING_DETAIL_UX_AUDIT.md`: listing detail page compactness, claim CTA, and Cloudflare Pages Function request-limit tracker.
- `docs/ux/BRAND_MATCH_FORM_AUDIT.md`: early existing-brand notice, ownership status, contact privacy and acceptance checks for `/daftar`.
- `FORM_SCHEMA.md`: canonical form field inventory.
- `FORM_PRESERVATION_MANDATE.md`: binding rule set for preserving existing form fields and payloads.
- `TECHNICAL_INVENTORY.md`: function/module inventory for runtime and migration code.
- `DASHBOARD.md`: admin/staff dashboard progress tracker and planning document.
- `SUGGESTION.md`: assistant-owned proactive recommendation backlog for product, UX, reliability, performance, security, data quality, operations, migration safety, and developer workflow improvements.
- `CHANGELOG.md`: chronological record of every repository file change.

## Architecture
- `docs/architecture/TECH_STACK_DECISIONS.md`: migration direction and operational notes for D1, Cloudflare account switching, static generation, roles, and importer cutover.
- `docs/architecture/D1_STATIC_PUBLISH_STRATEGY.md`: D1-to-static freshness strategy, polling/build options, recommended 30-minute GitHub Actions path, and guardrails.
- `docs/architecture/CLERK_SETUP.md`: Clerk dashboard/env setup, custom auth flow, D1 user mapping, bidirectional sync endpoints, and role authorization rules.
- `docs/architecture/AUTH_ONBOARDING_NAV_PLAN.md`: staged plan for reconciling lightweight account creation with `/daftar` profile/listing completion and public navbar account state.
- `docs/architecture/PROFILE_PAGE_PLAN.md`: staged plan for the protected `/profil` account center, side-tab sections, D1 profile/listing reads, and owner edit workflows.
- `docs/architecture/INTERNATIONAL_FRANCHISOR_POLICY.md`: default Indonesia behavior, non-Indonesia form expansion, flag display rules, and legacy origin/target backfill policy.
- `docs/architecture/OCR_PROVIDER_STRATEGY.md`: official free-limit research, provider ranking, failover guardrails, admin-managed OCR configuration contract, job/cache execution model, and protected worker setup.
- `docs/architecture/OCR_BATCH_SCHEDULING.md`: official scheduler free-tier research, provider ranking, and batch-run architecture for one-click OCR backfills up to 100 jobs.
- `docs/architecture/OCR_LISTING_ENRICHMENT_PLAN.md`: plan for converting OCR/proposal text into reviewed listing fields, supplemental insight records, and optional public listing tabs.
- `docs/architecture/DASHBOARD_INTEGRATION_GUIDE.md`: Google Contacts, OCR provider/scheduler, Premium email, and publish automation setup guide for dashboard operations.
- `docs/architecture/STATE_TRANSITION_AUDIT.md`: state-machine inventory, high-risk scenario matrix, and priority fix board for transition-heavy runtime paths.
- `docs/architecture/R2_D1_MIGRATION_RUNBOOK.md`: D1-to-R2 migration checklist for large OCR/proposal text payloads.
- `docs/architecture/PREMIUM_MONETIZATION_PLAN.md`: premium network membership, `/premium` page, manual payment operations, conversion tracking, payment confirmation, traffic growth, and renewal roadmap.
- `docs/architecture/RESEND_EMAIL_DELIVERY.md`: Resend/Cloudflare Pages email delivery setup for queued Premium emails, reports, and reminders.

## Forms
- `docs/forms/AUTO_SAVE.md`: franchisor draft autosave behavior.
- `docs/forms/CLAIM_TRANSITION_MATRIX.md`: claim-review state matrix for duplicate claims, owner assignment, rejection, and publish queue behavior.
- `docs/forms/CLAIM_WORKFLOW.md`: claim-search and claim submission behavior.
- `docs/forms/FRANCHISEE_MULTISTEP.md`: franchisee multi-step form behavior.
- `docs/forms/FORM_VALIDATION_FIXES.md`: form validation and formatting behavior.
- `docs/forms/FORM_UX_FIXES.md`: form UX fixes and debug notes.
- `docs/forms/franchise-info-form.md`: detailed franchise listing form UX/data specification.
- `docs/forms/FRANCHISOR_PROGRESSIVE_FORM_PLAN.md`: current franchisor form audit, priority canonical field additions, and progressive multi-step question plan.

## Testing And Debugging
- `docs/testing/DEBUGGING.md`: personal `/daftar?dev=1` and cache debugging workflow.
- `docs/testing/TEST_DATA_GENERATOR.md`: dev-only test data generator plan and cleanup notes.

## UX And Conversion
- `docs/ux/TRAFFIC_FUNNEL_UX_AUDIT.md`: readiness verdict, code-path evidence, visual critique, and implementation tracker for the homepage, free member, `/profil`, and Premium funnel.
- `docs/ux/LISTING_DETAIL_UX_AUDIT.md`: official Cloudflare limit references, likely public Function request drivers, implemented throttling, and listing detail UX improvement tracker.
- `docs/ux/UI_REFERENCE_MAP.md`: preferred UI references and page-job guardrails before styling public or internal surfaces.

## SEO And Content Strategy
- `docs/seo/TOPICAL_AUTHORITY_AND_DIRECTORY_SEO_PLAN.md`: user-first SEO plan for franchise buyers, franchisors, `/peluang-usaha`, category URLs, directory cards, and topical authority clusters.
- `docs/seo/CATEGORY_CONTENT_BACKLOG.md`: category-by-category article brainstorming and editorial status tracker.
- `TOPICAL_AUTHORITY.md` and `ARTICLE_CATALOG.md`: canonical complete authority plan and validated article inventory. Publication remains a separate, bounded editorial decision.

## Product Workflow
- `docs/product/USER_JOURNEYS.md`: persona-by-persona map of guest buyers, registered franchisees, new franchisors, claimants, staff and admins, with route handoffs and confidence labels.
- `docs/product/NEXT_STEPS.md`: ordered security, journey QA, publishing, Premium and public-trust work with acceptance checks.

- `docs/product/SCOPE_TRIAGE.md`: P0/P1/P2 session triage template for broad requests that mix product, UI, backend, SEO, migration, and docs.

## Compatibility Pointer Files
`GEMINI.md`, `KNOWLEDGE.md`, `QWEN.md`, and `PRD.md` may remain as compatibility entry points for other tools or older workflows. Do not let them become independent sources of truth. They should point back to the canonical files above when project direction changes.

## Documentation Rules
- Prefer updating one canonical document plus links from this index.
- Avoid copying the same migration strategy into multiple model-specific files.
- When a route, script, schema, generated asset, or backend responsibility changes, update `CODEBASE.md`.
- When a stack decision changes, update `docs/architecture/TECH_STACK_DECISIONS.md`.
- When a user-facing migration task progresses, update `AUDIT.md`.
- Every file move or edit still needs a `CHANGELOG.md` entry.
- For Cloudflare Pages deploy changes, keep `wrangler.toml`, `CODEBASE.md`, `AUDIT.md`, and the relevant architecture doc aligned. The current Pages output is `dist`, and the project build command should be `pnpm run build`.

## Legal

- `docs/legal/FRANCHISE_DIRECTORY_RULES.md`: researched rules for running the directory, with sources and reliability levels (not legal advice).
