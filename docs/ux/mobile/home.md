# Phone view: home

Routes: `/`

Rules for all pages: [README](README.md). Shared parts: [shared](shared.md).

**Before (live, 390 px wide phone, 2026-12-30):** 11.8 screens; category cards one per row.

| State | What | How it behaves on a phone |
|---|---|---|
| ✅ | Category cards | Two per row. |
| ✅ | Footer, contact buttons | See [shared](shared.md). |
| ➖ | Hero, headline and the two main buttons | First screen already shows what to do next. |
| ➖ | Contact form at the bottom | Fields stack; the sanitizer applies. |
