# Stock preparation project reads · deep pages

`readExistingStockPreparationRows` and `assertTargetSheetHoldsNoForeignActiveRows`
in `stock-preparation-table-actions.cjs` read 1,000 records at a time. The first
uses a physical project field or the entire sheet, the second the entire sheet.
With 5,000 wide rows a sort can spill even on the empty final page.

For bounded deep pages ordered by ID, select the first ID for a whole-sheet
range scan or the exact page of IDs with the original filters. Read the matching
rows on the same sheet in the same statement. Keep the outer order explicit. No changes to permissions, row mapping,
pagination bounds, writes, cursor queries, schema, or server settings.

| Gate | Evidence required |
| --- | --- |
| Query shape | One records statement. Resolve the page boundary or filtered IDs before loading data. Keep the first page, field sorts and unbounded reads on the existing SQL. |
| Correctness | On synthetic PostgreSQL, compare ordered envelopes to the old query including a second sheet, project filters, metadata, locks and empty final pages. Run the actual stock preparation reader. |
| Cost | Compare plans at 4 MiB on 5,000 synthetic rows with 38 fields for offsets 0, 4,000 and 5,000, with and without a project filter. Deep pages must avoid the wide spill. Check full scan timings including deserialization when the target sheet holds most rows and when other sheets dominate. |
| Fresh sheet | Analyze three or four sibling sheets, insert a new 5,000-row sheet and page it before and after analysis. The lateral lookup must use the global record primary key, with sheet checks before paging and after lookup. Compare shared buffer hits. |
