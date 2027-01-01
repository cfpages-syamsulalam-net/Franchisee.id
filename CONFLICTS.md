# Conflicts between the documents and the site

Checked 26 December 2026 against the code and the public pages. ✅ resolved · 🔄 being fixed · ⏳ waiting for an owner decision · ❌ scheduled, not started.

| Status | # | What disagreed | Resolution |
|---|---|---|---|
| ✅ | 1 | Documents call scheduled publishing done; it could not run | Scheduled publishing runs; the first full rebuild was confirmed on 27 December 2026. GitHub starts the timer late, often hours apart |
| ✅ | 2 | A suspended account can become active again at sign-in, against the written rule | Not a fault: the test used a stand-in database that was out of date. On a real database a suspended account stays suspended (27 December 2026) |
| ✅ | 3–6, 14–21, 24 | Out-of-date or contradicting documents (claims, email sending, account deletion, owner edits, Google Contacts, webhooks, feed, rebuild queue, OCR scheduler, brochure PDF, bank details, table name) | Documents corrected to match the code |
| ✅ | 7 | Premium payment publishes at once; one plan said to wait until the listing is complete | Kept publishing at once; plan corrected (owner decision, 2026-12-27) |
| ✅ | 8 | Listing addresses written both with and without a trailing slash | Listing pages use no slash. Folder pages are served with a slash, and since 27 December 2026 their canonical and the sitemap say the same |
| ✅ | 9 | Five pages showed "500+" brands and other counts with no source | Replaced with real counts, filled at each build |
| ✅ | 10 | Sitemap listed the sign-up redirect and an old password page | Removed from the sitemap; the old page now redirects to sign-in |
| ✅ | 11 | Sign-up page shows internal wording and technical field names | Field names and hints rewritten in plain Indonesian (27 December 2026) |
| ✅ | 12 | Some public pages still use the old name "Franchise.id" | Old pages show the current name (27 December 2026) |
| ✅ | 13 | Homepage and article pages do not show the signed-in menu | They do since 27 December 2026; the sign-in scripts load only when someone is signed in |
| ✅ | 22 | The publishing and labelling rules are written but not built | Built and live, except the brand proof check, which is switched off and the site says so; see PRD.md |
| ✅ | 23 | Deletion page promises an admin restore that does not exist | Promise removed from the deletion page and agreement (27 December 2026) |
| ✅ | 25 | Every listing page declared the empty template as its own address | Templates restored; the automated index fix now skips them |
| ✅ | 26 | A newly approved listing never gets a public page: pages are built from a saved copy that nothing refreshes | Rebuilds now refresh the pages from live data; confirmed on 27 December 2026 |
| ✅ | 27 | PRD.md rules 2, 3, 4 and 7 describe an ownership check, a "partly verified" label, a public owner name and a takedown by proof; the part 5 design builds a holder name match without any of them | Rules reworded to the built design on 2026-12-31 (owner approval, 2026-12-30); the feature stays switched off |
