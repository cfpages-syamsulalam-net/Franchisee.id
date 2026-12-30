# Phone view: directory, category and city pages

Routes: `/peluang-usaha/`, `/peluang-usaha/kategori/*`, `/peluang-usaha/kota/*`

Rules for all pages: [README](README.md). Shared parts: [shared](shared.md).

**Before (live, 390 px wide phone, 2026-12-30):** 79.7 screens: 196 brands on one page, filters filled a whole screen.

| State | What | How it behaves on a phone |
|---|---|---|
| ✅ | Brand list | Twenty at a time, then "Tampilkan 20 brand lagi" with the number left. Searching starts again at the top twenty. |
| ✅ | Filters | Search box stays; category, city, capital, status and order open with "Filter dan urutkan", which shows how many are in use. |
| ➖ | Brand card | Order and content kept. |
