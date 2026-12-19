# Multitable display values and comment authors

## Read and export

Views and record details show creation and modification times and actor names. System fields are filled after filtering, sorting and paging. Search, filters and sorting on system fields keep their current behavior.

Full-view CSV and XLSX exports now show linked record titles, person names and attachment filenames instead of internal IDs. Creator and last editor columns (`createdBy` and `modifiedBy`) change from user IDs to names. Lookup and rollup columns now include their calculated values.

A saved filter can use a linked or calculated value even when the download omits that column. Existing read masks are preserved. Date formatting, the row limit and selected-row downloads stay the same. A missing name displays as “Unknown user” or “未知用户”. Downloads use the request language.

## Comments

Signed-in readers see active authors’ names on comments they can read, including replies, editing and reply prompts, and the inbox. Missing names use the same localized fallback. Mention suggestions stay the same.

API token responses and live notifications omit author names. An open comment panel reads the updated list again under the signed-in account.

## Acceptance

Check the grid, a downloaded CSV and an open conversation in Chromium, Firefox and WebKit. Test both file formats with and without saved filters, including missing names in both languages. The pull request tracks browser and CI results. No production or customer-data tests are planned.
