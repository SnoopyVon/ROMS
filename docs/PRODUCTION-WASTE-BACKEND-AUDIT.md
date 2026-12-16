# Stage 3 Production and Waste Backend Audit

## 1. Executive Summary

Production tracking and waste writes now pass through authenticated Express routes that reuse the Stage 1 validation, staff authentication, role checks, shared error responses, and Stage 2 service-role gateway pattern. Production batch creation/completion, ingredient waste, and prepared-food waste preserve their existing PostgreSQL operations and triggers. Production completion still creates its history record and consumes recipe ingredients transactionally; raw ingredient waste remains append-only and deducts stock exactly once.

Migration 066 adds server-only wrappers and removes authenticated execution of legacy production/waste write RPCs and direct table writes. POS, reservations, tables, notifications, and reports are unchanged.

## 2. Files Modified

- `.env.example`
- `docs/API-REFERENCE.md`
- `docs/EXPRESS-BACKEND-SETUP.md`
- `docs/PRODUCTION-WASTE-BACKEND-AUDIT.md`
- `docs/SUPABASE-SETUP.md`
- `frontend/app.js`
- `frontend/supabase-config.js`
- `package.json`
- `server/app.js`
- `server/inventory/routes.js`
- `server/middleware/require-staff.js`
- `server/operations/database-errors.js`
- `server/production/routes.js`
- `server/waste/routes.js`
- `supabase/066_production_waste_api_gateway.sql`
- `supabase/066_production_waste_api_gateway_acceptance.sql`
- `tests/server/inventory-api.test.js`
- `tests/server/production-waste-api.test.js`
- `tests/supabase-config.test.js`

The existing Stage 1 and Stage 2 changes were retained; migration 065 and its acceptance script were not changed in this stage.

## 3. Production Operations Migrated

- Starting one to three production batches now uses authenticated Express.
- Completing a batch now uses authenticated Express and the service-only database wrapper.
- Completion keeps the existing atomic behavior: validate the cooking batch, snapshot production cost, deduct recipe ingredients, insert the production log, and mark the batch Ready in the same database transaction.
- Production-history writes are now produced by batch completion only. The browser adapter rejects generic production-log upserts/deletes, and the SQL gateway revokes direct production-log writes.
- Production history and batch reads continue through the existing Supabase paths.

After completion, the current client refreshes both production history and ingredients so its on-hand stock reflects the database change.

## 4. Waste Operations Migrated

- Ingredient waste uses Express and an authenticated database wrapper. PostgreSQL rechecks/locks the active ingredient, enforces append-only behavior, assigns the Manila-local waste date/time, and deducts stock exactly once.
- Prepared-food waste uses Express and a separate authenticated wrapper. It remains stock-neutral, append-only, and can link only to a ready production batch.
- Both existing database RPCs retain their idempotent retry behavior behind the wrappers.
- Waste history reads remain on the existing Supabase paths.

## 5. New API Endpoints

All endpoints require `Authorization: Bearer <Supabase access token>`.

| Method and path | Roles | Purpose |
| --- | --- | --- |
| `POST /api/production/batches` | Administrator, Manager, Chef / Kitchen Staff | Start one to three recipe batches. |
| `POST /api/production/batches/:batchId/complete` | Administrator, Manager, Chef / Kitchen Staff | Complete a cooking batch and create production history. |
| `POST /api/waste/ingredients` | Administrator, Manager, Chef / Kitchen Staff | Record ingredient waste and deduct stock. |
| `POST /api/waste/prepared-food` | Administrator, Manager, Chef / Kitchen Staff | Record prepared-food waste without changing ingredient stock. |

Production and waste endpoints use separate configurable rate limits.

## 6. Validation Rules Applied

- Recipe, batch, ingredient, and production-log identifiers use the shared ID validator.
- Production service dates must be valid calendar dates.
- A production request must contain 1–3 batch entries, unique IDs, and integer portions from 1 through `PRODUCTION_MAX_PORTIONS` (default 10,000). The configured ceiling cannot exceed the database limit.
- Ingredient waste quantities must be positive, no greater than `WASTE_MAX_QUANTITY` (default 1,000,000), and have no more than 4 decimal places.
- Prepared-food waste requires a 1–200 character dish name, positive bounded quantity with 4-decimal precision, valid waste date, and an allowed reason.
- Waste reason enumerations and 500-character notes limits match the existing database workflows. `Other` requires an explanation.
- Prepared-food waste dates later than the current Manila business date are rejected.
- Unknown fields, malformed values, missing fields, invalid IDs/dates, role violations, and oversized JSON requests are rejected before writes.
- The database remains authoritative for active recipes, active inventory ingredients, available stock, ready-batch references, and transaction consistency.

## 7. Business Rules Added

- Active staff profiles are checked in Express and independently rechecked in PostgreSQL.
- Only Administrators, Managers, and Chef / Kitchen Staff can start/complete production or create either waste record type.
- Production completion locks recipe ingredients in deterministic order and rejects inactive inventory items before invoking the existing stock-consumption function.
- Raw waste wrapper locks/rechecks the active ingredient for a new entry. Idempotent retries of an already-recorded waste ID continue to return the original record.
- Existing triggers enforce sufficient stock, prevent negative stock, record immutable cost snapshots, and block updates/deletes of append-only production/waste history.
- Prepared-food waste keeps its existing reason/date checks and optional ready-batch validation.

## 8. Security Improvements

- Browser production and waste writes now call the Express API with the signed-in Supabase access token.
- Express authenticates the token, verifies an active profile, applies route roles, and uses the shared error handler.
- Service-role wrappers recheck the actor role and active status before calling existing transactional functions.
- Migration 066 revokes authenticated execution of the legacy batch-start, batch-completion, ingredient-waste, and prepared-waste RPCs.
- Migration 066 revokes authenticated direct insert/update/delete privileges on production logs, production batches, and both waste tables.
- Browser adapters reject generic production-history and waste-history mutations; realtime change signals publish only after successful API writes.
- The service-role key remains server-side and must not be exposed in frontend configuration.

## 9. Example Accepted Requests

Start a production batch:

```http
POST /api/production/batches
Authorization: Bearer <token>
Content-Type: application/json
```

```json
{
  "recipeId": "REC-123",
  "serviceDate": "2026-12-16",
  "batches": [
    { "id": "BATCH-123", "portions": 24 }
  ]
}
```

Record ingredient waste:

```json
{
  "id": "WASTE-123",
  "ingredientId": "ING-123",
  "quantity": 0.5,
  "reason": "Expired",
  "productionLogId": null,
  "notes": "Past shelf life"
}
```

Record prepared-food waste:

```json
{
  "id": "PREP-WASTE-123",
  "dishName": "Sisig",
  "productionBatchId": "BATCH-123",
  "quantity": 3,
  "reason": "Leftover after service",
  "date": "2026-12-16",
  "notes": "Unserved portions"
}
```

Complete a batch with `POST /api/production/batches/BATCH-123/complete` and an empty JSON object body.

## 10. Example Rejected Requests

- Production portions of `0`, a fractional value, or a value above the configured/database maximum.
- Invalid calendar dates, missing recipe/batch identifiers, more than three batches, or duplicate batch IDs.
- Waste quantity `-1`, `0`, above the configured maximum, or with more than 4 decimal places.
- A nonexistent or inactive ingredient, insufficient ingredient stock, unsupported waste reason, or `Other` without notes.
- A prepared-food date in the future, an invalid dish name, or a non-ready linked production batch.
- Calls without a valid active staff token or from Inventory Clerk / other roles not authorized to create production or waste records.
- Direct browser calls to the legacy RPCs or direct DML after migration 066 is applied.

Validation errors use the shared response format, for example:

```json
{
  "success": false,
  "code": "VALIDATION_ERROR",
  "error": "Production portions must be a whole number from 1 to 10000."
}
```

## 11. Direct Write Paths Removed

- Frontend calls to `costtrack_start_production_batches`, `costtrack_complete_production_batch`, `costtrack_log_waste`, and `costtrack_log_prepared_food_waste` were replaced by Express requests.
- Generic browser upserts/deletes for production logs and deletes for append-only waste history are blocked in the frontend adapter.
- Migration 066 revokes authenticated execution of all four legacy write RPCs.
- Migration 066 revokes authenticated table writes to `production_logs`, `production_batches`, `waste_logs`, and `prepared_food_waste_logs`.
- Production and waste read operations remain direct Supabase queries/RPCs by design.

## 12. Remaining Risks

- Migration 066 and its privilege acceptance script have not been run against a connected Supabase project. Apply migration 065 first, then 066, and pass both acceptance scripts before deploying these frontend/backend changes.
- Tests use mocked Supabase clients; transactional SQL behavior still requires a non-production Supabase smoke test with real staff roles and inventory data.
- Production batch/history and waste reads remain direct Supabase paths. Recipe management also remains outside this migration.
- The service-role key and the configured production/waste limits must remain protected and consistent with database ceilings.
- The pre-existing physical-count workflow updates aggregate ingredient stock without reconciling inventory-batch quantities. That Stage 2 risk can affect production availability in FIFO/FEFO workflows and remains unresolved here.

## 13. Stage 4 Readiness

The Stage 3 application code and mocked tests are ready for deployment review. Before beginning Stage 4, apply and verify migrations 065 and 066 in a development Supabase project, then smoke-test batch start/completion and both waste paths with each authorized role. Stage 4 can then reuse the same shared auth, validation, error, service-role, and database-gateway patterns without changing the out-of-scope modules in this stage.

## 14. What Was NOT Changed

- POS, reservations, tables, notifications, and reporting.
- Recipe management and production/waste history reads.
- Existing production stock-consumption, cost-snapshot, waste-deduction, and audit triggers; these remain the authoritative database transaction layer.
- Stage 1 validation framework or Stage 2 inventory gateway architecture; no parallel validation/auth/error system was introduced.
- No migration was applied to a live Supabase project during this task.

## Test Results

- `npm test`: **208 passed, 0 failed**.
- Modified JavaScript syntax checks: passed.
- `git diff --check`: passed.
- Database acceptance scripts: not run; see remaining deployment risks.
