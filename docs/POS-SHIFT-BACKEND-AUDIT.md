# Stage 4 POS and Shift Backend Migration Audit

## 1. Executive Summary

POS bill, payment, cashier-shift, cash-drawer adjustment, void-request, approval-decision, and atomic Walk-in-and-bill writes now use authenticated Express routes. The routes reuse the Stage 1 request validators, staff authentication, role middleware, shared API errors, and the Stage 2/3 service-role gateway pattern. PostgreSQL remains the authority for prices, calculated totals, transaction state, shift ownership, idempotency, deposit application, cash change, and existing transactional side effects.

Migration 067 adds server-only wrappers, removes browser execution from the migrated write RPCs, and revokes direct browser table DML for POS financial records. The migration and its acceptance script are present but were not applied to a live Supabase project as part of this work.

## 2. Files Modified

- `.env.example` — POS amount ceiling and rate-limit configuration.
- `docs/API-REFERENCE.md` — POS API paths, transaction behavior, and gateway notes.
- `docs/EXPRESS-BACKEND-SETUP.md` — POS endpoint, validation, configuration, and rollout guidance.
- `docs/SUPABASE-SETUP.md` — migration 067 and acceptance instructions.
- `frontend/supabase-config.js` — authenticated API adapters for in-scope writes; preserves success-only realtime hints and idempotency keys.
- `package.json` — includes POS API tests in `npm test`.
- `server/app.js` — mounts the POS router with request throttling.
- `server/pos/routes.js` — new authenticated POS route and validation layer.
- `server/validators/schema.js` — repairs nested array-item schema validation required to validate bill extras using the shared Stage 1 framework.
- `supabase/067_pos_api_gateway.sql` — new service-role-only wrappers and browser privilege revocations.
- `supabase/067_pos_api_gateway_acceptance.sql` — new privilege/read-access acceptance checks.
- `tests/server/pos-api.test.js` — new route, role, invalid-input, and successful-write coverage.
- `tests/supabase-config.test.js` — asserts frontend adapters use the backend rather than direct write RPCs.
- `docs/POS-SHIFT-BACKEND-AUDIT.md` — this report.

## 3. POS Operations Migrated

- Create and update open POS bills, including guest counts, discounts, extra lines, and table/reservation references.
- Record bill payment and close bills through the existing atomic Phase 3 database workflow.
- Submit bill-void approval requests.
- Approve or reject bill requests; closed-bill cash refunds remain part of the existing database transaction.
- Seat a Walk-in and open its unpaid bill through Express. This is the existing combined POS operation; its reservation/table side effects remain inside the same PostgreSQL transaction and no general reservation or table endpoint was migrated.

POS totals are not accepted from the browser. The API rejects unrecognized request fields, and PostgreSQL continues recalculating prices and totals from the trusted catalog.

## 4. Shift Operations Migrated

- Shift opening and opening cash.
- Shift closing and counted closing cash.
- Paid-in and paid-out cash drawer adjustments.
- Duplicate shift opening continues to be rejected by the database's existing uniqueness/business-day checks.
- A repeated shift close is now returned as an `INVALID_STATE` conflict instead of being treated as another successful close. Cash movements and bill payments retain their existing idempotency behavior.

## 5. New API Endpoints

All routes require `Authorization: Bearer <Supabase access token>`.

| Method and path | Roles | Operation |
| --- | --- | --- |
| `POST /api/pos/shifts` | Administrator, Manager, Receptionist | Open a shift. |
| `POST /api/pos/shifts/:shiftId/close` | Administrator, Manager, Receptionist | Reconcile and close a shift. |
| `POST /api/pos/shifts/:shiftId/cash-movements` | Administrator, Manager, Receptionist | Record paid-in or paid-out cash. |
| `POST /api/pos/bills` | Administrator, Manager, Receptionist | Create or update an open bill. |
| `POST /api/pos/bills/:billId/close` | Administrator, Manager, Receptionist | Record payment and close a bill. |
| `POST /api/pos/bills/:billId/void-requests` | Administrator, Manager, Receptionist | Request bill void approval. |
| `POST /api/pos/approvals/:approvalId/decision` | Administrator, Manager | Approve or reject a bill request. |
| `POST /api/pos/walk-ins` | Administrator, Manager, Receptionist | Run the atomic Walk-in seating and bill operation. |

## 6. Validation Rules Added

- Currency inputs must be finite numeric values, non-negative where allowed, no greater than `POS_MAX_CURRENCY_AMOUNT`, and limited to two decimal places. The configuration cannot exceed the PostgreSQL `numeric(12,2)` ceiling; its default is `9999999999.99`.
- Cash drawer movements must be strictly positive and use `paid_in` or `paid_out`.
- Bill guest counts must be non-negative integers; each total is capped at 1,000.
- Extra lines are limited to 100; quantities must be positive, no greater than 10,000, and have at most two decimal places.
- Required idempotency keys and text lengths are validated before writes.
- Selected discounts require a reason. Void requests require a reason, and rejected approvals require a decision reason.
- Walk-in payloads validate date/time shape, guest totals, table ID, contact lengths, email format, phone digit count, and idempotency key.
- Malformed JSON, unknown fields, incorrect types, missing values, and over-limit values use the shared standardized API error response.
- Nested array item schemas now validate their individual fields using the existing shared schema validator.

## 7. Business Rules Added

- Roles are checked at the Express route and rechecked against the active database profile by each gateway wrapper.
- Existing PostgreSQL logic remains responsible for duplicate-open-shift and business-day rules, current shift state, shift ownership, cashier/bill ownership, open-bill and pending-approval close blockers, duplicate payment/movement idempotency, discount eligibility, and active catalog references.
- Repeated shift close returns HTTP 409; a duplicate opening remains a database conflict.
- POS totals are calculated in PostgreSQL. The API does not trust or accept client-calculated totals.
- Reservation deposit application, table cleanup, reservation completion, and cash refunds continue to occur only as existing transaction side effects.

## 8. Security Improvements

- Browser financial writes now cross Express staff authentication, role validation, strict request validation, and rate limiting before reaching service-role-only database wrappers.
- Database wrappers verify `auth.role() = service_role`, call the existing `costtrack_api_require_staff` active-profile/role guard, and invoke the existing authoritative transaction functions.
- Authenticated and anonymous roles lose execution of the migrated shift, bill, payment, void, approval, and Walk-in write RPCs.
- Direct browser INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER privileges are revoked on `pos_shifts`, `pos_cash_movements`, `pos_bills`, `pos_bill_lines`, `pos_bill_payments`, and `pos_bill_approvals`. Existing authenticated read grants remain.
- The frontend emits its existing `pos-updated` Socket.IO hints only after a successful API response. These payloads remain sanitized invalidation hints; they do not apply financial changes or replace the database transaction.
- `POS_RATE_WINDOW_MS` and `POS_RATE_LIMIT` configure POS request throttling.

## 9. Example Accepted Requests

Open a shift:

```json
{
  "openingCash": 5000.00,
  "notes": "Opening float"
}
```

Create a POS bill:

```json
{
  "billId": null,
  "customerName": "Walk-in guest",
  "notes": "",
  "reservationId": null,
  "adultCount": 2,
  "seniorCount": 0,
  "kidsCount": 0,
  "compedCount": 0,
  "discountId": null,
  "discountReason": "",
  "extraLines": [
    { "line_id": null, "charge_item_id": "CHARGE-1", "quantity": 1.5 }
  ],
  "idempotencyKey": "POSCREATE-unique-key",
  "tableId": null,
  "chargeExtraPax": false
}
```

Record a cash drawer movement:

```json
{
  "movementType": "paid_out",
  "amount": 250.00,
  "reason": "Petty cash",
  "idempotencyKey": "POSMOV-unique-key"
}
```

## 10. Example Rejected Requests

- Opening cash `-10`, `20.001`, a string `"100"`, or a value above the configured ceiling.
- A cash movement with type `refund`, amount `0`, empty reason, or missing idempotency key.
- Guest counts such as `adultCount: -1`, a non-integer count, or totals above 1,000.
- Extra quantity `0`, `10000.01`, a string, more than two decimal places, or a new line without a charge item.
- A new bill without an idempotency key, a selected discount without a reason, or a client-supplied `total` field.
- Negative, malformed, or over-limit tender; a shift close with invalid cash or an invalid state.
- A rejection decision without a reason or an approval decision by a Receptionist.
- Malformed JSON, unknown fields, or Walk-in contacts/counts that do not meet the server-side rules.

## 11. Direct Write Paths Removed

Migration 067 revokes browser execution of:

- `pos_open_shift`, `pos_close_shift`, and `pos_record_cash_movement`.
- `pos_save_bill_phase3`, `pos_close_bill_phase3`, `pos_request_bill_void_phase3`, and `pos_decide_bill_approval_phase3`.
- `pos_seat_and_open_walkin`.
- The legacy underlying bill save/close/void/approval write RPCs.

It also revokes direct table DML for the POS financial tables listed in Section 8. The browser adapters for these operations now call the Express API. Migration execution and the acceptance script are still required before those database-level protections take effect.

## 12. Remaining Risks

- Migration 067 and its acceptance script have not been run against a Supabase project. Live function signatures, grants, existing data, and RLS behavior must be confirmed by running the script in a development project first.
- The backend/frontend and migration need a coordinated rollout. An old browser build will fail after its direct RPC privileges are revoked.
- Reservation deposits (`pos_record_reservation_deposit`, `pos_reservation_deposit_decision`) and stale-booking resolution remain direct Supabase reservation workflows. Stale-booking refunds can create cash-movement rows as an intrinsic reservation transaction. These are excluded from this stage but should be reviewed in a future Reservations migration.
- POS reads, payment previews, shift summaries, reports, catalog management, and notification actions remain on their existing paths.
- The service-role key remains a high-impact server secret and must never be exposed to the browser or logs.
- Socket.IO events are refresh hints rather than a trusted financial audit stream; database records and audit mechanisms remain authoritative.

## 13. Stage 5 Readiness

The reusable pattern is ready for another bounded migration: authenticated Express route, Stage 1 request schema, route role, existing service-role client, database wrapper that rechecks the actor, direct browser write revocation, privilege acceptance script, focused API tests, and post-success realtime hints.

Before Stage 5, apply and verify migrations 065–067 in a development Supabase project, deploy the API/frontend as a coordinated set, and reconcile the remaining reservation deposit/stale-booking cash side effects if those are included in scope. No Stage 5 module is migrated by this change.

## 14. What Was NOT Changed

- General Reservations, Table Management, Notifications, reporting, and POS catalog administration.
- Reservation deposit receipt/decision flows and stale-booking resolution.
- POS reads, payment preview, shift summary, existing PostgreSQL calculations, transaction functions, pricing, idempotency design, or core RLS read policies.
- Socket.IO authentication, role rooms, event sanitizer, or notification routing.
- Database deployment state; migration 067 is included in the source but was not applied to a live Supabase project.

## Test Results

- `npm test` — 222 passed, 0 failed.
- Targeted POS API, frontend gateway, and Stage 1 validation tests — passed.
- `node --check` on the changed JavaScript files — passed.
- `git diff --check` — passed.
- Supabase acceptance script — added but not executed; a development database was not available for this validation.
