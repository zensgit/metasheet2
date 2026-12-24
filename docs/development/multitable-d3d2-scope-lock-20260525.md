# Multitable D3d-2 — Scope Lock (final, 2026-05-25)

Locks D3d-2 scope **before** implementation. This is a standalone artifact (not folded into
the golden matrix) because D3d-2's main value is not "more tests" — it is **pinning the real
permission model** so future reviewers/implementers don't re-litigate it. Predecessor: D3d-1
real-DB golden matrix (#1827, `4ca98cda1`). Source: benchmark v2 §9 #3 / Gap 7.

> Revision note: the scope was narrowed twice during the lock (view-access and sheet both turned
> out to be non-gates). This final version reflects the model **as the code actually behaves**,
> verified against the loaders/routes (§2). No product code is changed.

---

## 0. Systemic finding — the multitable permission model is annotation-rich, enforcement-thin

Verified across four classes: the model is **grant-additive at read**, with **denial only via
field-projection or write-intersection**. The COMPLETE set of real deny-gates:

1. **Field masking** — `field_permissions.visible=false` (export + view-data projection). D3d-1 proven.
2. **Field via member-group** inheritance — mechanically identical (D3d-1 deferred this path).
3. **Sheet write-intersection** — a base-write user holding a read-only sheet row loses write.
4. **Record write-own** — write-own scope + non-creator is blocked.

Everything else — **view-access `canAccess`, sheet-read, record-read** — is a frontend **annotation**
the backend does **not** enforce. A reviewer must NOT flag any of these as a gap or leak:

- **`view-access` is a whitelist annotation the backend does NOT enforce.** `meta_view_permissions` is
  **view-wide whitelist** (`loadViewPermissionScopeMap`): a view with ANY assignment + an ungranted user →
  `hasAssignments=true, canRead=false` → `canAccess=false`. **But GET /view 403s only on base
  `capabilities.canRead`, never on `canAccess`** — data is returned regardless. `canAccess` is advisory.
  (Corrected: an earlier draft wrongly said `canAccess` is "always true"; it varies with the whitelist,
  but is never *enforced* — the non-gate point is "data returned regardless", not a constant value.)
- **Sheet/record read** are different: those loaders are **per-user grant-additive** (not view's whitelist),
  so an unmatched user falls through to base capability → 200. "Others have a sheet/record row, so I'm
  denied read" is not a semantic there.

If a future change *wants* read-deny or view-access gating, that is a **product model change**
(separate proposal), explicitly out of D3d-2.

> **Note, 2026-12-24 — view configuration is now enforced (owner decision).** `canConfigure` is no longer
> only an annotation. One helper, `canConfigureSharedViewForAccess` (`multitable/permission-service.ts`; the
> rule itself is `canConfigureSharedView` in `permission-derivation.ts`), decides who may change a view's
> shared configuration: a view with **no** assignment is unchanged (`canManageViews`); a view **with**
> assignments needs `canManageViews` **and** a write or admin grant on that view. A platform administrator and
> an actor with `canManageSheetAccess` on the sheet are not held by the per-view grant, so a view cannot be
> locked for everyone. `canManageViews` stays the floor for all of them.
> Routes that answer 403 through it: `PATCH /views/:viewId`, `DELETE /views/:viewId`,
> `PUT /views/:viewId/permissions/:subjectType/:subjectId`, `PATCH /sheets/:sheetId/views/:viewId/form-share`,
> `POST …/form-share/regenerate`, and `config-restore-preview` / `config-restore-execute` of a **view**
> revision. Not changed: creating a view, the personal view config, record writes, exports, and every read —
> **`canAccess` is still an annotation and `GET /view` still returns data regardless**, exactly as written
> above. A member with a `write` grant keeps what they could do before, deleting the view and editing its
> grants included. `deriveViewPermissions` now reports `canConfigure` / `canDelete` as true for the two
> administrator classes so the annotation agrees with the server. Goldens:
> `tests/integration/multitable-view-config-enforcement-realdb.test.ts`.

---

## 1. Locked scope

Non-admin user (`roles:['member']`); real DB; dedicated CI step; real endpoints. **Read-deny is not
tested** (no such semantic). "result" below = the asserted contract.

### Real deny-gates (asserted)

| case | seed | endpoint | asserted result |
|---|---|---|---|
| **field / inherited-via-member-group** | `field_permissions(member-group, visible=false)` + `platform_member_group_members` | GET export-xlsx | field masked (header + cells) |
| **sheet / inherited** (control) | no sheet row, base `multitable:write` | PATCH /records | **200** |
| **sheet / granted** (control) | matching sheet row `spreadsheet:write` | PATCH /records | **200** |
| **sheet / write-downgraded** (gate) | base `multitable:write` + matching sheet row `spreadsheet:read` only | PATCH /records | **403** (write intersected away) |
| **record / write-own — own** | write-own sheet scope, record `created_by = user` | PATCH /records | **200** |
| **record / write-own — not-own** (gate) | write-own sheet scope, record `created_by = other` | PATCH /records | **403** |

### Non-gates (live assertion for view-access per option (b); documented for reads)

| case | assertion / disposition |
|---|---|
| **view-access** | **one live assertion**: with a view perm row for another user (whitelist), our ungranted user gets `viewPermissions[viewId].canAccess === false` **AND GET /view still returns data** (locks "annotation, not enforced" — `canAccess` reflects the whitelist but the backend does not gate data; guards against a future implicit 403 or false-leak report) |
| **sheet-read** | documented non-gate: per-user grant-additive, no whitelist deny. No assertion. |
| **record-read** | documented non-gate: grant-only `access_level`, no deny. No assertion. |

## 2. Enforcement reality (verified — so the matrix is honest)

- **field / member-group** → `loadFieldPermissionScopeMap` matches `subject_type='member-group'` via
  `platform_member_group_members`; `deriveFieldPermissions` masks `visible=false`. Export applies it
  (D3c fix). Real.
- **sheet** → `loadSheetPermissionScopeMap` (permission-service.ts:636-699) is **per-user**; unmatched
  user → no scope → `applySheetPermissionScope` returns base capabilities (NOT a deny). With a row,
  `scopedCanWrite = base.canWrite && scope.canWrite`; a read-only row strips write → PATCH base gate
  `if (!capabilities.canEditRecord) sendForbidden` (univer-meta.ts ~6791) → **403**. Read never denied.
- **record write-own** → `deriveRecordRowActions`: under `requiresOwnWriteRowPolicy` (write-own scope),
  `canEdit = canEditRecord && isCreator`. `ensureRecordWriteAllowed` at PATCH/DELETE → non-creator **403**.
- **view-access** → `loadViewPermissionScopeMap` is **view-wide whitelist** (any assignment →
  `hasAssignments=true`; ungranted user → `canRead=false` → `canAccess=false`). But
  `deriveViewPermissions.canAccess` is surfaced only in the response `viewPermissions` field
  (univer-meta.ts ~6098); GET /view has **no `403`/data-block on `canAccess`** → data returned
  regardless. Whitelist annotation, not enforced.

## 3. Rules (locked)

- **Test/acceptance only.** No `rbac/service.ts` / `auth` / enforcement / model code. Sole non-test
  edit = extending the dedicated CI step.
- **New-leak rule:** only a **real gate failure** stops as RED evidence (separate fix PR, not folded) —
  i.e. `sheet/write-downgraded` or `record/write-own — not-own` returning **200**, or a masked field
  appearing. A **non-gate returning data is the expected contract**, never RED.
- **Read-deny** (sheet / record / view): out of scope; documented as the model's current contract.

## 4. CI + verification

- Extend the existing dedicated `plugin-tests.yml` step (DATABASE_URL hard guard, after `db:migrate`,
  `vitest.integration.config.ts`) to also run the D3d-2 file. Same non-skip discipline + sentinel.
- Verification = real CI "ran N / skipped 0" cited from the dedicated step (no pre-CI pass claims).
- **Output:** consolidated `permission-matrix-golden-20260525.md` merging D3d-1 + D3d-2, **including a
  "model observation: annotation-rich, enforcement-thin" section** (§0 above) so the contract's shape
  is explained, not just listed.

## 5. Out of scope / deferred

- view-data access **gating**, per-record / per-sheet **read-deny** model (product model changes).
- Anything touching central RBAC/auth.
