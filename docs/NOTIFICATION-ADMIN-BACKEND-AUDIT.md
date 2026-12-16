# Stage 6 — Notification and Administrative Backend Audit

## 1. Executive Summary

Stage 6 adds authenticated Express gateways for notification state changes, notification resolution, POS notification refresh, administrative user workflows, role changes, POS/business-event setting changes, and verification-evidence storage writes. The implementation reuses the active-staff authenticator, role middleware, Stage 1 request validator/error system, and service-role gateway pattern. It also hardens the existing `invite-user` Edge Function so Administrator actions require the Express gateway while invitation acceptance remains available to the invitee.

The application and tests are updated, but this phase is **not deployment-verified**: migration 069 and its database acceptance script have not been run against a development Supabase project.

## 2. Files Modified

- `server/admin/routes.js`, `server/notifications/routes.js`, and `server/app.js`
- `server/validators/schema.js`
- `frontend/supabase-config.js` and `frontend/app.js`
- `supabase/069_notification_admin_api_gateway.sql`
- `supabase/069_notification_admin_api_gateway_acceptance.sql`
- `supabase/functions/invite-user/index.ts`, `validation.ts`, and `validation_test.ts`
- `tests/server/notification-admin-api.test.js`, `tests/server/validation.test.js`, `tests/server/app.test.js`, and `tests/supabase-config.test.js`
- `package.json` and `.env.example`
- `docs/API-REFERENCE.md`, `docs/EXPRESS-BACKEND-SETUP.md`, and `docs/SUPABASE-SETUP.md`

Stage 1–5 implementation files and their audit reports remain in the existing worktree and were not reverted.

## 3. Notification Operations Migrated

- Read/unread state changes now use authenticated Express routes.
- Resolution-state reads and notification resolution use the Manager/Administrator routes.
- POS notification refresh now calls a server-only database wrapper.
- PostgreSQL validates that notification keys identify existing, role-visible records; unresolved-only requirements are applied to resolution.
- The frontend handles failed state changes as errors rather than optimistically reporting success.

Notification/event generation remains database-triggered. Existing Supabase Realtime delivery and role-scoped subscriptions remain in place.

## 4. Administrative Operations Migrated

- Invitation, face-check, account creation, invitation resend/cancel, deactivation/reactivation, and removal actions are proxied by Express to `invite-user`.
- Role changes call the service-role-only PostgreSQL gateway and retain the existing required-reason and last-Administrator safeguards.
- Editable POS and business-event settings use an allowlisted Express route and server-side range checks. Migration 069 removes browser table-write privileges for `pos_settings`.
- Verification-evidence uploads and removals use the Express service-role Storage client, with Administrator checks, image-signature checks, a 5 MiB upload cap, and actor-owned paths.
- The Edge Function independently requires a service-role bearer for Administrator actions and validates the separate actor access token/profile. The invitee `accept` callback remains direct.

## 5. New API Endpoints

| Method and path | Access | Purpose |
| --- | --- | --- |
| `GET /api/notifications/read-state` | All active staff roles | Read role-scoped notification read keys. |
| `GET /api/notifications/resolved-state` | Administrator, Manager | Read resolved notification state. |
| `POST /api/notifications/read` | All active staff roles | Mark existing visible keys read. |
| `POST /api/notifications/unread` | All active staff roles | Mark existing visible keys unread. |
| `POST /api/notifications/resolve` | Administrator, Manager | Resolve existing visible notifications. |
| `POST /api/notifications/pos-refresh` | Administrator, Manager | Run existing POS notification automation. |
| `POST /api/admin/user-management` | Administrator | Proxy supported account/invitation actions. |
| `PATCH /api/admin/users/:id/role` | Administrator | Change a staff role with a reason. |
| `PATCH /api/admin/pos-settings/:key` | Administrator | Update an allowlisted POS/business-event setting. |
| `POST /api/admin/verification-evidence/:folderId/:kind` | Administrator | Upload an ID or selfie image. |
| `DELETE /api/admin/verification-evidence` | Administrator | Remove actor-owned evidence objects. |

## 6. Validation Rules Added

- Notification key arrays contain 1–500 keys, each 1–300 safe characters; database wrappers reject missing, stale, or role-invisible records.
- Role updates require a supported application role, valid target UUID, and nonblank reason.
- Administrative request bodies are action-specific; nested verification values, consent, masked ID values, face descriptors, and evidence paths are checked before proxying.
- POS setting keys are allowlisted. Numeric formats, integer-only values, and configured ranges are checked in Express and repeated in PostgreSQL. Business-event threshold triggers remain an additional database check.
- Evidence accepts only JPG/PNG with matching file signatures, at most 5 MiB per file; paths are constrained to the authenticated Administrator's own evidence folder.
- Malformed requests and unsupported fields use the shared validation error format.

## 7. Authorization Rules Added

- Routes require a valid Supabase access token and an active staff profile.
- Notification read/unread is allowed for Administrator, Manager, Receptionist, Inventory Clerk, and Chef / Kitchen Staff.
- Notification resolution and POS notification refresh are restricted to Administrator and Manager.
- User management, role changes, settings changes, and verification-evidence writes are Administrator-only.
- PostgreSQL wrappers independently verify the active actor and allowed role.
- Administrative Edge actions require the service-role gateway credential plus an actor token that resolves to an active Administrator.

## 8. Security Improvements

- Browser adapters no longer call notification mutation RPCs, role-update RPCs, Administrator Edge actions, or verification-evidence Storage write methods directly.
- Migration 069 revokes authenticated execution of legacy notification and role mutation RPCs; grants the replacement wrappers to `service_role`; and revokes direct `INSERT`, `UPDATE`, and `DELETE` on `pos_settings` from `PUBLIC`, `anon`, and `authenticated`.
- Restrictive Storage policies close authenticated browser insert/update/delete access to `verification-evidence`.
- The existing invitation Edge Function remains a second authorization boundary, not a bypass around Express.
- Notification and Administrator API routes have independent configurable rate limits.

## 9. Example Accepted Requests

```http
POST /api/notifications/read
Authorization: Bearer <active-staff-token>
Content-Type: application/json

{"notification_keys":["system:<existing-visible-notification-id>"]}
```

```http
PATCH /api/admin/pos-settings/business_event_large_sale_threshold
Authorization: Bearer <administrator-token>
Content-Type: application/json

{"value":"25000.50"}
```

```http
PATCH /api/admin/users/<user-uuid>/role
Authorization: Bearer <administrator-token>
Content-Type: application/json

{"role":"Manager","reason":"Approved role reassignment"}
```

## 10. Example Rejected Requests

- Manager calling an Administrator-only user-management, role, setting, or evidence-write endpoint: `403`.
- Missing/invalid staff token: `401`.
- `business_event_daily_waste_count_threshold` set to `"1001"`, an exponent-form number, or a fractional integer: `422`.
- Invalid setting key, unknown role, malformed verification record, or evidence with a mismatched MIME/signature: `422`.
- Resolving a non-existing, stale, or role-invisible notification: `404`/validation error.
- Direct browser execution of revoked notification/role RPCs or direct `pos_settings` writes: denied after migration 069 is applied.

## 11. Direct Write Paths Removed

- Notification read/unread/resolution and POS notification refresh calls are routed through Express.
- Role updates no longer call the browser-accessible legacy role RPC.
- Administrative `invite-user` actions are accepted only from the internal service-role gateway; Express forwards the actor token separately.
- POS/business-event settings are routed through Express, and the migration revokes browser DML privileges on `pos_settings`.
- Evidence upload/removal moved from direct browser Storage operations to Express; the migration installs restrictive write policies.

## 12. Remaining Risks

- **Deployment gate:** migration 069 and its acceptance script are not applied or live-verified. Apply prerequisites 065–068 and the referenced notification, settings, user-management, verification, and Storage migrations first; run the acceptance script before deploying frontend/API changes.
- Express still requires correctly protected `SUPABASE_SERVICE_ROLE_KEY`, configured CORS origins, HTTPS, and production rate-limit settings.
- Verification-record and user-management list reads remain direct Supabase reads under their existing RLS policies; this stage migrates writes, not those reads.
- Invitation acceptance remains a direct invitee callback by design. Face sign-in remains a separate pre-authentication Edge Function.
- Other pricing/catalog administration tables (for example charge items, package tiers, discounts, and buffet rates) retain their existing workflows and are not covered by this notification/account migration.
- Setting updates rely on existing database trigger safeguards; this stage does not add a dedicated audit-log record for every setting edit.

## 13. Stage 7 Readiness

The code is ready for the next scoped migration after migration 069 and its acceptance script pass in a development Supabase project. Stage 7's target module is not specified here; define that scope after the deployment gate and remaining-risk review. Do not treat Stage 6 as production-ready until database acceptance, Edge Function deployment, and an end-to-end role matrix check succeed.

## 14. What Was NOT Changed

- Business-event creation, operational automation, PostgreSQL triggers, and Supabase Realtime delivery were not redesigned.
- Existing notification/user-management list reads and authentication provider behavior were retained.
- Invitation acceptance and pre-authentication face login remain separate workflows.
- No additional inventory, production, waste, POS transaction/shift, reservation, table, or reporting changes were made in this stage; their Stage 1–5 gateways remain as previously implemented. Unrelated catalog administration was also left unchanged.

## 15. Test Results

- `npm test`: **245 passed, 0 failed**.
- `deno test supabase/functions/invite-user/validation_test.ts`: **12 passed, 0 failed**.
- `deno check supabase/functions/invite-user/index.ts`: passed.
- JavaScript syntax checks and `git diff --check`: passed.
- Migration 069 SQL acceptance: **not run against a live Supabase database**; deployment remains blocked on that verification.
