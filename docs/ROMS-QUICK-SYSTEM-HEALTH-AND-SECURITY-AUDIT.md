# ROMS Quick System Health and Security Audit

**Audit type:** Read-only source review and safe verification  
**Scope:** Current workspace implementation, local automated tests, and limited public deployment checks  
**Date:** 2026-12-18

## 1. Executive Summary

The current implementation has a coherent frontend/API/Supabase architecture. Staff API routes authenticate Supabase bearer tokens, reject inactive profiles, enforce role checks, validate request schemas, and route sensitive writes through server-side database gateways. The local automated suites passed, and the deployed Vercel page and Render health endpoint were reachable. The deployed page also successfully made a browser-origin cross-origin request to the API health endpoint.

This audit found no confirmed exploitable vulnerability in the reviewed source or local tests. It did identify a **MEDIUM integration/reliability concern**: initial application data is committed only after all role-required collections load, so one failed request can leave the entire app without its loaded data. Two **LOW usability issues** were confirmed in the public-page source: the contact form intentionally does not send messages, and the reservation-status reference placeholder does not match the generated reference format. Socket.IO connection errors are not surfaced by the client, limiting diagnosis.

The deployed database, actual grants/RLS, migration application state, authenticated workflows, and production realtime delivery were **not verified**. Accordingly, the overall result is **NEEDS ATTENTION**, not a production security certification.

## 2. Audit Scope and Limitations

- Reviewed current frontend adapters and synchronization/realtime logic, Express configuration and representative module routes, authentication/validation/error middleware, database gateway and security migration source, Realtime publication migration/acceptance query, and relevant Edge Function source.
- The source review used the local working tree based on `323fd87`, which contained modified and untracked files. The target ROMS branches currently point to `e0e31f2`; this report therefore describes the audited workspace state, not a clean checkout of that exact remote commit. Only this report will be added to the target branches.
- Ran local test and syntax checks listed in §13. Tests use local servers, fixtures, and mock authentication; they do not prove deployed behavior.
- Checked the deployed staff page at `https://isobel-buffet-system.vercel.app/` and API health at `https://roms-3sm3.onrender.com/api/health`. No authenticated account was used, and no business write was attempted.
- Browser inspection was limited to the unauthenticated staff sign-in page. Its page load produced no observed JavaScript console errors or page errors. A browser-origin fetch to the API health endpoint succeeded. The available browser viewport rendered at 487 CSS pixels wide despite a requested 390-pixel viewport; this is not a full mobile workflow test.
- The database inspection connection was unavailable (`Connection not found`). No live SQL checks were performed. The presence of migration and acceptance-test files is not evidence that they are applied to the deployed database.
- No complete exhaustive review of every UI control, historical migration, schema constraint, or authenticated business workflow is claimed.

## 3. Overall System Architecture

1. The browser serves the staff application from Vercel. [frontend/api-config.js](../frontend/api-config.js) resolves the backend origin from configuration or the HTML meta tag and rejects non-HTTPS origins outside localhost.
2. Staff sign-in and session state use Supabase Auth. The browser loads role-scoped data from Supabase using read RPCs, RLS-protected reads, and selected REST endpoints.
3. Migrated operational writes call the Render Express API with a Supabase bearer token. Express authenticates the token, checks the active profile and role, validates the request, then invokes service-role database gateway functions with the authenticated actor ID.
4. Public reservation creation is sent to Express, validated, rate-limited, checked with Turnstile, and submitted through the server-side Supabase client. Reservation status and package lookups use public, narrowly shaped Supabase RPCs.
5. Supabase Realtime subscriptions refresh authoritative browser data. Socket.IO delivers role-scoped event notifications and causes targeted refreshes; it is not the system of record.
6. Supabase Edge Functions handle user invitation/verification, face login, and reservation reference email workflows.

The reviewed sources generally follow this architecture. Some explicitly role-guarded RPCs, such as reservation-deposit actions and recipe saving, remain direct browser RPC calls rather than Express calls; source checks show role checks within those database functions. Their deployed grants and behavior remain unverified.

## 4. Frontend Assessment

- API requests include the current Supabase access token, time out, parse the standard API error shape, and report configuration/session failures. The live Vercel HTML currently points to the Render API origin; that origin returned HTTP 200 from both the shell check and a browser-origin fetch.
- Initial data synchronization is sequential and stages results in `pendingCollections`. It commits the new collection state only after all collections required for the role have loaded. A single failure throws before that commit; the login flow then shows an error/toast and offers retry. This is the confirmed all-or-nothing behavior described in Finding F-01.
- Frontend controls include request/loading guards in the reviewed reservation and status flows. Static source and syntax checks do not establish that all UI workflows work with real data.
- The live browser exposed labeled email/password fields, a password visibility control, login, and face scan. No authenticated navigation or operational workflow was tested.
- The existing theme-contrast script passed all 12 checks. This is a contrast check, not a full accessibility audit.

## 5. Backend Assessment

- `server/app.js` configures an allowlist-based CORS policy, disables `x-powered-by`, sets baseline security headers, limits JSON bodies to 16 KB, applies route-specific rate limiters, mounts the module routers, and uses a centralized error handler.
- Staff routers use `createRequireStaff`; the middleware requires a bearer token, authenticates it, rejects missing/invalid/inactive profiles, and attaches the staff identity and database clients. `requireRoles` enforces endpoint-level roles.
- Inventory, production, waste, POS, reservation/table, notification, and admin routes use request validation at mutation boundaries. Sensitive writes call service-side RPC gateways.
- Errors use a consistent `{success:false, code, error}` response shape; parser, body-size, and unexpected server errors are normalized.
- Local route/auth/validation suites passed. Live authorization, production CORS configuration beyond the safe health fetch, limiter deployment settings, and upstream Supabase availability were not tested.

## 6. Database Assessment

- Source reviewed includes role checks and browser-DML revocations in the inventory architecture/gateway migrations; service-role-only gateway patterns in migrations 065–069; role-aware RPC checks for direct recipe/deposit operations; and the migration 079 publication correction plus its read-only acceptance query.
- The migration 079 acceptance query checks expected subscribed tables for existence, publication membership, RLS enablement, authenticated SELECT privilege, and a SELECT policy.
- Local SQL source is evidence of intended controls only. The session had no database connection, so actual RLS state, table/function grants, publication membership, applied migration versions, foreign-key state, transaction behavior, and acceptance results are **NOT VERIFIED**.
- No database records were read or changed.

## 7. Cross-Module Integration Assessment

| Module | Source-level integration observed | End-to-end status |
|---|---|---|
| Inventory | Product and receiving/count writes use `/api/inventory` routes and gateway RPCs; batch reads use an authenticated API route; product/recipe reads use guarded RPCs. Inventory operations are consumed by production and waste workflows. | Local route tests passed; live stock consistency and database transaction behavior not verified. |
| Production | Start/complete requests use `/api/production` and server-side RPC gateways; the database path is designed to consume inventory and preserve production records. | Local tests passed; no real recipe/stock transaction executed. |
| Waste | Ingredient and prepared-food waste use validated `/api/waste` routes and server-side gateways. The frontend refreshes affected data after writes. | Local tests passed; deployed deductions and failure rollback not verified. |
| POS and billing | Bills, shifts, cash movements, void requests, and approvals use `/api/pos`; reservation-deposit operations use directly called RPCs that contain role checks. Reporting/summary reads use RPCs. | Local POS API tests passed; no live payment/billing/shift operation performed. |
| Reservations and tables | Public submissions use the protected server endpoint; staff reservation/table writes use API gateways; the public status lookup submits both reference and contact after the page constructs its form. | Local route tests passed; no actual public or staff reservation was created or changed. Placeholder-format concern is F-03. |
| Notifications | Role-filtered database notifications feed Supabase subscriptions; Socket.IO verifies notification records and forwards only permitted identifiers to configured rooms. | Local event tests passed; deployed RLS filtering and delivery not verified. |
| Reporting | Frontend calls reporting RPCs and refreshes report data after relevant writes. | Source contract reviewed; live report results not verified. |

The source contains the expected communication paths. This table is not an end-to-end certification of transaction consistency.

## 8. Socket.IO Assessment

- The Socket.IO server is attached to the same HTTP server as Express, has a payload-size limit and CORS origin allowlist, and authenticates a Supabase token before assigning server-controlled role rooms.
- The server rejects client room-join requests, restricts client-published events by role, allowlists/sanitizes payloads, rate-limits publications, verifies business/notification events against database records, deduplicates selected events, and periodically revalidates account identity, active status, and role.
- The browser prefers WebSocket and allows polling fallback. Therefore, a successful Socket.IO connection alone would not prove WebSocket transport; the deployed transport was not tested.
- Local Socket.IO tests include websocket-only connections and reject missing/invalid/inactive/unknown-role accounts; they also check role changes, room restrictions, payload filtering, and event rate limiting.
- **Finding F-04:** `frontend/realtime-client.js` does not register `connect_error`, `connect`, or `disconnect` handlers. Socket.IO connection failures can therefore be hard to distinguish from a healthy application/Realtime state in the UI. No production delivery failure was observed or claimed.

## 9. Supabase Realtime Assessment

- The frontend selects role/view-appropriate table subscriptions, filters the `profiles` subscription to the current user, refreshes authoritative data after events, removes old channels, and requests a full resync after subscription recovery when needed.
- Channel errors, timeouts, and closures set a reconnecting/offline state; refresh failures are logged and surfaced with a toast.
- Migration 079 and its acceptance query align with the intended subscription coverage, but neither publication membership nor RLS was queried against the live database. A `SUBSCRIBED` status is not proof that database changes are delivered.
- Actual deployed subscription authentication, event delivery, reconnect recovery, and RLS filtering are **NOT VERIFIED**.

## 10. Authentication and Authorization

- Express staff requests require a bearer token verified through Supabase Auth and an active profile; route-level role checks follow authentication.
- Database gateway functions re-check actor identity/role. Public reservation creation is separated from authenticated staff APIs and protected by validation, rate limiting, and Turnstile.
- Socket.IO rooms are assigned by the server, and event publication is role-scoped and validated.
- Local tests cover missing/invalid/inactive authentication and unauthorized roles/events. Database-enforced authorization and deployed configuration are not independently verified.

## 11. Input Validation Assessment

- Shared request schemas validate route parameters, query values, and bodies. Specialized checks cover quantities, dates, duplicate identifiers, and domain constraints before database calls.
- Express caps JSON requests at 16 KB and normalizes malformed/oversized requests. Edge Function tests cover malformed reservation-email input and escaped email content.
- Tests support the local API and Edge Function validation paths. They do not prove every database constraint is present in the deployed schema.

## 12. Usability Assessment

- Observed sign-in controls are labeled; the page load had no observed JavaScript errors. Contrast checks passed.
- **Finding F-01** can make the post-login app appear empty when any required collection fails, despite data for other collections having loaded. An error and retry path exist, but partial data remains unavailable.
- **Finding F-02:** The public contact page presents a “Send a note” form, but its submit handler always prevents submission and displays that the message was not sent. The restaurant phone/email details are displayed as an alternative.
- **Finding F-03:** The public reservation-status field is dynamically cleared and paired with an email/contact field, but its placeholder says `RES-2026-001`; reservation references generated by the database use `RSV-` followed by 32 hexadecimal characters. This can lead guests to enter an invalid example.
- Authenticated staff navigation, forms, responsive operational screens, and recovery from real network failures were not visually or interactively tested.

## 13. Automated Test Results

| Check | Result | Scope |
|---|---:|---|
| `npm test` | **PASS — 266 passed, 0 failed** | Existing Node suite: app errors, business logic, Supabase adapters, realtime client, API/auth/module/realtime/validation tests. |
| `deno test --allow-net --allow-env supabase/functions` | **PASS — 39 passed, 0 failed** | Existing Edge Function tests for face login, invitations, and reservation email. |
| JavaScript syntax check | **PASS — 41 files, 0 failures** | `server`, `frontend`, and `tests` JavaScript files. |
| `npm run check:theme-contrast` | **PASS — 12 checks** | Existing contrast thresholds. |
| `git diff --check` | **PASS** | No whitespace errors; Git emitted a line-ending notice for an existing modified Edge Function file. |
| Live API health | **PASS — HTTP 200, `{"status":"ok"}`** | Render liveness only; it does not prove database connectivity. |
| Live staff page | **PASS — HTTP 200** | Vercel page served with the Render API origin configured. |
| Browser-origin API health fetch | **PASS — HTTP 200** | Confirms this deployed origin can fetch the public health endpoint through CORS. |
| Live browser console/page errors | **PASS — none observed** | Unauthenticated login page only. |
| Live database / authenticated staging / deployed WebSocket transport | **NOT VERIFIED** | No database connection or authenticated staging credentials available. |

## 14. Confirmed Findings

### F-01 — Initial collection sync is all-or-nothing

- **Classification / severity:** Integration issue; **MEDIUM**
- **Affected area:** Frontend initial cloud data load
- **Location:** [`frontend/app.js`](../frontend/app.js), `syncWithSupabase` and `openAuthenticatedSession` (approximately lines 13417–13525)
- **Evidence:** Collections are loaded sequentially into a temporary object. A collection failure throws; the temporary state is not committed until all required loads succeed. The login flow catches the error and displays a sync error/toast.
- **Impact:** A transient failure in one endpoint/RPC can leave the whole role’s app data unpopulated, even where other collections were available. This is a confirmed behavior, not a claim that the current deployment is presently failing.
- **Recommended correction:** Consider collection-specific failure state/retry or safe partial availability so one failed dataset does not suppress all loaded datasets.
- **Existing behavior affected:** Yes, on initial-sync failure; success path is unchanged.
- **Verification:** Confirmed by source inspection; not reproduced against a live authenticated account.

### F-02 — Public contact form is knowingly non-functional

- **Classification / severity:** Usability issue; **LOW**
- **Affected area:** Public landing page contact page
- **Location:** [`frontend/landing-page/public.js`](../frontend/landing-page/public.js), `contact` and `bind` form handler (approximately lines 524 and 735–741)
- **Evidence:** The form has a submit button, but its handler prevents submission and always displays “This contact form is not connected, so your message was not sent.”
- **Impact:** A guest can spend time filling a form before learning it did not send. Contact details are available on the page, so an alternate route exists.
- **Recommended correction:** Clearly mark the form as unavailable before entry, or connect it to an approved message-delivery endpoint after review.
- **Existing behavior affected:** Yes; submissions are intentionally not sent.
- **Verification:** Confirmed by source inspection; live public-page interaction was not tested.

### F-03 — Reservation reference example does not match generated references

- **Classification / severity:** Usability issue; **LOW**
- **Affected area:** Public reservation-status page
- **Location:** [`frontend/landing-page/public.js`](../frontend/landing-page/public.js), `status` and render-time form setup (approximately lines 522 and 577–581); [`supabase/supabase-schema.sql`](../supabase/supabase-schema.sql), reservation reference generation (approximately line 3038)
- **Evidence:** The rendered field is cleared and the required contact field is added, but the placeholder remains `RES-2026-001`. The database generates `RSV-` plus 32 uppercase hexadecimal characters.
- **Impact:** The example can mislead guests into submitting a reference that does not match the generated format. The status RPC itself requires both a reference and matching email/phone; the UI adds that contact field.
- **Recommended correction:** Replace the placeholder with an example matching the generated format and make clear that guests must use the reference shown after submission.
- **Existing behavior affected:** Lookup remains usable with the actual reference; the example is misleading.
- **Verification:** Confirmed by source inspection; no reservation lookup was executed.

### F-04 — Socket.IO client connection failures are not explicitly surfaced

- **Classification / severity:** Integration/diagnostic issue; **LOW**
- **Affected area:** Browser Socket.IO client
- **Location:** [`frontend/realtime-client.js`](../frontend/realtime-client.js), `connect`
- **Evidence:** The client creates the socket and listens for business events, but has no `connect_error`, `connect`, or `disconnect` listener. The Supabase Realtime status does not establish Socket.IO transport health.
- **Impact:** Socket-specific failures may be difficult for staff/support to distinguish from successful realtime operation. No event-delivery failure was reproduced.
- **Recommended correction:** Add explicit connection-state/error handling and keep it distinct from Supabase Realtime status.
- **Existing behavior affected:** Diagnostic visibility only; current business-event refresh paths remain.
- **Verification:** Confirmed by source inspection; deployed Socket.IO transport was not tested.

No CRITICAL or HIGH finding was confirmed. No exploitable vulnerability was established by this audit.

## 15. Unverified Areas

- Deployed database connectivity, actual RLS policies and grants, migration application through 079, and migration acceptance-query results.
- Deployed transaction atomicity and real stock, production, waste, billing, and reservation consistency.
- Authenticated production user workflows and role-separated data access.
- Deployed Socket.IO handshake, actual WebSocket upgrade versus polling fallback, realtime event delivery, and disconnect/reconnect behavior.
- Supabase Realtime publication membership, RLS filtering, authenticated subscription behavior, and event delivery after reconnect.
- Runtime CORS allowlist for protected API requests (only the public health endpoint was fetched cross-origin), Redis/distributed rate-limit configuration, production environment variables, and Edge Function provider configuration.
- Full visual and interactive usability across staff roles, all forms, and device sizes.

## 16. Recommended Corrections

1. Prioritize a resilient initial data-load strategy for F-01, preserving clear error feedback while allowing unaffected collections to remain usable.
2. Make the public contact form’s unavailable state clear before users fill it (F-02).
3. Correct the public status reference example (F-03).
4. Surface Socket.IO connection state/errors separately from Supabase Realtime (F-04).
5. Before declaring deployment-ready, run the supplied read-only database acceptance checks against the authorized project and conduct authenticated staging tests for the critical workflows and realtime transports.

These are recommendations only; no corrections were implemented.

## 17. Overall System Health Checklist

| Area | Result |
|---|---|
| Frontend/backend URL and public health integration | **PASS** for observed deployed URLs/health endpoint |
| Staff authentication and route role guards | **PASS** in source and local tests; deployed auth not verified |
| Request validation and error formatting | **PASS** in local tests/source review |
| Database access controls and migration state | **NOT VERIFIED** live |
| Inventory/production/waste/POS/reservation source pathways | **PASS** for reviewed wiring; end-to-end behavior not verified |
| Socket.IO authentication and room/event controls | **PASS** in local tests/source review |
| Deployed WebSocket transport | **NOT VERIFIED** |
| Supabase Realtime publication/RLS/delivery | **NOT VERIFIED** live |
| Usability | **ISSUES FOUND** (F-01 to F-03; F-04 is diagnostic) |
| Production readiness | **NEEDS ATTENTION** pending findings and live verification |

## 18. Final Assessment

| Assessment | Result | Verification scope |
|---|---|---|
| FRONTEND | **ISSUES FOUND** | Local source and unauthenticated deployed page; operational workflows not verified. |
| BACKEND | **PASS** | Local API/auth/validation tests and source review; deployed business endpoints not exercised. |
| DATABASE | **NOT VERIFIED** | No live database connection; only SQL source and acceptance-query review. |
| VALIDATION | **PASS** | Existing local route, validator, and Edge Function tests; deployed DB constraints not verified. |
| SECURITY | **NOT VERIFIED** | Local controls/tests are positive, but deployed grants/RLS and authenticated staging checks were unavailable. |
| SOCKET.IO | **ISSUES FOUND** | Local auth/authorization tests pass; client diagnostics are missing and deployed transport is unverified. |
| SUPABASE REALTIME | **NOT VERIFIED** | Subscription code and migration acceptance query reviewed; no live delivery test. |
| MODULE INTEGRATION | **ISSUES FOUND** | Source paths exist and local tests pass; initial sync is all-or-nothing and live transactions were not tested. |
| USABILITY | **ISSUES FOUND** | Public contact form and status example issues confirmed; authenticated staff workflows not exercised. |
| OVERALL SYSTEM | **NEEDS ATTENTION** | Local regression results are strong, but confirmed usability/reliability issues and deployment verification gaps remain. |

## 19. What Was NOT Changed

- No application code, tests, database migrations, or configuration were edited.
- No database records, permissions, or publication settings were changed.
- No deployment, production write, authenticated business workflow, or destructive security test was performed.
- No secrets or authentication tokens were requested or exposed.
- The worktree already contained modified and untracked files; all were left untouched.
- This audit report is the only file created for this task.
