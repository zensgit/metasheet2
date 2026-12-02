# W3-2A default purchase and expense previews — design lock

Status: LOCKED for this slice. Date: 2026-12-01 (Taipei).
Base: `cdd1f7bcc6`, with the 1A catalog presentation left as staged.
Grounding: `DESIGN-FOR-CLAUDE.md` lines 139–179 and slice plan r2 section 2A.
This lock freezes the v1 preview and its read-only amount example. It does not install, bind, create, or submit either form.

## What this slice is

Template Center shows an internal-approval preview for the stable identities `purchase.request` and `reimbursement.expense`. A local service computes the example line subtotals and totals. The page renders those returned strings and the returned role order. It does not multiply or sum on its own.

The legacy draft presets in `commonTemplatePresets.ts` (`leave`, `reimbursement`, `purchase`, `reimbursement_amount_tier`, `purchase_amount_tier`) stay in that order and keep their payloads. They are a different catalog. This slice does not edit them, the 1A read model, or any create/submit path.

## Frozen amount contract `w3-2a-v1`

| Rule | Frozen value | Example |
|---|---|---|
| Quantity | Integer, 0 through 1000000 inclusive | `2`, `3`, `0` |
| Money scale | 2 decimal places | `10.10`, `0.30` |
| Rounding | Half-up (away from zero on a tie). Non-negative inputs only. Output keeps exactly the scale's digits | `1.005` → `1.01`; `1.004` → `1.00`; `1.225` → `1.23`; `0.05` stays `0.05`; `0.01` stays `0.01`; `0` → `0.00` |
| Money maximum | 9000000000000.00 inclusive, in minor units `900000000000000` | `1000000` × `9000000.00` = `9000000000000.00` |
| Overflow | A product or sum past that maximum is rejected | `1000000` × `9000000.01` |
| Arithmetic | Decimal digit strings and bounded integers. No binary float | `3` × `0.10` = `0.30` |

One or two fractional digits are inside the money precision and normalize to two digits (`10.1` and `10.10` are the same minor value). Three or more fractional digits are a precision rejection, not a silent round of the input (`1.005` is not an accepted unit price). A fractional quantity (`1.5`, `1.0`) is a precision rejection. Negatives, blanks, exponents, and non-numeric tokens are rejected. `NaN` and `Infinity` are not finite.

Line subtotals are rounded (exact, for an integer quantity and a scale-2 price), then summed. Purchase service inputs contain only quantity and unit price. Expense service inputs contain only amount. A supplied subtotal or total is not accepted; its presence is a mismatch rejection (design §177). The service does not compare a forged derived value and then overwrite it.

Purchase example inputs, computed by the service: quantity `2` at `10.10` → `20.20`; quantity `3` at `0.10` → `0.30`; total `20.50`.
Expense example inputs: `12.00` + `3.50` = `15.50`. There is no quantity × price on an expense line.

These numbers are synthetic preview inputs. They are not a production price list.

## Unit

No organization amount-unit column or settings store exists on this base, and this slice adds no migration, no write API, and no database table. The approved source is the optional env setting `APPROVAL_ORG_AMOUNT_UNITS_JSON`, read by `packages/core-backend/src/services/approval-org-amount-unit-source.ts`. It is configuration, not an on/off switch. The no-argument route reads that setting. An operator may leave it unset.

The value is a JSON object whose keys are organization ids and whose values are unit codes. Lookup uses the verified session organization id as an own key, exactly. The key is not trimmed, not case-folded, and not read from the prototype. A config that contains `__proto__`, `constructor`, or `prototype` is invalid before lookup, and those names are not lookup keys. A key that differs by spaces is a different organization. Synthetic fixtures for this contract live in `packages/core-backend/tests/fixtures/approval-org-amount-units/` and contain no credentials.

| Source | Result |
|---|---|
| Unset (`undefined` or `''`), or a valid object with no own key for this organization | `pending_configuration` (待配置), samples returned |
| Own value already matching `^[A-Z]{3}$` | `configured`, that code echoed |
| JSON that does not parse, or a JSON value that is not an object | HTTP 503 `AMOUNT_UNIT_READ_FAILED`, no samples |
| The looked-up own value is not a string | HTTP 503 `AMOUNT_UNIT_READ_FAILED`, no samples |
| The looked-up own string is not already `^[A-Z]{3}$` (including a different case or surrounding space) | HTTP 503 `AMOUNT_UNIT_UNREADABLE`, no samples |
| Empty, untrimmed, or blocked organization id, or a config that contains one of those blocked keys | HTTP 503 `AMOUNT_UNIT_READ_FAILED`, no lookup |

Both errors are unavailable, not the pending state. The source does not guess a currency and does not write.

Missing unit and a failed read are different results. A missing unit still returns the samples, with `unit.status = pending_configuration`. A failed or unreadable unit returns no samples. A request without the verified session organization, or a request that supplies its own `orgId`, does not read a unit.

## Preview contents

Both forms are internal approvals. Purchase does not create an order, a payment, or an external write. Expense review does not mean the money was paid and does not create an external payment.

Purchase fields: purchase type, supplier, budget owner, lines (item, quantity, unit price, subtotal), total, description.
Purchase roles, in order, each unbound: budget owner, department head, purchasing owner.
Expense fields: expense type, occurrence date, lines (detail, amount), total, description.
Expense roles, in order, each unbound: direct manager, finance reviewer.

Role slots stay pending configuration. This preview does not resolve a person. System fields (request number, requester, organization, submission time) stay system-owned.

## Route

`GET /api/approvals/default-catalog/amount-examples` is read-only. It requires the existing authenticated `approvals:read` gate. The organization is `req.authenticatedTenantId` only. The response carries contract `w3-2a-v1`, the unit status, both forms, the role keys, and the computed samples when the unit read succeeds.
