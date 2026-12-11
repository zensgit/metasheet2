# Multitable cursor pagination

Unsorted record lists and full-sheet exports can continue past the first page. Unsorted cursors bind the record ID. Sorted cursors bind the sort value and record ID. Pagination uses the existing ordering, one extra row to detect another page, and the existing cursor format.

Verification covered the cursor unit tests, three-page record lists in default and ascending field order, and a 5,001-row CSV export on PostgreSQL. Workbook export coverage used the 120-row fixture. A multi-page workbook export remains unverified.
