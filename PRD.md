# PRD.md - Product Direction Pointer

Last updated: 2026-06-17 02:00 (Asia/Jakarta)

The working product direction is tracked across the canonical docs instead of duplicated here:
- `AUDIT.md` for migration phases, risks, and progress.
- `CODEBASE.md` for implemented flows and current gaps.
- `docs/architecture/TECH_STACK_DECISIONS.md` for stack choices and migration constraints.
- `FORM_SCHEMA.md` and `FORM_PRESERVATION_MANDATE.md` for registration form contracts.

Current product goal: transform the static franchise directory into an authenticated, D1-backed franchise network where franchisees can discover opportunities, franchisors can manage listings, staff/admins can moderate data, and public listing/detail pages remain static HTML for SEO.

## Free plan limit (owner rule, 2026-12-27)

✅ Every feature must fit inside what is left of the free plans, so the site is never switched off for overuse. The limits are in `AGENTS.md`, "Free Plan Hard Limits".

Owner rule, 2027-01-01: use as little as possible, keep a wide margin below every limit, and limit requests so others cannot harm the site.

| Status | Item |
|---|---|
| ✅ | A signed-out page view asks the server for no setting |
| ✅ | Every server address has a request limit, checked in the build |
| ✅ | A burst from one visitor is also refused by Cloudflare before it reaches the server |
| ✅ | The spare hosting address goes to franchisee.id |
| ✅ | File uploads have their own daily limit |
| ✅ | A daily check warns when a free limit, storage included, passes half |

## Publishing, labels and brand proof (owner rules, 2026-12-26)

Standing product rules. Every future change keeps them. Reasoning and sources:
`docs/legal/FRANCHISE_DIRECTORY_RULES.md`. The site is a simple directory: franchisors promote themselves and visitors
browse.

| Status | # | Rule |
|---|---|---|
| ✅ | 1 | **Publish without waiting for proof.** A complete listing publishes by itself, with no admin approval step, once the franchisor has ticked the declarations. |
| ✅ | 2 | **Say what was and was not checked.** Each listing shows one line per item: stated by the franchisor, or not verified. No "verified" or "partly verified" label. Brand ownership, whether the mark is still active, and the investment and profit figures are never verified. Older and unclaimed listings show "not yet verified". |
| 🟡 | 3 | **What earns the name-match line.** The signed government trademark certificate and a letter signed with the holder's own certified e-signature. The signer's certified name must equal the one holder on the certificate, with no company or organisation word in it, and the certificate's brand must equal the listing's brand name. It compares names only and never means ownership; companies stay unverified. The site checks this by itself. Switched off. Not built yet: reading the brand name from the certificate's picture (decided 2026-12-30), with the page saying it was read automatically. Real certificates show the name only there, so none can pass today. |
| 🟡 | 4 | **What visitors see.** The name-match line with a link to its explanation and, on the listing page, the match date, trademark number and class. Never the owner's name or address, or the certificate file. A number the franchisor only typed in is not shown as theirs. |
| ✅ | 5 | **Franchisor declarations.** "I own the brand or hold the owner's written authority" and "what I sent is true and I answer for it", saved with date, account and wording version. |
| ✅ | 6 | **Franchise registration (STPW).** An optional field. With a number, it is shown as stated by the franchisor. Without one, the listing is presented as "kemitraan / peluang usaha", not "waralaba". |
| ✅ | 7 | **Report and take down.** Every listing has a report link. The team checks reports and can hide a listing. A name match or uploaded proof does not hide one. |
| ✅ | 8 | **Buyer tip.** Every listing tells visitors to ask for the STPW and the prospectus at least 14 days before signing. |
| ✅ | 9 | **Every label and requirement links to its justification** on `/peraturan-waralaba/`, which is brought up to date first. |
| 🟡 | 10 | **Notices link to their fix.** A notice about something missing names it, links to where it is fixed, and stays until resolved. A notice without a working link does not ship. |

A mark cancelled or transferred after its certificate was issued can keep its name-match line until someone reports it.

**Name match (part 5, built 2026-12-30, open since 2027-01-02).** In place of an ownership check, a listing can earn one narrow
line: the signer's certified name matches the individual holder on the trademark certificate. Ownership keeps reading
"not verified", the label "partly verified" is gone, visitors see no holder name, and there is no takedown by proof.

### Tools for proof checking and e-signature (updated 2026-12-27)

Free, open-source parts run the site's side. No open-source project can vouch for who a person is, so the trademark
owner signs with a government-licensed e-signature provider (such as Privy or VIDA) and the site only checks the result.
The owner downloads an authorization letter from the site, signs it in their own provider app and uploads it.

Verification inside Cloudflare Pages Functions was ruled out after measurement (~31 ms CPU against the 10 ms Pages Free
limit). Both document stages now run in a single protected scheduled GitHub Actions job using `pyHanko 0.38.2`
(`.github/scripts/brand_proof_verifier.py` + `.github/workflows/brand-proof-verifier.yaml`). Pages Functions only
authenticates, stores privately, queues, serves the private base letter, commits guarded decisions, and reads status.

| Status | Job | Tool | Licence |
|---|---|---|---|
| 🟡 | Check the DJKI certificate and the VIDA-signed letter, produce the one-page letter (scheduled, isolated runner). Passes synthetic documents and one real VIDA letter | [pyHanko](https://github.com/MatthiasValvekens/pyHanko) 0.38.2 | MIT |
| 🟡 | Name match switch | On. A real VIDA letter passed; no applicant's own certificate has gone through yet, and CPU time is unmeasured (CODEBASE.md, part 5) | — |

Full signing platforms (DocuSeal, Documenso, LibreSign, OpenSign) were not chosen: they need their own server and do not
confirm the signer's identity.

## Backend review and repair (started 2026-12-26)

A full backend review found faults that are being repaired in six parts, released one at a time:
1. ✅ Publishing and the new-brand review queue
2. ✅ Automatic publishing with honest labels, declarations, report link and rules page (released)
3. 🟡 Brand proof upload and automatic check (rebuilt as a holder name match; switched off until a real certificate and a real signed letter are tested)
4. ❌ Private data handling
5. ❌ Sign-in and roles
6. ❌ Premium, payments, email, uploads and sync jobs

A part counts as done when its acceptance tests pass, including one on real data, and no blocking finding is open.

## Feature status (checked 26 December 2026)

✅ built · 🟡 built partly or has a fault · ❌ not built. Checked against the code and the public pages; not every flow was clicked through. Change the symbol in the same commit that changes the feature. Differences between documents and site are tracked in [CONFLICTS.md](CONFLICTS.md).

### Public directory and discovery

- ✅ Homepage presents the directory, free brand listing, Premium path and site statistics.
- ✅ Canonical directory at `/peluang-usaha/` lists all 197 published listings.
- ✅ Directory search and combined filters for category, city, capital, status and sort.
- ✅ Directory filter state is carried in the URL so a filtered view can be shared.
- ✅ Category index and per-category landing pages with counts and editorial guidance; sparse categories are noindex.
- ✅ City landing pages and city index generated from recorded locations.
- ✅ Capital-range landing pages and capital index.
- ✅ Old directory, category and top-level category URLs redirect to the canonical directory or category route.
- ✅ Cards with no image use a neutral text/initial placeholder instead of a missing image.
- ✅ Directory cards show brand, category, capital/BEP/year facts, status, detail link, save and compare controls.
- ✅ Sorting by recommendation, popularity and A-Z; popularity uses a quality proxy rather than real traffic.
- ✅ Directory cards link to flat brand detail pages under `/peluang-usaha/[slug]`.

### Franchise detail pages

- ✅ Brand detail page generated from the site database with facts, contact, claim and owner paths.
- ✅ Unclaimed brands keep public contact data, are labelled as public/unclaimed and show a claim call to action.
- ✅ Buyer tabs: Profil, Detail, Investasi, optional Support, optional Premium/Galeri/Brosur/FAQ and Kontak.
- ✅ Brochure reader shows one page at a time with previous/next and keyboard navigation.
- ✅ Brochure PDF download is built in the visitor's browser with a Franchisee.id watermark.
- ✅ Premium detail pages add a lead/contact panel and Galeri/Proposal/FAQ tabs when data exists.
- ✅ Save and compare controls on cards and detail pages; anonymous users are sent to login first.
- ✅ Each listing page declares its own extensionless address for search engines
- ✅ Listing addresses use no trailing slash; folder pages use one, matching their canonical and the sitemap

### Buyer tools, content and legal pages

- ✅ Buyer tools page with budget matcher, BEP calculator and quick links to capital, category and city pages.
- ✅ Comparison page for 2 to 4 brands using browser storage, no server account needed.
- ✅ Budget, BEP and comparison choices are kept as optional buyer context and attached to a later inquiry.
- ✅ Privacy-safe interaction events for listing views, contact clicks and saves, with sampling/dedupe and a daily browser budget.
- ✅ Premium promo ribbon on high-intent pages with a per-visitor daily view cap.
- ✅ Public Privacy Policy and Terms of Service pages with reciprocal links and Franchisee.id styling.
- ✅ Real 404 page with recovery links.
- ✅ Sitemap and robots file list the public pages only
- ✅ Seven legacy article pages are live under `/artikel/`.
- ✅ 96 article planning packets and the article catalog exist in the repository.
- ❌ Public `/artikel/[slug].html` pages built from the 96 planning packets are not built; live `/artikel/` still shows the legacy posts.

### Accounts, sign-in and registration

- ✅ Custom login, registration, password recovery and Google sign-in surfaces.
- ✅ `/register` redirects to `/login/?mode=register`.
- ✅ Public registration asks for the account role before starting and syncs the chosen role after login.
- ✅ Hidden callback route handles the Google sign-in return.
- ✅ Roles are stored and checked in the site database; admin can satisfy protected checks while staff stays limited.
- ✅ Sign-in service webhooks sync user create/update/delete into the site database.
- ✅ Admin-only role changes and a repair/backfill endpoint for role metadata.
- ✅ Bootstrap admin/staff access by email grant before first login.
- 🟡 Navbar sign-in state works on directory, login, registration, Premium and profile pages, but the homepage and article page still show old Login/Daftar links and do not load the auth navbar.
- ✅ `/daftar` requires a signed-in account, opens the requested role tab, locks known identity fields and sends completed users to `/profil/`.
- ✅ Franchisee registration is a two-step form with all fields listed in the form schema.
- ✅ Franchisor registration is a five-step progressive form that keeps every preserved field.
- ✅ Franchisor form autosaves drafts and claim state in the browser and restores them within their time limits.
- ✅ Claim tab searches unclaimed brands, pre-fills the franchisor form and keeps claim mode in the browser.
- ✅ Existing brand name check shows an early notice and lets the applicant claim an unclaimed listing or open the existing page.
- ✅ A claim submission creates a pending claim and private profile only; it does not change the public listing or owner.
- ✅ A new brand submission stays private in `pending_review` with a draft publication and a review row until an admin decides.
- ✅ Admin claim review requires written evidence, assigns ownership and queues a page rebuild on approval; rejection leaves the listing unchanged.
- ✅ Admin new-brand review requires written evidence and assigns ownership and publication together on approval.
- ✅ Form submissions require a signed-in account and the right site role; all writes go to the site database.
- ✅ Franchisee profile write with duplicate email/WhatsApp guard.
- ✅ Staff/admin test-data create and clear actions.
- ✅ Registration page uses plain Indonesian for its link fields and hints.

### Profile center

- ✅ Protected `/profil` shell; anonymous visitors are redirected to login.
- ✅ Role-aware tabs: Ringkasan, Akun, Franchisee, Peluang Saya, Franchisor, Listing, Leads, Analytics, Membership and Klaim.
- ✅ Account name and email are edited one field at a time; password add/change uses the signed-in account session.
- ✅ A user can add the missing public franchisee or franchisor role.
- ✅ Franchisee profile edit, recommendations with budget-fit labels, saved opportunities, inquiry history and one-click inquiry.
- ✅ Saved opportunities persist across devices; public save buttons write to the same list.
- ✅ Franchisor brand profile, owned listing, Area Listing, publication distribution and claim history.
- ✅ Published owner listing, brand profile and media changes become a pending admin review proposal; unpublished changes save directly.
- ✅ Owner logo, cover and proposal uploads go to file storage with type/size checks.
- ✅ Franchisor lead inbox with contact shortcuts and lead status update.
- ✅ Owner analytics: 30-day and total views, saves, inquiries, contact clicks and conversion rate.
- ✅ Membership tab for orders, payment instructions, proof upload, confirmation, renewal, readiness and notifications.
- ✅ Account email changes only to an address already verified on the sign-in account

### Premium membership

- ✅ Public `/premium/` page with Rp 3.000.000/year price, benefits, add-on prices, steps and FAQ.
- ✅ Manual transfer order with unique code, 24-hour window, payable amount and admin-managed payment instructions.
- ✅ Optional QRIS image upload for payment instructions by admin.
- ✅ Proof-of-payment upload for JPG/PNG/WebP/PDF up to 3 MB into file storage.
- ✅ Admin payment review: approve/reject, one-year subscription, Premium tier, network site publication and page rebuild queue.
- ✅ Renewal window, renewal orders, expiry after grace, 30/14/7/1-day reminders, annual reports, multi-brand discount and promo ribbon settings.
- ✅ Premium funnel events, owner/admin notifications and queued email records.
- ✅ Protected email worker sends queued Premium email through Resend and runs on a 30-minute GitHub schedule.
- ✅ Admin Premium Operations panel: funnel, payment method/settings forms, notifications, reports, renewals and email queue retry/cancel.
- ❌ Automated payment gateway/webhook activation (Midtrans, Xendit or Duitku).
- ❌ New-inquiry email notification to the brand owner and lead CSV export.

### Admin and staff dashboard

- ✅ Protected `/dashboard/` shell for staff/admin with ten tabs: Outreach, Pipeline, Data Quality, Review, Leads, Publikasi, Premium, Sistem, Integrasi and OCR.
- ✅ Dashboard header account actions: Ganti akun and Keluar, with cache clear and retry feedback.
- ✅ Outreach worklist: Google Contacts save, WhatsApp links, sent confirmation, notes, next action, filters and count badge.
- ✅ Pipeline Kanban with shared stages, drag/drop, conversion summary, overdue/follow-up badges and required Burned reason.
- ✅ Separate staff Google Contacts connection, encrypted tokens, existing-contact check, duplicate-phone skip and per-contact results.
- ✅ Data Quality refresh and persistent quality checks with normalized contacts.
- ✅ Review tab: guided edit suggestions, admin field-by-field approval, new-brand review, claim review, pending edit review and Area Listing editor.
- ✅ Trusted staff auto-approval rules can apply an edit directly while keeping the audit record.
- ✅ Leads summary and network publication controls per site.
- ✅ System tab: publish queue, health, traffic guardrail, staff edit policy and migration ledger reconcile.
- ✅ Integrasi tab with step-by-step setup for Google Contacts, OCR provider, OCR scheduler, Premium email and publish automation.
- ✅ Masked Auth Debug panel on the locked dashboard.
- ✅ OCR tab: provider priority and encrypted credentials, scheduler config, batch runs, dry run, retry, no-text resolution, result search, enrichment review bundles and run lease.
- ✅ Protected OCR worker endpoint with shared secret, preflight support and quota-aware small chunks.
- ➖ Reading the text of an uploaded PDF brochure at upload time was removed on 2027-01-02: it cannot finish within the processing time a request gets on the free plan.
- ✅ Every upload has a size limit, shown next to the picker and enforced in the page and on the server.
- ❌ AI extraction job, supplemental proposal insights table and extra public tabs (Paket & Investasi, richer Proyeksi, Operasional, Dukungan Mitra, Produk/Layanan, Legal & Bukti).
- ❌ Optional GitHub Actions cron for OCR worker and `OCR_WORKER_ENABLED` variable.
- ❌ Admin-only manual deploy endpoint for urgent publishing.

### Backend services and data

- ✅ Public `/get-franchises` feed returns published public fields only, refuses the franchisee export and refuses the old Sheets source.
- ✅ Public-safe `/brand-match` lookup for an existing brand name.
- ✅ Protected `/profile-data` read and action endpoint for profile, listing, role, saved, inquiry, lead and Premium actions.
- ✅ Protected upload endpoints for owner media, Premium proof and admin payment QRIS image.
- ✅ Public promo, Premium event and product event endpoints with caching and dedupe.
- ✅ Auth endpoints: `/auth-config`, `/auth-sync`, `/clerk-webhook`, `/user-role`, `/sync-clerk-metadata`.
- ✅ Committed schema migrations 0001–0047, CSV importer and location sync script.
- 🟡 Build makes the static pages and sitemap from a saved copy of listing data; nothing refreshes that copy yet
- ✅ Rebuild queue helper coalesces active requests, recalculates pending counts and fans out to every published site.
- ❌ A published listing appears on the public site without a manual step
- ✅ Asset cleanup outbox records failed file deletions and a scheduled workflow drains it.
- ✅ Focused regression checks cover auth status, claim flow, new-brand review, owner edit review, directory, OCR, Premium lifecycle and static export.

### Screens (owner rules)

- ✅ One top bar and footer on every public and account page; `/profil` in the theme’s own style (30 December 2026).
- ✅ Screen check of 30 December 2026: top menu reachable at every width, sign-in links in the phone menu, listing warnings aligned, sign-up fields and tool headers aligned on phones, profile tabs open into view.

### Publishing and operations

- ✅ Public page writes queue rebuild requests from dashboard approvals, profile edits, Premium lifecycle and test-data actions.
- ✅ Scheduled publishing: runs, confirms each build against the live site (first full run 27 December 2026); GitHub often starts the timer hours late
- ✅ Publishing limits (daily count, interval) follow the stored settings
- 🟡 Account deletion queues page rebuilds; retirement of the built pages is not yet proven
- ✅ Premium email worker GitHub workflow calls the protected endpoint every 30 minutes and on manual dispatch.
- ✅ Asset cleanup GitHub workflow drains the cleanup outbox every 30 minutes and on manual dispatch.

### Account deletion and blocking

- ✅ Deletion page lists consequences, shows the contract, requires the phrase `HAPUS AKUN SAYA`, full name, acknowledgement and drawn signature.
- ✅ Server checks the phrase and current acknowledgement/contract versions, validates the signature payload, blocks every verified email and erases personal rows in one batch with the block and terminal events.
- ✅ Erasure archives a proven owner's brand, hides its publications, clears contact/media fields and queues rebuilds; unproven brands stay.
- 🟡 Deletion response still reports success without exposing `cleanupPending`; incomplete media cleanup is not shown to the user or operator.
- ❌ Admin can unblock and restore a brand after erasure: the page promises it, but only a helper exists and there is no dashboard action or restore path.

### Not built, for later

- ❌ Gallery image uploads for owners.
- ❌ Weekly content workflow.

## Forms and phone views (2026-12-30)

- ✅ Every form field cleaned and checked by one rule set in the browser and on the server, with a build gate.
- ✅ Terms and rules open in a window on pages with a form.
- ✅ Phone views planned and built page by page (`docs/ux/mobile/README.md`).
