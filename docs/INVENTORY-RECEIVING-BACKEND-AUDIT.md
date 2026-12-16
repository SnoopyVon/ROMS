# Stage 2 Inventory and Receiving Backend Audit

## 1. Executive Summary

Inventory product writes, product lifecycle actions, receiving, and stock-count adjustment now have authenticated Express API paths. The implementation reuses the Stage 1 validation and error infrastructure, validates inputs before writes, and invokes server-only Supabase RPC wrappers. Migration 065 removes authenticated access to the legacy inventory write RPCs and direct inserts for inventory movements and physical counts.

Receiving remains transactional in PostgreSQL, including stock movement and batch creation. Existing Supabase authentication, RLS, triggers, and database checks remain in place. Production, waste, POS, reservations, tables, notifications, and reporting were not migrated.

## 2. Files Modified

Stage 2 integration, docs, and tests:

- `.env.example`
- `docs/API-REFERENCE.md`
- `docs/EXPRESS-BACKEND-SETUP.md`
- `docs/SUPABASE-SETUP.md`
- `frontend/supabase-config.js`
- `package.json`
- `server/app.js`
- `server/authentication.js`
- `server/inventory/routes.js`
- `server/middleware/require-staff.js`
- `server/realtime.js`
- `supabase/065_inventory_api_gateway.sql`
- `supabase/065_inventory_api_gateway_acceptance.sql`
- `tests/server/app.test.js`
- `tests/server/inventory-api.test.js`
- `tests/supabase-config.test.js`

Stage 1 foundation reused and extended in this worktree:

- `docs/BACKEND-VALIDATION-FOUNDATION-AUDIT.md`
- `server/errors/api-error.js`
- `server/errors/error-handler.js`
- `server/middleware/validate-request.js`
- `server/validators/business-rules.js`
- `server/validators/index.js`
- `server/validators/schema.js`
- `server/validators/value-validators.js`
- `tests/server/validation.test.js`

No prior Stage 1 changes were reverted.

## 3. Inventory Operations Migrated

- Product creation and edits now call Express, with product stock and cost excluded from browser input.
- Product inspect/deactivate/reactivate/delete operations now call Express.
- Receiving invoices and line items now call Express before the existing transactional receipt operation.
- Stock-count adjustments now have an authenticated API and frontend adapter; the API records a count through an atomic database wrapper.
- Inventory batch reads now use the authenticated Express endpoint. Receipt-created batch writes remain transactional in the database; direct batch writes remain unavailable.

The current UI has no active stock-count form wired to the adjustment adapter. No new adjustment UI was introduced in this migration.

## 4. API Endpoints Added

| Method and path | Purpose |
| --- | --- |
| `POST /api/inventory/products` | Create a product. |
| `PATCH /api/inventory/products/:id` | Update a product with an `expectedUpdatedAt` concurrency check. |
| `POST /api/inventory/products/:id/lifecycle` | Inspect, deactivate, reactivate, or delete an inactive product. |
| `POST /api/inventory/receiving` | Record a validated receipt and its batches. |
| `POST /api/inventory/adjustments` | Record a physical stock count. |
| `GET /api/inventory/batches` | Read role-authorized batch records. |

Inventory endpoints require `Authorization: Bearer <Supabase access token>`.

## 5. Validation Rules Applied

- Product ID and route IDs use the Stage 1 ID validator.
- Product names are required, 1–200 characters, and restricted to letters, numbers, spaces, and a limited punctuation set.
- Category and unit values must match active catalog entries.
- Minimum stock must be numeric and within `0..INVENTORY_MAX_QUANTITY`.
- Supplier text is limited to 200 characters; notes to 1,000 characters; shelf life to 1–3,650 whole days or null.
- Receiving requires a supplier, valid invoice/received dates, and 1–50 line items.
- Delivery line IDs are unique, limited to 100 characters, and use safe identifier characters.
- Batch quantity must be greater than zero, within the configured maximum, and have no more than 4 decimal places.
- Unit cost must be nonnegative, within the configured maximum, and have no more than 6 decimal places.
- Expiration dates cannot precede receipt dates; invoice and receipt dates cannot be future-dated or out of order.
- Stock counts must be nonnegative, within the quantity ceiling, and have no more than 4 decimal places.
- Unknown fields, malformed types, missing required values, malformed dates, and oversized requests are rejected before writes.

The default ceilings are 1,000,000 quantity units and 1,000,000,000 unit-cost units. The API may be configured with lower values, but not higher than the server-only database wrapper ceilings.

## 6. Business Rules Added

- Product create/update and lifecycle actions are restricted to Administrators.
- Product catalog references must be active.
- Product saves cannot set stock or purchase cost.
- Receiving is limited to Administrators, Managers, and Inventory Clerks.
- Stock-count adjustments are limited to Administrators and Inventory Clerks.
- The stock-count database wrapper locks the product row, reads the authoritative expected stock, inserts the count, and lets the existing trigger update aggregate product stock.
- Batch list reads allow Administrators, Managers, Inventory Clerks, and Chef / Kitchen Staff.
- Product updates retain optimistic concurrency checking.

## 7. Security Improvements

- Express verifies the Supabase access token and requires an active staff profile before inventory access.
- Route-level role checks are supplemented by database-side actor-role checks.
- Inventory writes use server-only service-role RPC wrappers; the service-role key remains server-side.
- Migration 065 revokes authenticated execution of the legacy product, receiving, and lifecycle write RPCs.
- Migration 065 revokes authenticated direct inserts to `inventory_transactions` and `physical_counts`.
- Inventory reads use the caller-scoped Supabase client and existing RLS.
- Inventory API requests have a configurable rate limit and use the shared standardized API error response.
- Realtime change notifications are published by the frontend adapter only after successful API writes.

## 8. Example Accepted Requests

Create a product:

```http
POST /api/inventory/products
Authorization: Bearer <token>
Content-Type: application/json
```

```json
{
  "id": "ING-NEW",
  "name": "Brown rice",
  "category": "Dry Goods",
  "unit": "kg",
  "minimum": 4,
  "preferredSupplier": "Supplier",
  "trackExpiry": true,
  "shelfLifeDays": 180,
  "notes": "Stored sealed"
}
```

Receive stock:

```json
{
  "supplierName": "Supplier",
  "invoiceNumber": "INV-20261201-1",
  "invoiceDate": "2026-12-01",
  "receivedDate": "2026-12-01",
  "note": "",
  "lines": [
    {
      "id": "LINE-1",
      "ingredientId": "ING-NEW",
      "quantity": 3.125,
      "unitCost": 12.345678,
      "batchCode": "LOT-1",
      "expirationDate": "2027-05-30"
    }
  ]
}
```

Record a physical stock count:

```json
{
  "ingredientId": "ING-NEW",
  "actual": 2.5,
  "countDate": "2026-12-01"
}
```

## 9. Example Rejected Requests

- Product name `"<script>"`, a blank product name, an inactive category/unit, an unknown body field, or a negative/over-limit minimum.
- Product update without a valid `expectedUpdatedAt` timestamp.
- Receiving quantity `-2`, quantity above the configured limit, cost with more than 6 decimal places, invalid dates, duplicate line IDs, more than 50 lines, or an expiration date before receipt.
- Stock count `actual: -1`, an over-limit count, an invalid count date, or an inactive/missing product.
- Any inventory request without an active staff token or with a role not allowed for the route.

Validation failures use the shared error envelope, for example:

```json
{
  "success": false,
  "code": "VALIDATION_ERROR",
  "error": "Request validation failed.",
  "details": {
    "issues": [
      {
        "field": "body.lines.0.quantity",
        "code": "BUSINESS_RULE_VIOLATION",
        "message": "Batch quantity must be greater than zero and no more than 1000000."
      }
    ]
  }
}
```

## 10. Test Results

- `npm test`: **198 passed, 0 failed**.
- Focused inventory, validation, and frontend adapter tests: **82 passed, 0 failed**.
- Modified JavaScript syntax checks: passed.
- `git diff --check`: passed.
- The SQL acceptance script was added but not executed because this session has no connected Supabase database. Apply migration 065 and run its acceptance script before deployment.

## 11. Remaining Direct-To-Supabase Inventory Calls

- Product catalog reads still use `costtrack_load_products()` directly.
- Product category, unit, and supplier suggestions still use caller-scoped Supabase reads.
- Inventory transaction history and physical-count history remain direct reads.
- Recipe, production, and waste reads and operations remain on their existing paths.
- Batch reads now use Express; batch creation continues through the transactional receiving database function.

Authenticated direct inventory write routes are closed by migration 065 for the migrated product/receiving/lifecycle RPCs and inventory transaction/physical-count inserts.

## 12. Remaining Risks

- The existing physical-count trigger updates aggregate `ingredients.stock` but does not reconcile `inventory_batches.quantity_remaining`. Resolve the batch reconciliation policy before enabling regular stock counts in a FIFO/FEFO workflow.
- No active stock-count UI exists in the current frontend; the API and adapter are ready, but a user-facing adjustment workflow remains future work.
- The SQL privilege migration must be applied in Supabase before the new frontend routes can write. Until then, the API's server-only wrapper calls will fail.
- The service-role key is now required for inventory writes and must remain a protected backend secret.
- Product, category, unit, transaction-history, and count-history reads remain outside Express; this is intentional scope limitation, not a claim that every inventory request now passes through the API.

## 13. Stage 3 Readiness

The Stage 1 validator foundation is reused, and the Express auth/error/validation path is ready to extend. Before moving on to Stage 3:

1. Apply migration 065 and pass its privilege acceptance script in a non-production Supabase project.
2. Exercise product create/update/lifecycle and receiving with a non-production active staff account.
3. Decide and implement how physical counts reconcile batch quantities before exposing a count UI or relying on batch-level stock.
4. Keep Stage 3 changes limited to their agreed module scope; current production, waste, and POS flows are unchanged.

## 14. What Was NOT Changed

- No production, waste, POS, reservation, table, notification, or reporting workflows were migrated.
- Supabase remains the authentication provider, database, storage, and realtime platform.
- Existing receipt transaction logic, stock triggers, batch creation, and RLS remain the database integrity layer.
- No new validation framework was introduced; Stage 1 validators, middleware, and shared error handling were reused and extended.
- No database migration was applied to a live Supabase project during this task.
