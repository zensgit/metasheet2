# C5 design lock — 2026-12-18

- Keep every existing CI and browser case. Explicitly add mocked `multitable-attachments.api.test.ts` and `multitable-record-form.api.test.ts` to `multitable-db`; their neighboring real-DB files remain selected.
- Add one Playwright case to `multitable-session-switch.e2e.spec.ts`. Start a native calendar drag, switch to another authorized account with the same row ID and version, and verify that dispatching the old drop produces no write request. A fresh drag must issue exactly one patch as the second account and pass API readback. Run on Chromium, Firefox, and WebKit through the existing matrix.
- Update exact editing totals from 4 to 5 session cases and from 33/35 to 34/36 Chromium-WebKit/Firefox cases in the report, unit fixtures, and README.
- Verify both mock suites, the editing report fixtures and the existing PostgreSQL attachment and form suites. Require one attempt per browser case and no skips.
