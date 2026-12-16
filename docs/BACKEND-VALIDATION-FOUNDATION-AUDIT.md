# Stage 1 Backend Validation Foundation Audit

**Scope:** Reusable Express validation and error infrastructure only. No operational module was migrated.

## 1. Executive Summary

ROMS now has reusable, strict request validators, configurable business-range rules, request-validation middleware, and a consistent Express API error contract. The framework is ready for future routes to adopt without changing existing operational workflows.

The current public reservation endpoint keeps its existing behavior and status codes. Its error responses now include a stable code and `success: false` while retaining the legacy `error` string. Malformed JSON, oversized bodies, API not-found responses, and rate-limit responses use the same error envelope.

This work does not make frontend-to-Supabase operations safer by itself: the new request middleware is not yet attached to operational routes. Existing PostgreSQL RPCs, RLS, triggers, and constraints remain authoritative.

## 2. Files Modified

- `server/app.js` — standardized Express API error responses and retained existing endpoint status behavior.
- `server/errors/api-error.js` — shared API and validation error classes.
- `server/errors/error-handler.js` — error normalization, safe response serialization, and Express error middleware.
- `server/middleware/validate-request.js` — reusable request validation middleware.
- `server/validators/business-rules.js` — configurable business range rules.
- `server/validators/index.js` — shared validator/middleware export entry point.
- `server/validators/schema.js` — request field schemas and issue collection.
- `server/validators/value-validators.js` — primitive input validators.
- `tests/server/app.test.js` — standardized response, malformed JSON, and body-size coverage.
- `tests/server/validation.test.js` — focused validation and business-rule tests.
- `package.json` — includes the new test file in `npm test`.
- `docs/EXPRESS-BACKEND-SETUP.md` — describes how future routes consume the foundation.
- `docs/BACKEND-VALIDATION-FOUNDATION-AUDIT.md` — this audit report.

No dependency or lockfile changes were needed.

## 3. New Validation Architecture

Future routes can import from `server/validators` and define schemas for request `body`, `params`, and `query`. Schemas declare field types, required/nullability, length or numeric boundaries, allowed enumeration values, error messages, and composable business rules.

Validation is strict: numeric strings are not coerced, malformed types are rejected, and unknown fields are rejected by default. Schema configuration is checked when middleware is created so unsupported types and invalid limits fail early.

Example:

```js
const { createRangeRule, validateRequest } = require('./validators');

router.post('/example', validateRequest({
  body: {
    openingCash: {
      type: 'currency',
      required: true,
      rules: [createRangeRule({
        name: 'Opening cash',
        min: 0,
        max: 50000,
        message: 'Opening cash must be between 0 and 50,000.'
      })]
    }
  }
}), handler);
```

## 4. Middleware Added

`validateRequest(schemas)` validates configured request sections before a route handler runs. It sends validation failures to the shared Express error middleware; successful requests continue without changing their input.

## 5. Validator Types Added

- Positive finite numbers with safe numeric limits.
- Safe integer values with configurable boundaries.
- Currency values with two-decimal precision and configurable minimum/maximum.
- Percentages with configurable bounds.
- Text lengths with configurable minimum/maximum.
- Required values, including rejection of empty or whitespace-only strings.
- Enumerations from an array or `Set`.
- IDs restricted to 1–128 ASCII letters, digits, `.`, `_`, `:`, or `-`.
- Strict ISO `YYYY-MM-DD` dates with calendar/leap-year validation.
- 24-hour `HH:mm` or `HH:mm:ss` time values.

`createRangeRule` composes configurable inclusive minimum/maximum checks and optionally requires whole numbers. Future route schemas can define values such as opening cash `0..configured maximum`, table count `1..configured maximum`, and guest count `1..configured maximum` without adding module-specific validators.

## 6. Error Handling Changes

API errors use this envelope:

```json
{
  "success": false,
  "code": "VALIDATION_ERROR",
  "error": "Request validation failed.",
  "details": {
    "issues": [
      {
        "field": "body.openingCash",
        "code": "INVALID_VALUE",
        "message": "openingCash has an invalid value."
      }
    ]
  }
}
```

`details.issues` is included for validation failures. The `error` property remains a human-readable string for compatibility with the current public client. Unexpected errors return a generic internal message rather than the underlying exception. Malformed JSON and oversized bodies map to `MALFORMED_JSON`/400 and `REQUEST_TOO_LARGE`/413.

## 7. Security Improvements

- Rejects type confusion and numeric coercion.
- Rejects non-finite, unsafe, negative (where constrained), over-limit, and over-precision values.
- Rejects missing required fields, blank required strings, malformed dates/times, and unexpected properties.
- Keeps field issue metadata separate from submitted values.
- Preserves the existing 16 KB JSON request limit and standardizes its error response.
- Avoids leaking unexpected server exception details.
- Retains existing reservation, Turnstile, and rate-limit HTTP statuses and legacy `error` field.

These are request-validation protections, not authentication or authorization controls. Route-specific authentication, role checks, rate limits, database constraints, RPC checks, and RLS are still required.

## 8. Example Accepted Values

- Opening cash: `0`, or any currency value within the route’s configured range, such as `1250.50`.
- Table count: `1` through the route’s configured maximum, as a whole number.
- Guest count: `1` through the route’s configured maximum, as a whole number.
- Currency: `1234.56`; zero is accepted by the primitive currency validator unless a rule disallows it.
- Percentage: `0`, `35.5`, and `100` using the default range.
- Date/time: `2028-02-29`, `18:00`, and `18:00:30`.
- Enumeration/ID: a declared value such as `Open`, or an ID such as `RSV-ABC123`.

## 9. Example Rejected Values

- Negative opening cash, currency with more than two decimal places, or an amount over a configured maximum.
- Numeric strings such as `"100.00"` where a number is required.
- Fractional table/guest counts, `NaN`, infinities, and unsafe numeric overflow.
- Missing required fields or required strings containing only whitespace.
- Dates such as `2027-02-29`, times such as `25:00`, undeclared enum values, and malformed IDs.
- Unrecognized request properties, array/null bodies where an object is required, malformed JSON, and bodies larger than 16 KB.

## 10. Test Results

- Focused Express and validation tests: **31 passed, 0 failed** before the final test-suite run.
- Full `npm test`: **183 passed, 0 failed**.
- `git diff --check`: passed.

Tests cover accepted values, range boundaries, missing/empty values, negative and overflow values, type mismatches, precision, invalid dates/times/enums/IDs, unknown properties, non-object bodies, malformed JSON, oversized requests, and standardized error output.

## 11. Future Module Compatibility

The same middleware and primitives can be applied to Inventory, Production, Waste, POS, Reservations, Tables, Notifications, and administrative routes. Rules are declared per endpoint; this foundation does not embed those modules’ business workflows.

When migrating a route, keep PostgreSQL constraints/RLS and transactional RPCs as the final integrity boundary. Authentication should derive identity and role from verified Supabase state; do not treat a valid schema as authorization.

## 12. What Was NOT Changed

- No Inventory, Production, POS, Reservation, Waste, or Table business workflows were migrated or rewritten.
- No operational frontend validators or Supabase calls were changed.
- No database schema, RPC, RLS, trigger, or migration files were changed.
- No authentication/authorization middleware, audit logging framework, or new operational endpoint was added.
- Socket.IO and Supabase Realtime behavior were not changed.

## 13. Risks Remaining

- Existing browser-to-Supabase write paths remain in place and do not automatically use this middleware.
- The repository cannot verify that all database migrations are deployed to the live Supabase project.
- Validation does not replace authorization, idempotency, concurrency protection, atomic database operations, or audit logging.
- Date and time syntax is checked, but timezone/business-hours rules remain endpoint-specific.
- The currency primitive uses JavaScript numbers; high-precision financial calculations should remain database-authoritative or use an explicit decimal representation.
- Future routes using service-role credentials must enforce authorization deliberately because service role bypasses RLS.

## 14. Readiness For Stage 2

**Foundation: ready for staged adoption.** A first module migration can now define its request schemas and business ranges, attach `validateRequest`, and return `ApiError` consistently.

Before each Stage 2 route is exposed, define its authentication/role requirements, request schema, configured operational limits, idempotency/concurrency behavior, database invariants, and route-specific tests. No operational module has been migrated as part of this phase.
