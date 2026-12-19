# Calendar defaults, interface text and sample totals

## Behavior

When a calendar has no saved start field, it uses the first date or date-time field in column order. With no such column it shows the field picker. Saved field IDs and the choices in both pickers stay available. After a manual choice is saved, subsequent changes in view settings still apply.

Existing calendars without a saved end field will use the next date or date-time column after the start, or the start itself if there is no later date column. This can also change the automatic title because it skips the start and end columns.

The comment inbox, public form prompts and direct sheet share banner use the interface language. The inbox no longer displays an API path. The public form stops showing a loading prompt when access fails. Comments, names, form content, custom confirmations and server messages stay as supplied.

New sample sheets calculate each product total from its quantity and unit price. The fifth example is a product too. New sheets and bases still include samples by default. Existing rows and formulas are unchanged.

## Acceptance

Check both calendar pickers, English and Chinese prompts, and a new sample sheet before and after changing a quantity. Verify that the formula names both source fields and that both dependencies are saved. Existing read masks are preserved.
