# Stage 5 Reservation and Table Backend Audit

## 1. Executive Summary

Reservation and table-management writes now have authenticated Express routes that reuse the existing Stage 1 validation, staff authentication, role checks, shared API errors, and service-role gateway pattern. The browser adapters route reservation creation/updates/deletes, table layout writes/cleaning, and stale-booking resolution through those routes. The public reservation form continues to use the existing Turnstile-protected endpoint.

Migration `068_reservation_table_api_gateway.sql` adds the database wrappers and closes browser table-DML and legacy mutation-RPC paths. It has **not** been applied to a Supabase project as part of this change; the privilege acceptance script must pass before deployment for database-level bypass closure to be effective.

## 2. Files Modified

- `.env.example`
- `docs/API-REFERENCE.md`
- `docs/EXPRESS-BACKEND-SETUP.md`
- `docs/SUPABASE-SETUP.md`
- `frontend/app.js`
- `frontend/supabase-config.js`
- `package.json`
- `server/app.js`
- `server/reservations/routes.js` (new)
- `supabase/068_reservation_table_api_gateway.sql` (new)
- `supabase/068_reservation_table_api_gateway_acceptance.sql` (new)
- `tests/server/reservation-table-api.test.js` (new)
- `tests/supabase-config.test.js`
- `docs/RESERVATION-TABLE-BACKEND-AUDIT.md` (this report)

## 3. Reservation Operations Migrated

- Authenticated reservation and Walk-in creation.
- Reservation updates, including approval, cancellation, seating/completion transitions, and table assignment.
- Reservation deletion with Manager/Administrator authorization.
- Stale-booking resolution is routed through an authenticated Express endpoint and retains the existing atomic database workflow.
- The public booking form still sends requests to `POST /api/reservations`; Express verifies Turnstile before invoking `public_create_reservation`.

## 4. Table Operations Migrated

- Table creation, layout/capacity updates, and deletion.
- Cleaning-state updates.
- Table assignment availability and capacity prechecks.
- Capacity reductions are checked against active assigned parties. Database triggers remain authoritative for capacity and overlapping two-hour reservations.

## 5. New API Endpoints

| Method and path | Allowed roles | Operation |
| --- | --- | --- |
| `POST /api/staff/reservations` | Administrator, Manager, Receptionist | Create a reservation or Walk-in. |
| `PATCH /api/staff/reservations/:id` | Administrator, Manager, Receptionist | Update, approve/cancel, seat/complete, or assign a reservation. |
| `DELETE /api/staff/reservations/:id` | Administrator, Manager | Delete with optimistic concurrency. |
| `POST /api/staff/reservations/:id/resolve-stale-booking` | Administrator, Manager | Resolve an eligible stale booking. |
| `POST /api/tables` | Administrator, Manager | Create a restaurant table. |
| `PATCH /api/tables/:id` | Administrator, Manager | Update table layout/capacity with concurrency and capacity checks. |
| `DELETE /api/tables/:id` | Administrator, Manager | Delete a table with optimistic concurrency. |
| `POST /api/tables/:id/clean` | Administrator, Manager, Receptionist | Mark a table clean. |

## 6. Validation Rules Applied

- Strict field types and unknown-field rejection using the shared request validation middleware.
- Reservation ID, name/contact formats, text length, enumerated source/status/type, and required guest fields.
- Guest count must be a positive whole number within `RESERVATION_MAX_GUESTS` (default 1,000), and equal adults + Senior/PWD + children.
- Date must be a valid ISO date and cannot be in the past; same-day reservation times must be future times.
- Time must be 24-hour `HH:mm` and fit a two-hour stay between 10:00 AM and 9:00 PM.
- Table IDs, type, area, layout coordinates, and capacity are validated; `TABLE_MAX_CAPACITY` defaults to 1,000.
- Table assignment requires an existing clean-enough table, sufficient capacity, and no known overlapping active booking.
- Update and delete requests use `expected_updated_at` concurrency checks.
- `RESERVATION_API_RATE_WINDOW_MS` and `RESERVATION_API_RATE_LIMIT` configure the authenticated route limiter.

## 7. Business Rules Added

- Reservations have defined status transitions; invalid transitions and table assignment to completed/cancelled records are rejected.
- Reservation contact details are normalized for duplicate checking at the same date and time. A database trigger uses transaction-scoped advisory locks to protect concurrent inserts.
- Existing PostgreSQL triggers remain the final protection for table capacity, two-hour table overlap, lifecycle/history rules, and table deletion constraints.
- Table capacity cannot be reduced below an active assigned party.
- Past reservations are read-only to Receptionists; Manager/Administrator corrections are limited to guest details/notes with a reason.
- Database wrappers re-check staff identity and role before writes.

## 8. Security Improvements

- Reservation and table mutation adapters use authenticated Express requests rather than direct browser table DML.
- Routes authenticate the Supabase bearer token and verify active staff profiles; route roles are checked before business operations.
- Service-role database wrappers are not executable by `anon` or `authenticated`.
- Migration 068 revokes browser `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `REFERENCES`, and `TRIGGER` privileges on reservations and tables; it also revokes direct browser execution of legacy table-cleaning and stale-booking mutation functions.
- Authenticated read access is retained. Public reservation submission remains protected by Turnstile and its service-role-only RPC.
- Successful browser adapter operations continue to publish collection/realtime change signals.

## 9. Example Accepted Requests

`POST /api/staff/reservations` (with a valid bearer token):

```json
{
  "id": "RS-NEW1",
  "name": "Example Guest",
  "email": "guest@example.com",
  "phone": "",
  "reservation_date": "2027-01-15",
  "reservation_time": "18:00",
  "guests": 3,
  "adults": 2,
  "senior_pwd_count": 0,
  "children": 1,
  "source": "Website",
  "occasion": "",
  "status": "Pending",
  "preference": "",
  "request": "",
  "table_id": null,
  "type": "Reservation",
  "actual_covers": null,
  "last_correction_reason": "",
  "package_charge_item_id": null,
  "package_tier_id": null,
  "package_pax_count": null,
  "package_override_reason": ""
}
```

An eligible reservation can be assigned a table by `PATCH /api/staff/reservations/:id` with the full reservation fields, `table_id`, and the current `expected_updated_at` value. A table assignment succeeds only when the table has capacity and no conflicting booking exists.

## 10. Example Rejected Requests

- `guests: -1`, a non-integer guest count, or guest totals that do not equal the category sum → `422 VALIDATION_ERROR`.
- `reservation_date: "2027-02-30"` or a date in the past → `422 VALIDATION_ERROR`.
- A malformed/out-of-hours time, including `"25:00"` → `422 VALIDATION_ERROR`.
- Assigning a party of 5 to a 4-seat table, or assigning a table with an overlapping booking → `422` / `409` conflict response.
- A duplicate active reservation contact at the same date/time → `409 RESERVATION_CONFLICT`.
- A Chef/Kitchen Staff request or missing bearer token → `403 FORBIDDEN` / `401 AUTHENTICATION_REQUIRED`.
- A stale `expected_updated_at` value → `409 CONCURRENT_MODIFICATION`.

### Test Results

- `npm test`: 235 passed, 0 failed.
- `node --check`: passed for changed JavaScript files.
- `git diff --check`: passed.
- Focused reservation/table API tests: 12 passed, 0 failed.
- Supabase migration acceptance: not run; no target database was available.

## 11. Direct Write Paths Removed

- Frontend reservation `upsert` and `remove` now call the reservation API.
- Frontend table `upsert`, `remove`, and cleaning actions now call the table API.
- Stale-booking resolution now calls the authenticated reservation API; its listing path remains read-only.
- Migration 068 encodes the database privilege and legacy-RPC revocations. **Those database revocations are pending application and acceptance testing against the target Supabase project.**
- Reservation deposit recording and deposit decisions still call their existing Supabase RPCs; they were not part of this stage's listed scope.

## 12. Remaining Risks

- Until migration 068 and its acceptance script are applied successfully, old browser database grants may still permit direct reservation/table writes. Do not deploy the changed frontend without that database rollout.
- No live Supabase project was available for migration execution, trigger verification, or end-to-end testing.
- Reservation-deposit recording/decisions remain direct browser-to-Supabase RPC operations and need a separately scoped migration if they are to move behind Express.
- The Express rate limiter uses its configured default in-process store; horizontally scaled deployments should use a shared store if a cluster-wide limit is required.
- Existing authenticated read policies and data exposure were not redesigned in this migration.

## 13. Stage 6 Readiness

The reusable API pattern, role checks, validators, frontend gateway adapters, and SQL acceptance checks are in place. Stage 6 planning can proceed after migration 068 and its acceptance script pass on a development Supabase project and the changed frontend/API are verified end-to-end there.

## 14. What Was NOT Changed

- Inventory, production, waste, POS, shift, notification, and reporting behavior.
- Public reservation creation protections; Turnstile remains required.
- PostgreSQL reservation lifecycle, capacity, overlap, audit, and booking workflow triggers.
- Reservation deposit recording or deposit decisions.
- Supabase read paths for reservation/table data.
