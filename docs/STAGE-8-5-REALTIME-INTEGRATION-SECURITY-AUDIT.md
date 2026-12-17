# Stage 8.5 Realtime and Backend Integration Security Audit

**Project:** Restaurant Operations Management System (ROMS)

**Assessment:** Source review and local automated tests
**Status:** Source corrections implemented; live Supabase and deployed Socket.IO verification **NOT VERIFIED**

## 1. Executive Summary

The review confirmed that ROMS has two separate realtime paths: Supabase Realtime/Postgres Changes delivers database changes, while Socket.IO sends small, transient change signals to server-assigned staff rooms. PostgreSQL/Supabase remains authoritative; Socket.IO payloads are not used as business records.

Three confirmed gaps were corrected:

1. The default persisted-notification verifiers referenced `createClient` without importing it, causing real Supabase-backed event verification to fail closed.
2. Socket.IO connections retained the role rooms assigned at handshake even after a profile role/status change. The server now revalidates connected sessions every 60 seconds, and the browser reconnects when it observes a role change.
3. The frontend subscribed to eight POS billing/pricing tables missing from the repository’s Realtime publication migrations. Forward-only migration 079 adds these tables without changing RLS or grants.

All **266 local Node tests passed**. Local socket tests use mocked authentication/verification services; they do not prove the deployed Supabase ACLs, RLS behavior, publication state, or live delivery.

## 2. Audit Scope

Reviewed Socket.IO authentication, role-room assignment, publish events, payload handling, notification verification, frontend reconnection and sign-out, Supabase Postgres Changes subscriptions, RLS and publication migrations, and the inventory, production, waste, POS, reservation, and notification update paths.

No secrets were opened. No live Supabase project or production data was accessed. No migration was applied and no deployment was performed.

## 3. Existing Realtime Architecture

- **Supabase Realtime:** The browser creates a user/view-specific channel and subscribes only to the tables selected for the current view and application role. Row changes schedule an authoritative refresh from Supabase. The client also refreshes data after channel recovery.
- **Socket.IO:** The browser sends the Supabase access token during handshake. The server verifies the token and Active profile, then assigns role rooms. Allowed event payloads contain event metadata and approved identifiers only. Receiving clients reload relevant records from Supabase.
- **Business notifications:** PostgreSQL triggers persist role-targeted notification rows. A target-role client forwards the notification ID/event to Socket.IO; the server verifies the persisted row and fixed role targets before broadcasting.
- **Public reservations:** Express calls the reservation RPC and broadcasts `reservation-created` only after a successful database response.

These are separate transports and lifecycles. Supabase Realtime carries authorized database changes; Socket.IO carries transient UI change signals. Neither channel is a durable event log.

## 4. Socket.IO Authentication Assessment

**Source assessment: PASS after correction.**

- Missing tokens, invalid/inactive accounts, and unknown roles are rejected.
- The server uses the authenticated Supabase user ID and the matching active profile role; clients cannot choose their identity.
- Authentication failures return generic connection errors rather than internal Supabase details.
- Existing sockets are revalidated every 60 seconds. If the account is inactive, the role changed, or revalidation fails, the server disconnects the socket and clears the previous room memberships.
- When the frontend observes an active profile role change, it reconnects with the current Supabase session. Sign-out disconnects the Socket.IO client and removes the current Supabase Realtime subscription.

Expired/revoked access tokens and account changes were simulated through mocked authentication in local tests. Actual Supabase token expiry, revocation, and profile event delivery were not tested.

## 5. Role-Based Authorization Assessment

**Source assessment: PASS.**

- Rooms are assigned by the server from the project’s existing roles: Administrator, Manager, Receptionist, Inventory Clerk, and Chef / Kitchen Staff.
- Receptionists also join the existing cashier room; ROMS has no separate Cashier account role.
- Client `join-room` requests are rejected.
- Client publication requires the event to be allowlisted and the authenticated role to be among that event’s configured recipients.
- Persisted business and notification events are verified against database records and are sent only to the database-approved target roles.
- POS notification rows are restricted by their existing Admin/Manager policy; general notifications use their existing target-role RLS policy.

Local Socket.IO tests cover role delivery, unauthorized event publication, and attempted room joining. Effective live role grants and RLS remain unverified.

## 6. Event Payload Validation

**Source assessment: PASS after correction.**

- Only known event names and event types are accepted.
- Identifier fields are format-checked; business events require both entity and notification IDs.
- Unapproved fields are not forwarded. Events carry metadata/identifiers, not quantities, payment details, guest contact details, or full business records.
- Socket.IO messages are now capped at 16 KB. Client publications remain limited to 30 per socket per 10-second window.
- Repeated persisted-notification events are deduplicated for 10 seconds per Node process.
- The default Supabase-backed verifiers now import and use the Supabase client correctly. Verification errors are not returned to clients and logs record only the error class.

The deduplication map is process-local, not shared across multiple backend instances.

## 7. Backend Integration Assessment

**Source assessment: PASS for reviewed paths; live database behavior NOT TESTED.**

- **Inventory/product/receiving/count:** Browser adapters call the authenticated inventory API and publish update signals only after a successful response with a valid result.
- **Production:** Start/complete adapters publish after successful API responses; the database remains the source of consumption and production records.
- **Waste:** Ingredient and prepared-food waste adapters publish only after successful API responses and valid returned records.
- **POS:** Bill, walk-in, shift, cash, approval, and deposit adapters publish after successful API/RPC completion.
- **Reservations/tables:** Staff writes publish after a successful API result. The public reservation route broadcasts only after the reservation RPC returns a valid reference.
- **Notifications:** Database-generated notifications are persisted before the Supabase Realtime client forwards their IDs. Socket.IO verifies the record before delivery.

Failed API/RPC calls throw or return an error before their corresponding success signal is published. Recipients refresh authoritative data rather than trusting event content. Tests use mocks and do not establish atomic behavior against a live database.

## 8. Supabase Realtime Security

**Migration/source assessment: PASS with one publication coverage correction; deployed state NOT VERIFIED.**

- The frontend’s role-specific table allowlists are a UX optimization, not a security boundary. Database grants and RLS are authoritative.
- Reviewed source policies include self-scoped profile reads, role-scoped operational table reads, target-role filtering for `notifications`, and Admin/Manager target-role filtering for `pos_notifications`.
- Existing migrations publish the core operations and notification tables. The eight billing/pricing tables subscribed to by the frontend (`pos_bill_lines`, `pos_bill_payments`, `pos_charge_items`, `pos_charge_item_variants`, `pos_package_tiers`, `pos_package_inclusions`, `pos_discounts`, and `pos_settings`) were missing from those publication migrations.
- Migration 079 adds only those tables to `supabase_realtime`. It does not modify RLS policies or table grants.
- The read-only acceptance query checks publication membership, RLS enabled state, authenticated `SELECT` privilege, and the presence of an authenticated SELECT/ALL policy across the frontend’s subscribed tables.

Neither the migration nor acceptance query has been run against Supabase. Their live publication and privilege results are **NOT VERIFIED**.

## 9. Connection and Reconnection Testing

**Local test coverage: PASS; live network behavior NOT TESTED.**

- Initial connection uses the current session token.
- `SIGNED_IN` and `TOKEN_REFRESHED` establish/re-establish the socket; `SIGNED_OUT` disconnects it.
- The client now exposes a controlled refresh operation used on profile-role changes.
- Supabase Realtime channel recovery schedules a data resync from Supabase.
- Local tests cover client reconnection with the current session and server disconnection on mocked role/status changes.
- Real network interruption, actual token refresh/expiry, multiple browser sessions against Supabase, and missed-event recovery against a deployed service were not exercised.

## 10. Confirmed Security and Integration Findings

| Finding | Impact | Correction |
|---|---|---|
| Missing Supabase client import in default notification verifiers | Persisted notification/business events could not be verified and therefore failed closed in production | Added the Supabase client import and a verifier construction regression test |
| Long-lived sockets were not revalidated | A socket could retain previous role rooms after a profile status/role change | Added 60-second server-side revalidation and client reconnect on observed role changes |
| Eight frontend-subscribed POS tables were absent from repository publication migrations | Postgres Changes for those tables could not be relied on from the migration-defined setup | Added idempotent forward migration 079 and a read-only acceptance query |

No confirmed cross-role data disclosure or unauthorized Socket.IO room-join path was found in the reviewed source.

## 11. Files Modified

- `server/realtime.js`
- `frontend/realtime-client.js`
- `frontend/app.js`
- `tests/server/realtime.test.js`
- `tests/realtime-client.test.js`
- `supabase/079_realtime_subscription_publication.sql`
- `supabase/079_realtime_subscription_publication_acceptance.sql`
- `docs/API-REFERENCE.md`
- `docs/HYBRID-BACKEND-ARCHITECTURE.md`
- `docs/STAGE-8-5-REALTIME-INTEGRATION-SECURITY-AUDIT.md`

Other dirty worktree files were pre-existing and were not reverted.

## 12. Security Corrections Implemented

- Fixed default Supabase notification verification setup.
- Revalidated each connected Socket.IO session every 60 seconds and disconnected stale/invalid sessions.
- Reconnected Socket.IO when the frontend receives an active profile role change.
- Limited Socket.IO message size to 16 KB and minimized verification error details in logs.
- Added the missing frontend-subscribed publication tables in a new forward-only migration.
- Added a read-only SQL acceptance check. No SQL was automatically applied.

## 13. Tests Performed

- Full `npm test` Node regression suite.
- Focused local Socket.IO tests for missing/invalid/inactive/unknown-role authentication, role/status revalidation, room/event authorization, notification verification/deduplication, and publication rate limiting.
- Frontend realtime-client tests for initial connection, missing API configuration, and reconnect with the current session.
- JavaScript syntax checks for changed JavaScript files.
- `git diff --check`.
- Static check that the new acceptance query contains no data-changing SQL statements.

## 14. Test Results

| Test type | Result |
|---|---|
| Local Node regression suite | **PASS — 266 passed, 0 failed** |
| Focused Socket.IO/client tests | **PASS** |
| Changed JavaScript syntax checks | **PASS** |
| Patch whitespace check | **PASS** |
| SQL acceptance query static read-only check | **PASS** |
| Supabase/PostgreSQL integration | **NOT RUN** |
| Live Socket.IO/Supabase Realtime deployment verification | **NOT RUN** |

Local socket tests exercise a real local Socket.IO server/client transport with mocked auth and verification callbacks. They are not database integration tests.

## 15. Remaining Risks

1. Live Supabase table grants, RLS policies, publication membership, and migration history remain unverified.
2. Account deactivation/role change and token expiry/revocation propagation depend on working Supabase profile/auth events or the 60-second server revalidation.
3. Event deduplication and Socket.IO rooms are process-local. Multiple backend instances need an appropriate Socket.IO adapter/shared dedupe strategy before relying on cross-instance broadcasts.
4. Socket.IO and Supabase Realtime are transient transports; durable state is in PostgreSQL. Reconnection should refresh from the database, not assume event delivery.
5. Hosting origin/CORS configuration and the deployed backend version were not revalidated as part of this stage.

## 16. Deployment Verification Requirements

1. Review the migration history in a non-production Supabase project and apply migration 079 through the normal deployment workflow if it is not already applied.
2. Run `079_realtime_subscription_publication_acceptance.sql` in that non-production project. Investigate any failing row; do not infer database security from the local test suite.
3. With two test staff accounts of different roles, verify allowed and excluded Postgres Changes and Socket.IO event delivery.
4. In staging, test role change, account deactivation, sign-out, token refresh, reconnect, and authoritative data resynchronization.
5. Confirm the latest backend is deployed and verify logs do not include sensitive authentication or Supabase error details.
6. Do not run destructive or customer-notification tests against production.

## 17. Stage 8.6 Readiness

**Stage 8.6 was not started.** Stage 8.5 source changes and local regression testing are complete, but live migration acceptance and deployed integration checks remain pending. Do not treat Stage 8.5 as fully production-verified until those staging checks pass.

## 18. What Was NOT Changed

- No migration was applied to any database.
- No production or staging data was read or modified.
- No RLS policy, role definition, grant, business calculation, or unrelated workflow was redesigned.
- No automated deployment was performed.
- No actual email or customer notification was sent.
