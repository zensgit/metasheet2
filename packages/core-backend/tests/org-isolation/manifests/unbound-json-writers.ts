// MO-S2b E11 closed world: the known writes of bound json columns that no binding of their row holds
// (tests/org-isolation/json-writer-sites.ts), one entry per write: `row | file | enclosing function | id`, the id taken
// from the write's own text (`~n` for identical writes in one function). Final review (2026-12-20): the list used to
// hold one entry per function (279 entries), so a further write beside a listed one went unseen; it now holds every
// write — 323 across the same 279 functions (27 with several writes) and 118 rows. Earlier counts, per function:
// attack round 4 (2026-12-16 report, 2026-12-17 count): 272 functions across 118 rows; 274 across 118 rows after main 89fa743e4, whose #7313 added the
// elearning assignment-results snapshot (meta_fields.property in `provision`, meta_records.data in `writeRows`).
// Attack round 5 (2026-12-19) widened the scan to plugins/, spliced SETs and cast Kysely table names: 278 across
// 117 rows (the attacked rows bound instead; three earlier false positives from `{…} as never` gone).
// Main 1ba6292c4 (eeb876782, batch workflow links; its row is type-bound) added `saveWorkflowLinks`: 279 across 118 rows.
//
// The guard compares this list with what it finds, both ways: a new write outside every binding turns it red, also a
// second write in a function already bound; a write whose text changed gets a new id.
//
// MO-H0 E11 bound all 323: 238 through the declaration that holds them (2026-12-25), the last 85 (2026-12-26) through a
// `write` binding (payload-digest.ts), for the writes in route tables, dispatchers, large services and anonymous handlers
// where no declaration can stand for the write. Nothing is left, so no owner slice has an exception to accept. A new
// write that no binding holds turns the guard red: bind it (and re-read its row's refs). Listing it here again needs the
// row owner's acceptance.
export const UNBOUND_JSON_WRITERS: readonly string[] = []

/** Why a listed row stays unbound; the guard requires one per listed row, naming its functions. */
export const UNBOUND_REASONS: Readonly<Record<string, string>> = {}

// The plan lets a write stay unbound only once the row's owner slice has accepted the reason: 'pending' until that
// slice accepts (or binds) it. The seal slice (MO-S3) must find none pending.
export const UNBOUND_OWNER_ACCEPTANCE: Readonly<Record<string, 'pending' | `accepted: ${string}`>> = {}
