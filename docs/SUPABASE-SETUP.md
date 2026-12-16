# Supabase deployment and account setup

## Initial schema versus upgrades

Run [`supabase-schema.sql`](../supabase/supabase-schema.sql) only when initializing a new or empty Supabase project. For a database that already contains production data, do not rerun this 4,000+ line baseline to install later changes. Back up the database and apply only the incremental migration files that have not already succeeded, in order. The recent cashier-shift and Activity Log updates are documented under migrations 036 and 037 below.

> **Migration-numbering conflict:** The `main` and `test` branches each use migration labels 042–047 for different SQL changes. Do not apply these numbered files to the same database until the team reconciles the sequence against migrations already applied and updates the deployment instructions. This source merge does not apply database migrations.

### Initial setup for a new project

1. Back up the project before changing its database.
2. Run [`supabase-schema.sql`](../supabase/supabase-schema.sql) in the Supabase SQL Editor as the project database owner.
3. Check `public.app_records_migrations` for `typed_app_records_backfill_v1`. The supported collections are copied into typed tables atomically; the legacy JSON table remains locked as an archive.
4. If the migration marker is missing, inspect `public.app_records_migration_errors` in the SQL Editor, repair the reported legacy row, and rerun the schema. A failed backfill does not delete the source records.
5. Confirm the migrated counts in the typed tables before deploying the updated browser files.

The schema deliberately does not import the old `users` collection as real accounts. It removes the former anonymous `app_records` policies and grants public access only to the reservation RPCs.

## Reservation reference email

The Landing Page sends a reservation reference email only after `public_create_reservation` succeeds. The `send-reservation-email` Edge Function verifies the reference and email against a Website reservation and reports its current status (normally **Pending**); it does not change the reservation workflow. If email delivery fails, the customer still sees the saved reference and the reservation remains saved.

The function uses Nodemailer with Gmail SMTP and a Gmail App Password; Google Cloud OAuth credentials are not used. Enable 2-Step Verification on the sender's Google account, then create an App Password in the account's Security settings. Set `GMAIL_USER` to that account and `GMAIL_APP_PASSWORD` to its 16-character App Password in Supabase Edge Function secrets. Do not put either value in browser code or commit them. Supabase supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to deployed Edge Functions.

Deploy with:

```text
supabase functions deploy send-reservation-email --no-verify-jwt
```

JWT verification is disabled for this public customer flow. The function accepts only a reservation reference and email, checks both against the database using the server-side service key, and builds the email from the matched row. Keep the service key and Gmail App Password server-side. Test delivery with a real Website reservation in a non-production project before using the function for customer bookings.

SMTP availability depends on the Edge Function runtime and network policy. A successful deployment does not guarantee Gmail SMTP can be reached. After setting the secrets, send a test reservation and check the `send-reservation-email` function logs. If the runtime blocks Gmail SMTP, use an email service with an HTTPS API instead.

## Phase 1 inventory foundation

The Phase 1 migration is additive and depends on the base schema above. Before applying it, make and verify a database backup, then run [`phase8_inventory_architecture_migration.sql`](../supabase/phase8_inventory_architecture_migration.sql) as the database owner in a non-production project first. Do not apply it to a live project until the non-production checks pass.

If you already applied an earlier version of Phase 8, do **not** paste and rerun the full Phase 8 file. Back up the database, then run [`phase8_receiving_invoice_upgrade.sql`](../supabase/phase8_receiving_invoice_upgrade.sql) instead. It adds only the invoice fields and receiving batch/RPC behavior, and is safe to rerun. If Phase 8 has not been applied at all, apply the current full Phase 8 migration first; do not run both files for the same database.

For an existing Phase 8 database, also run [`phase8_product_details_upgrade.sql`](../supabase/phase8_product_details_upgrade.sql) after the receiving invoice upgrade. This separate, rerunnable upgrade adds preferred supplier, expiry tracking, and product notes. Do not rerun the full Phase 8 migration to add these fields. Fresh installations using the current full Phase 8 migration do not need this additional upgrade.

For databases that already have Phase 8 applied and expose inventory batches to Chef / Kitchen Staff as required by the production board, run [`058_kitchen_inventory_batch_read.sql`](../supabase/058_kitchen_inventory_batch_read.sql). This migration changes only the read policy for `inventory_batches`; it does not grant write access. Verify the change with [`058_kitchen_inventory_batch_read_acceptance.sql`](../supabase/058_kitchen_inventory_batch_read_acceptance.sql).

For server-enforced Turnstile protection on public reservations, apply [`062_require_turnstile_for_public_reservations.sql`](../supabase/062_require_turnstile_for_public_reservations.sql) after migration 061, then run [`062_require_turnstile_for_public_reservations_acceptance.sql`](../supabase/062_require_turnstile_for_public_reservations_acceptance.sql). The reservation RPC is restricted to `service_role`; deploy Express with `SUPABASE_SERVICE_ROLE_KEY` configured as a server-side secret.

For face-login head-turn challenges, back up the project and apply [`063_face_login_challenge_liveness.sql`](../supabase/063_face_login_challenge_liveness.sql), then [`064_face_login_head_turn_challenges.sql`](../supabase/064_face_login_head_turn_challenges.sql), as the database owner. Migration 064 changes the challenge from three mixed actions to two randomized head turns and clears only temporary, short-lived in-progress challenges. Run [`064_face_login_head_turn_challenges_acceptance.sql`](../supabase/064_face_login_head_turn_challenges_acceptance.sql); it checks table/RPC privileges, issuance, IP binding, expiry, single-use consumption, and rejection of duplicate or non-turn actions, then rolls back its test data. Deploy the updated `face-login` Edge Function and frontend together after the migrations. Keep `verify_jwt = false` for pre-authentication and the service-role key server-side. The client-reported turns do not provide robust presentation-attack detection or prove a genuine camera.

For the inventory API migration, back up the project and apply [`065_inventory_api_gateway.sql`](../supabase/065_inventory_api_gateway.sql) after the already-applied inventory and product-lifecycle migrations. Run [`065_inventory_api_gateway_acceptance.sql`](../supabase/065_inventory_api_gateway_acceptance.sql) to verify that authenticated clients cannot execute inventory write RPCs or directly insert movements/counts and that `service_role` can call the server-only wrappers. Deploy the Express and frontend changes only after these checks pass. The API must have `SUPABASE_SERVICE_ROLE_KEY` configured as a server-side secret; inventory requests still require a valid active staff session, and the database wrapper independently checks the actor's current role.

For production and waste API writes, first apply migration 065 above, then back up the project and apply [`066_production_waste_api_gateway.sql`](../supabase/066_production_waste_api_gateway.sql). Run [`066_production_waste_api_gateway_acceptance.sql`](../supabase/066_production_waste_api_gateway_acceptance.sql) to verify authenticated clients cannot execute legacy production/waste write RPCs or write production, batch, and waste tables directly, and that only `service_role` can execute the gateway wrappers. Deploy the matching Express/frontend changes only after the acceptance check passes. Production batch completion remains transactional: it records history, updates batch state, and consumes ingredients together. Waste remains append-only and its existing stock triggers and idempotent RPC behavior are preserved behind the gateway.

For POS bill, payment, shift, and cash-drawer writes, apply [`067_pos_api_gateway.sql`](../supabase/067_pos_api_gateway.sql) after 065 and 066, then run [`067_pos_api_gateway_acceptance.sql`](../supabase/067_pos_api_gateway_acceptance.sql). The acceptance verifies that browser roles cannot execute the migrated write RPCs or directly mutate POS financial tables, while the Express `service_role` can execute the new wrappers and authenticated reads remain available. Deploy the matching backend/frontend only after acceptance succeeds. The existing PostgreSQL bill/shift transactions and idempotency behavior remain authoritative. Reservation-deposit writes remain in their existing RPC workflows; migration 068 subsequently moves stale-booking resolution and reservation/table management behind Express. The POS Walk-in-and-bill operation retains its existing atomic reservation/table side effects.

For authenticated reservation and table-management writes, apply [`068_reservation_table_api_gateway.sql`](../supabase/068_reservation_table_api_gateway.sql) after migrations 065–067 and the applicable reservation/table workflow migrations (including 062, 033, and phases 12–16). Run [`068_reservation_table_api_gateway_acceptance.sql`](../supabase/068_reservation_table_api_gateway_acceptance.sql) as the database owner before deploying the matching Express/frontend changes. It verifies service-role-only wrappers, revocation of browser reservation/table DML and legacy table-clean/stale-booking functions, retained authenticated reads, and the capacity, overlap, and duplicate-reservation triggers. Public reservation creation remains available only through the Turnstile-protected Express endpoint and service-role RPC. Reservation-deposit recording and decisions remain outside migration 068.

For notification mutations, role and POS/business-event setting updates, and verification-evidence writes, apply [`069_notification_admin_api_gateway.sql`](../supabase/069_notification_admin_api_gateway.sql) after migrations 065–068 and the applicable notification, POS settings, user-management, verification-record, and Storage setup migrations (including 025, 032, 041, 053, 059, 060, and 061). Run [`069_notification_admin_api_gateway_acceptance.sql`](../supabase/069_notification_admin_api_gateway_acceptance.sql) as the database owner before deploying the matching Express/frontend changes and updated `invite-user` Edge Function. It verifies that authenticated users cannot execute legacy notification/role mutation RPCs or directly insert, update, and delete `pos_settings`, that service-role-only wrappers are granted, and that restrictive Storage policies prevent authenticated browser writes to `verification-evidence`. Authenticated reads, including existing Administrator-scoped verification reads, remain governed by their existing policies. Invitation acceptance remains a direct invitee callback; Administrator actions must pass through Express, whose Edge Function request uses the service-role bearer plus the Administrator's separate actor token. Configure the `ADMIN_RATE_*` and `NOTIFICATION_RATE_*` settings documented in [`EXPRESS-BACKEND-SETUP.md`](EXPRESS-BACKEND-SETUP.md).

After it runs:

1. Inspect `public.inventory_migration_issues` for products with unknown unit conversions, duplicate product names, and legacy production rows without a recipe mapping. Resolve each issue before relying on converted quantities or migrated recipe versions.
2. Verify each positive existing stock balance has exactly one opening batch and matching opening movement. Its received date is the migration date and it has no expiration date because legacy data did not store either value.
3. Verify duplicate legacy recipe names are represented as versions with only the latest recipe active; compare recipe versions and ingredient quantities with the source tables.
4. Confirm the application loads product and recipe data through `costtrack_load_products()` and `costtrack_load_recipes()`. After migration 065, product writes go through the Express API and server-only `costtrack_api_save_product()` wrapper; recipe edits still use `save_recipe()`. The product form uses active category, unit, and supplier suggestions; expiry-tracked products require an expiration date when received.
5. Test all roles, especially that Chef / Kitchen Staff cannot read product or recipe costs, and that only Administrators can create or edit products.
6. After applying the full migration or the receiving upgrade, the receiving panel saves an invoice and multiple product lines through Express and the server-only `costtrack_api_receive_delivery()` wrapper. Confirm the supplier, invoice, dates, quantities, costs, lot numbers, and expiration dates are saved with their stock movements and inventory batches.

To add the active **Vegetables** and **Aromatics** choices to the Add Product category dropdown, apply [`045_add_vegetables_and_aromatics_product_categories.sql`](../supabase/045_add_vegetables_and_aromatics_product_categories.sql) after the Phase 8 inventory migration. The form reads active categories from `public.product_categories`; no browser-code change is needed. Verify with [`045_add_vegetables_and_aromatics_product_categories_acceptance.sql`](../supabase/045_add_vegetables_and_aromatics_product_categories_acceptance.sql), then reopen Add Product to load the updated options.

To add **Sauces, Condiments & Seasonings** as one active category, apply [`046_add_sauces_condiments_seasonings_category.sql`](../supabase/046_add_sauces_condiments_seasonings_category.sql) after migration 045. Verify with [`046_add_sauces_condiments_seasonings_category_acceptance.sql`](../supabase/046_add_sauces_condiments_seasonings_category_acceptance.sql), then reopen Add Product to load the updated options.

To retire the old **Sauces** category while preserving existing product references, apply [`047_deactivate_legacy_sauces_category.sql`](../supabase/047_deactivate_legacy_sauces_category.sql) after migration 046. Verify with [`047_deactivate_legacy_sauces_category_acceptance.sql`](../supabase/047_deactivate_legacy_sauces_category_acceptance.sql). The inventory category filter now uses active categories from the same catalog as Add Product, so the combined category appears even before products are assigned to it.

The new dish/version tables are a migration baseline; recipe edits still use the legacy recipe tables and RPC until those workflows are migrated. The new receiving RPC records each delivery as a batch and stock movement, while the existing inventory transaction trigger updates on-hand stock. Until Phase 9 is applied, production, waste, and physical-count writes remain on their legacy workflows. Phase 9 adds a production status queue but still uses the existing production stock trigger; FIFO/FEFO consumption is not enabled. Do not replay old inventory movements into opening batches or apply both legacy and new writes for the same receipt. The migration is designed to be rerunnable but has no automatic rollback; restore the verified backup if rollback is required.

## Automatic invoice, batch, and shelf-life values

After the existing inventory migrations, apply [`034_inventory_automatic_receipt_dates.sql`](../supabase/034_inventory_automatic_receipt_dates.sql) as the database owner. This additive migration adds `shelf_life_days` to products and replaces the receiving RPC with server-validated automatic behavior.

The browser generates a unique invoice number and lot/batch number for display, while the RPC generates the authoritative fallback lot number and recalculates expiration dates for products with an Administrator-configured shelf life. Invoice and received dates use the Manila business date and cannot be future-dated or earlier than the invoice date. A manual expiration date remains allowed only for tracked products that do not have a configured shelf life.

## Phase 9 buffet production board

After the Phase 8 inventory migration and any required Phase 8 upgrades above are complete, back up the database and run [`phase9_buffet_production_migration.sql`](../supabase/phase9_buffet_production_migration.sql) once in the Supabase SQL Editor as the database owner. Do not rerun Phase 8 to enable the production board.

Phase 9 adds recipe batch yield, per-service prep targets, and Chef-facing preparation notes. It also creates a separately numbered batch queue; starting a batch does not deduct stock, while marking it Ready creates the append-only production log and applies the existing stock deduction atomically. Historical production logs are summarized as Ready batches, with unknown cooking/ready times left blank.

After applying it, confirm that `costtrack_load_recipes()` returns the new recipe fields and the app can load, start, and complete batches for today. Test all three actions with a recipe that has enough inventory, then test a batch with insufficient inventory to confirm it remains Cooking and no stock is deducted. Chef / Kitchen Staff can run the board but cannot edit recipe setup or view recipe costs; Administrators and Managers can configure categories, ingredients, yield, target, and prep notes. Apply this migration before deploying the updated app files.

## Phase 10 custom portions and production history

After Phase 9 is applied, back up the database and run [`phase10_custom_portions_production_history.sql`](../supabase/phase10_custom_portions_production_history.sql) as the database owner before deploying the updated app. This additive upgrade lets the Chef start each numbered cooking batch with half/full recipe yield or a custom whole-number portion amount (1–10,000). Recipe ingredient stock use is scaled to the chosen portions while each production log still counts as one physical batch.

The board’s Production history can filter by date range (up to 91 days), activity time, dish, and Cooking/Ready status. Activity time means the start time for a cooking batch or the ready time for a completed batch. Phase 9 backfilled earlier logs as completed batches but could not recover their exact times; these older entries are shown as “Not recorded (legacy)” and are excluded when a time filter is applied. Test a half-yield and custom-size batch, then confirm the stock deduction is proportional and its history shows the selected portions and timestamps.

## Phase 11 quick waste logging

After Phase 10, back up the database and run [`phase11_waste_workflow_migration.sql`](../supabase/phase11_waste_workflow_migration.sql) as the database owner before deploying the updated app. It adds waste-entry notes, an activity timestamp, and the authenticated staff ID. Existing waste entries remain intact; their historical times and staff are left unknown.

The waste form has searchable ingredient selection, a required single-choice reason chip group, a server-time display, a stock balance preview, optional notes, and optional production-log context. “Other” requires a note. The Manila-local server timestamp is read-only; the database replaces any client-supplied timestamp and date on both RPC and direct inserts. Before saving, the user confirms the quantity and estimated remaining stock. Waste entries remain append-only, and the database atomically deducts stock once and rejects a deduction that would make stock negative. Waste history can be filtered by date, time, ingredient, reason, and staff (including legacy entries). Estimated costs remain restricted to Administrators and Managers.

After migration 020, apply [`021_waste_server_timestamp.sql`](../supabase/021_waste_server_timestamp.sql) as the database owner before deploying the matching browser files. Migration 021 does not rewrite existing waste rows. It enforces the supported reason list and non-blank “Other” notes, sets timestamps and Manila dates on the server, and aligns direct-insert RLS with the waste RPC/UI roles; Inventory Clerk read access to waste reports is unchanged. Run [`021_waste_server_timestamp_acceptance.sql`](../supabase/021_waste_server_timestamp_acceptance.sql) as the database owner; it requires an existing Manager profile and an ingredient with stock, checks server timestamps, validation, idempotent retry, stock deduction, and existing report aggregation, then rolls back all fixtures. Roll back 021 with [`021_waste_server_timestamp_rollback.sql`](../supabase/021_waste_server_timestamp_rollback.sql) before rolling back migration 020.

## Prepared-food and leftover waste

After Phase 9 has created `production_batches` and migration 021 is installed, back up the project and apply [`035_prepared_food_waste.sql`](../supabase/035_prepared_food_waste.sql) as the database owner before deploying the matching app. This additive migration stores cooked-dish waste in `prepared_food_waste_logs`, separate from `waste_logs`; its append-only RPC validates portions and reasons, captures the staff and time, audits the entry, and never invokes an ingredient-stock trigger. An optional ready production batch is stored as context only. Run [`035_prepared_food_waste_acceptance.sql`](../supabase/035_prepared_food_waste_acceptance.sql) to verify RLS, append-only enforcement, audit fields, idempotent retry, role denial, and unchanged ingredient stock. The acceptance requires Manager and Inventory Clerk profiles plus an ingredient with positive stock, and rolls back its fixture. The rollback script refuses to drop the feature if any prepared-food waste records exist.

The Waste Logs page asks staff to choose Ingredient Waste or Prepared Food / Leftovers before entering details. Ingredient waste retains its existing stock preview, confirmation, and deduction. Prepared-food entries record dish, portions, reason, date, and optional batch without returning or deducting recipe ingredients. Reports show ingredient units and prepared portions separately; combined totals represent waste-entry counts, not a sum of unlike units or a new waste-cost calculation.

## Phase 4 business event engine

After the inventory, POS, reservation, production, and prepared-food waste migrations are installed, back up the project and apply [`059_business_event_engine.sql`](../supabase/059_business_event_engine.sql) as the database owner. The migration requires Supabase's `pg_cron` extension for production-delay events; it enables the extension and schedules a five-minute check. It uses PostgreSQL `AFTER` triggers so business-event notification rows commit or roll back with the underlying successful operation. Event history stays in the existing `notifications` table and appears in both the Notification Center and Activity Log for targeted roles; no business-record snapshots are copied into Socket.IO or `audit_logs`.

The migration adds three Administrator-editable thresholds to Pricing & Billing Setup:

- Large sale: PHP 10,000 initial paid-total threshold for a bill that transitions to Closed.
- Daily waste: 5 waste-entry threshold. The count includes ingredient and prepared-food entries dated today in Manila time; it does not add their unlike quantities.
- Production delay: 60 minutes after a batch starts in Cooking.

Reservation rejection is represented by the existing `Pending` to `Cancelled` transition; the database status/workflow is not expanded. Production target reached uses the existing `prep_target` and ready-batch covers. A `Needs review` shift is considered closed for event purposes because it is an existing closing status.

Run [`059_business_event_engine_acceptance.sql`](../supabase/059_business_event_engine_acceptance.sql) as the database owner. It checks the business-event functions, trigger installation, scheduled job, durable notification storage, low-stock role targets, and deduplication; its fixture is rolled back. In a staging project, also exercise each real status transition and threshold: cross an ingredient minimum and reach zero, approve/cancel/complete reservations, start/complete production and cross a prep target, leave a batch Cooking past its delay, close a shift and bill (including one above the large-sale threshold), and exceed the daily waste-entry threshold. Confirm that connected staff receive only events assigned to their roles, that event history appears in both notification views, and that Socket.IO payloads contain only event and entity identifiers.

To disable event generation, run [`059_business_event_engine_rollback.sql`](../supabase/059_business_event_engine_rollback.sql). It removes the event triggers and scheduled job but intentionally retains threshold values, notification/activity history, the notification type constraint, and the shared `pg_cron` extension so no recorded data is lost.

## Phase 5 operational automation

After migration 059 and the inventory batches, reservations, POS shifts, production batches, and prepared-food waste tables are installed, back up the project and apply [`060_operational_automation.sql`](../supabase/060_operational_automation.sql) as the database owner. It adds one `pg_cron` job that invokes PostgreSQL checks every 15 minutes. It uses existing source tables and `notifications`; it does not change stock math, reservation transitions, POS or revenue calculations, production writes, or waste quantities.

The monitor creates these persistent, role-routed events:

- `reservation-reminder`: once for each reservation/date stage (tomorrow, today, and within two hours), for Pending or Confirmed reservations; Manager and Receptionist.
- `inventory-expiring` / `inventory-expired`: batches with remaining stock at three days, one day, or after the expiration date; Manager and Inventory Clerk.
- `low-stock-reminder`: once per ingredient per Manila business date while stock is at or below its configured minimum, including zero; Manager and Inventory Clerk.
- `shift-overdue` / `shift-requires-attention`: an open shift beyond the existing Administrator-configured maximum shift duration (12 hours initially) and an open shift that crosses a Manila business date; Manager and Receptionist. Alerts resolve when the shift closes.
- `production-delay-alert`: an early warning at half the existing production-delay threshold; Manager and Chef / Kitchen Staff. The Phase 4 `production-delayed` event remains unchanged.
- `production-target-warning`: prior service-date Ready covers below the stored prep target; Manager and Chef / Kitchen Staff. This only evaluates a recipe/day with at least one production batch because ROMS has no target-time schedule for a day with no batch.
- `waste-warning`: daily entries at the existing daily threshold and rolling seven-day entries at seven times that threshold; `high-waste-pattern`: three or more entries with the same reason in the rolling seven business dates. Counts combine entries, not quantities. Both go to Manager and Chef / Kitchen Staff.

Stable event-specific deduplication keys provide cooldowns (daily for stock, per reservation stage/date, per batch/shift, and per waste day/week/category). Inventory, shift, and production warnings resolve when their underlying condition clears; rows remain in notification history. Scheduled event inserts use the same verified Supabase Realtime → Socket.IO path as existing business events. A connected client with a target role forwards the event; if no matching client is online, the stored notification is delivered to the dashboard on its next load.

Run [`060_operational_automation_acceptance.sql`](../supabase/060_operational_automation_acceptance.sql) as the database owner in staging. It creates temporary operational fixtures, verifies every automation and target role, then rolls the transaction back. A production recipe is required for its production fixture. After migration, inspect recent job outcomes with:

```sql
select jobid, status, return_message, start_time
from cron.job_run_details
where jobid in (
  select jobid from cron.job
  where jobname = 'costtrack-operational-automations'
)
order by start_time desc
limit 20;
```

For manual disablement while retaining notification history and event types, run [`060_operational_automation_rollback.sql`](../supabase/060_operational_automation_rollback.sql). It removes the Phase 5 cron job and monitor functions without deleting saved notifications or changing the Phase 4 event engine.

## Phase 12 buffet recipe costs and production snapshots

After migration 021, back up the project and apply [`022_buffet_recipe_cost_snapshots.sql`](../supabase/022_buffet_recipe_cost_snapshots.sql) as the database owner before deploying the matching browser files. It retains the legacy recipe price column but removes price/margin from recipe editing and reporting, adds recipe active state, and records the total production cost on each new production log. Existing recipe and production rows are not rewritten. Inactive recipes cannot be selected for new batches, while their existing production history remains available.

Run [`022_buffet_recipe_cost_snapshots_acceptance.sql`](../supabase/022_buffet_recipe_cost_snapshots_acceptance.sql) to verify the added columns, RPCs, and triggers. In staging, create a recipe with known ingredient costs and compare the displayed total batch cost and per-portion cost with a hand calculation; complete a scaled batch, change the recipe afterward, and confirm the stored snapshot and reports remain unchanged. Mark a recipe inactive and confirm it is absent from the production board and a direct attempt to start it is rejected. Migration 022 intentionally leaves existing snapshots null; historical report costs are estimates from current ingredient costs. Its rollback restores prior function behavior but keeps the active-state and snapshot columns to preserve saved data.

## Phase 13 product lifecycle

After 022, apply [`023_product_lifecycle.sql`](../supabase/023_product_lifecycle.sql), [`024_waste_inactive_product_guard_order.sql`](../supabase/024_waste_inactive_product_guard_order.sql), [`038_inactive_product_delete.sql`](../supabase/038_inactive_product_delete.sql), [`039_allow_active_recipe_product_deactivation.sql`](../supabase/039_allow_active_recipe_product_deactivation.sql), and [`040_delete_inactive_product_history.sql`](../supabase/040_delete_inactive_product_history.sql), as the database owner. Then run [`023_product_lifecycle_acceptance.sql`](../supabase/023_product_lifecycle_acceptance.sql). The acceptance script requires one existing profile for each application role, tests Administrator deletion/deactivation/reactivation, requires deactivation before permanent deletion, verifies deactivation is allowed when active recipes use a product, checks that deleting an inactive product removes its linked history and recipe ingredient rows while preserving the recipes, tests inactive receiving/waste/count/recipe rejection, role denials, audit records, and that rejected waste does not alter stock; it ends with `ROLLBACK`. Migration 024 ensures inactive-product validation runs before waste stock deduction. Migration 038 restricts hard deletion to Administrators and inactive products. Migration 039 allows Administrators to deactivate products used by active recipes; those recipes remain active and should be reviewed after deactivation. Migration 040 lets Administrators permanently delete inactive products and their product-specific recipe links, inventory, receiving, waste, count, and production-consumption records; deletion is irreversible, while a deletion audit entry is retained. To roll back future behavior, run [`040_delete_inactive_product_history_rollback.sql`](../supabase/040_delete_inactive_product_history_rollback.sql) before rolling back earlier migrations. It cannot restore product data already deleted by migration 040.

After migration 040, apply [`041_verification_records.sql`](../supabase/041_verification_records.sql), deploy the updated `invite-user` Edge Function, and run [`041_verification_records_acceptance.sql`](../supabase/041_verification_records_acceptance.sql). The acceptance script requires an active profile for each staff role and a temporary Auth-only test user named `verification-audit-test+<unique>@example.test`; all SQL fixtures roll back. For safe rollback, first deploy the previous Edge Function, then run [`041_verification_records_rollback.sql`](../supabase/041_verification_records_rollback.sql). It preserves verification rows and the private evidence bucket.

## ROMS face sign-in

After migration 041, back up the project and apply [`042_roms_face_login.sql`](../supabase/042_roms_face_login.sql) as the database owner. It stores face descriptors in a service-role-only table and adds a hashed-IP rate limiter. Deploy both updated functions from the repository root:

```powershell
supabase functions deploy invite-user
supabase functions deploy face-login
```

After migrations 041 and 042, apply [`043_verification_face_scan.sql`](../supabase/043_verification_face_scan.sql) as the database owner and redeploy `invite-user`. It records the Add User liveness result separately from face comparison and supports the Add User similarity decisions: 85–100 passes, 70–84 requires Administrator review, and below 70 fails.

After migration 043, apply [`044_create_verified_user_account.sql`](../supabase/044_create_verified_user_account.sql) as the database owner and redeploy `invite-user`. The Add User flow creates a confirmed Auth account with the employee's chosen password, an Active profile with the selected role, and its verification record in one database transaction. An ID-photo/live-face score below 70 or an unrecognized/mismatched ID type cannot create an account. Scores from 70–84 and OCR details needing review require Administrator approval before account creation; clicking Add User records that approval with a standard reason. The displayed similarity score is a heuristic, not a probability.

After migration 044, apply [`045_user_account_removal.sql`](../supabase/045_user_account_removal.sql) as the database owner and redeploy `invite-user`. Active Administrators can permanently remove Active or Deactivated staff accounts; self-removal and removal of the last active Administrator are blocked. Auth deletion cascades the profile through a guarded database request, and this migration preserves invitation, verification, and other audit history. Migration 049 below changes verification-record retention during permanent account removal. If Auth confirms a deletion failure, the profile remains, an Active account is restored, and an Administrator can retry; uncertain outcomes and already-Deactivated accounts remain blocked and surface an error.

After migration 045, apply [`046_verified_admin_account_creation.sql`](../supabase/046_verified_admin_account_creation.sql) as the database owner and redeploy `invite-user`. The verified Add User workflow can then assign the Administrator role, but only an active Administrator may create accounts. Ordinary invitation flows continue to exclude Administrator.

After migration 046, apply [`047_fix_verified_account_json_validation.sql`](../supabase/047_fix_verified_account_json_validation.sql) as the database owner. It fixes the JSONB OCR-summary validation expression that otherwise makes account creation fail for every role.

After migration 047, apply [`048_face_login_enrollment_without_review.sql`](../supabase/048_face_login_enrollment_without_review.sql) as the database owner and redeploy `invite-user`. Successful Add User account creation now saves the captured face descriptor and creates the Face Login template whenever Face Scan completed and the descriptor is valid. `manual_review` and `override_used` do not block enrollment; password login remains enabled.

After migration 048, apply [`049_delete_user_verification_history.sql`](../supabase/049_delete_user_verification_history.sql) as the database owner. Permanent staff-account removal deletes only verification records linked to that profile, including its superseding corrections, while keeping verification records append-only outside the authorized removal workflow. Run [`049_delete_user_verification_history_acceptance.sql`](../supabase/049_delete_user_verification_history_acceptance.sql) to verify multiple linked records are removed and another profile's record is retained.

After backing up the database and testing in staging, apply [`050_cleanup_removed_user_verification_history.sql`](../supabase/050_cleanup_removed_user_verification_history.sql) after migration 049 as the database owner. It requires an active Administrator and removes verification history for previously removed profiles recorded in `user_removal_audit`, while retaining removal audit rows and records linked to existing profiles. Run [`050_cleanup_removed_user_verification_history_acceptance.sql`](../supabase/050_cleanup_removed_user_verification_history_acceptance.sql) to verify orphaned history and superseding corrections are removed without affecting another profile's record.

After migration 050, apply [`051_preserve_reservation_creator_on_user_removal.sql`](../supabase/051_preserve_reservation_creator_on_user_removal.sql) as the database owner. It removes only the `reservations.created_by` foreign key to `auth.users`; creator UUIDs remain unchanged as immutable historical attribution, and Auth deletion no longer triggers a blocked reservation update.

The `face-login` function is intentionally configured with JWT verification disabled so unauthenticated staff can reach it. Face Login first asks the user to look straight, then follows a server-issued challenge containing two head turns (left and right) in randomized order. The short-lived challenge is bound to the requester IP and can be consumed only once. The browser checks face position, size, lighting, and sharpness, submits the existing face descriptor and measured turn responses, and the function validates the challenge before matching templates belonging to Active ROMS profiles. Similarity scores of 85% or higher can sign in only when there is one unique match; scores from 70% to 84% ask the user to retake the scan, and scores below 70% fail. A successful unique match returns a one-time Supabase token; the normal ROMS profile lookup then loads the assigned role. Add User keeps its existing face enrollment poses and consent flow; face login does not require a blink. Users without a template can still sign in with a password.

The scanner's face-quality and liveness checks run in the browser and cannot guarantee rejection of every photo, replay, or spoof. Keep password sign-in available and use HTTPS in production. `face-login` reuses the existing `INVITE_REDIRECT_URL` secret; no new secret is required. Validate the descriptor and invitation payloads with:

```powershell
deno test supabase/functions/face-login/validation_test.ts supabase/functions/invite-user/validation_test.ts
```

## Overnight cashier shift close (migration 042)

After migration 041 (and the shared cashier shift migration 036), apply [`042_cashier_overnight_shift_close.sql`](../supabase/042_cashier_overnight_shift_close.sql) before deploying the matching browser files. An open shift can be reconciled and closed on a later Manila business day. Receptionists can close only the shift they opened; Managers and Administrators can close any open shift, but must enter a reason when closing another cashier's shift. The shift records the closing user and appends the note. Existing open-bill and pending-approval blockers remain in place.

If a deployed database still rejects a later-day close with “A cashier shift can only be closed on the same Manila business day it was opened,” apply [`043_remove_legacy_same_day_close_guard.sql`](../supabase/043_remove_legacy_same_day_close_guard.sql). This replaces the stale close RPC while retaining its open-bill checks and the migration 042 role/reason rules. Run [`042_cashier_overnight_shift_close_acceptance.sql`](../supabase/042_cashier_overnight_shift_close_acceptance.sql) as the database owner after migration 043. It requires no current open shift and active Receptionist, Manager, and Administrator profiles without open bills; fixtures roll back. To roll back 043, run [`043_remove_legacy_same_day_close_guard_rollback.sql`](../supabase/043_remove_legacy_same_day_close_guard_rollback.sql); to roll back the added role/reason rules afterward, run [`042_cashier_overnight_shift_close_rollback.sql`](../supabase/042_cashier_overnight_shift_close_rollback.sql).

## Stale-booking table-cleaning resolution (migration 044)

After migration 019, apply [`044_resolve_stale_booking_preserve_cleaning.sql`](../supabase/044_resolve_stale_booking_preserve_cleaning.sql). No-show/Cancelled resolutions now proceed when a linked table already needs cleaning and preserve that status instead of failing or making the table Available. Open-bill, active-booking, date, and deposit checks remain enforced. Run [`019_resolve_stale_bookings_acceptance.sql`](../supabase/019_resolve_stale_bookings_acceptance.sql) afterward; it verifies both normal table release and preservation of an existing cleaning state, then rolls back its fixtures. To restore the old behavior, run [`044_resolve_stale_booking_preserve_cleaning_rollback.sql`](../supabase/044_resolve_stale_booking_preserve_cleaning_rollback.sql).

## Phase 14 shared notifications

After migrations 023 and 024, apply [`025_shared_notification_read_state.sql`](../supabase/025_shared_notification_read_state.sql) as the database owner before deploying the matching browser files. The shared bell combines role-visible stock/expiry, reservation, unresolved-booking, and POS alerts; POS notifications remain visible only to Managers and Administrators. Per-role read state is stored in PostgreSQL, and Realtime refreshes source alerts and read state across sessions.

Run [`025_shared_notification_read_state_acceptance.sql`](../supabase/025_shared_notification_read_state_acceptance.sql) as the database owner. It requires existing Manager, Receptionist, Inventory Clerk, and Chef / Kitchen Staff profiles, checks role-isolated read state and denies Receptionist access to POS read state, then ends with `ROLLBACK`. To roll back, run [`025_shared_notification_read_state_rollback.sql`](../supabase/025_shared_notification_read_state_rollback.sql); it removes the RPC/policy entry points but deliberately retains read-state rows.

Only items actually being discarded belong in Waste Logs. Food stored safely or reused is not recorded as waste; if it is later discarded, log it then. This avoids counting retained food as a loss or deducting stock twice.

## Phase 12 past reservation protection

For an existing database using the current base schema, back up the project and run [`phase12_reservation_history_guard.sql`](../supabase/phase12_reservation_history_guard.sql) in the Supabase SQL Editor as the database owner before deploying the updated app. Fresh installations using the current `supabase-schema.sql` already include these protections.

Past reservations remain visible but are read-only for Receptionists. Administrators and Managers can correct the guest name, contact details, occasion, seating preference, or special-request notes only; date, time, party size, table, status, and seating/completion outcomes are locked. Every such correction requires a new reason of 10–500 characters, which is stored on the reservation and included in the existing Administrator-readable audit log. Past reservations cannot be deleted or have their status changed. The database enforces these rules even if a client bypasses the UI.

After applying the migration, test as Receptionist, Manager, and Administrator: view a past booking as Receptionist and confirm there is no save/status/delete action; make an allowed correction as Manager or Administrator with a reason; verify the audit row records the actor and old/new values; then confirm direct attempts to alter a past booking's status/date or delete it are rejected. Upcoming reservation behavior is unchanged.

## Phase 13 restaurant reservation hours

For an existing database, back up the project and run [`phase13_reservation_hours.sql`](../supabase/phase13_reservation_hours.sql) in the Supabase SQL Editor as the database owner before deploying the updated app. Fresh installations using the current `supabase-schema.sql` already include this rule.

Phase 16 below supersedes Phase 13's former start-time-only rule. After Phase 16 is applied, reservations must fit a two-hour window between 10:00 AM and 9:00 PM, so the latest selectable start is 7:00 PM.

The Phase 13 migration remains part of the migration history; do not rerun it to enable the two-hour rule.

## Phase 14 table management

For an existing database, back up the project and run [`phase14_table_management.sql`](../supabase/phase14_table_management.sql) in the Supabase SQL Editor as the database owner before deploying the updated app. Fresh installations using the current `supabase-schema.sql` already include these protections.

The Table Management page is available to Administrators, Managers, and Receptionists. It shows date-based table availability, booking details, capacity, and unassigned-booking assignment; only Administrators and Managers can add, edit, or delete table records. Receptionists can also assign an eligible table while confirming a pending reservation from the Reservations page; both changes are saved together. If no suitable table is available, the reservation can still be confirmed as unassigned. Table capacity, assignment conflicts, and reservation-history deletion protection are also enforced by database triggers and row-level security. No-show bookings do not block reassignment. Phase 16 adds the two-hour overlap rule for assigned active bookings.

After applying the migration, test as Receptionist and Manager: confirm the Receptionist can view tables and assign an eligible booking but cannot add, edit, or delete tables; confirm a Manager can manage table capacity; verify an undersized table, duplicate active table/time assignment, and capacity reduction below an active party are rejected. Confirm a table referenced by any reservation history cannot be deleted, including by direct database writes.

## Phase 15 restaurant seating layout

After Phase 14, back up the project and run [`phase15_restaurant_table_layout.sql`](../supabase/phase15_restaurant_table_layout.sql) as the database owner before deploying the updated table-management UI. Fresh installations using the current `supabase-schema.sql` already include the `table_type` and `area` columns.

The requested layout is 15 tables and 91 seats: 3 Family tables (two 12-seat and one 8-seat); and 12 Casual tables (one 8-seat at the back, three 6-seat tables with two front and one back, three 5-seat tables at the back, four 4-seat tables with three front and one back, and one 2-seat table at the front). Managers and Administrators can use **Set up restaurant layout** to reconcile existing records to those exact capacities and categories, adding only missing slots. Existing table IDs and reservation history are preserved; legacy IDs are assigned in natural ID order. Extra legacy tables are kept as Unclassified rather than deleted. A capacity reduction is blocked if it would make an upcoming Pending, Confirmed, or Seated reservation larger than the table; resolve or reassign that reservation before retrying setup. Historical and cancelled reservations do not block the layout. Reservation records keep their existing table IDs.

Use the Table type and Area filters to browse Family/Casual groups and Front/Back areas. Test setup on a database backup or staging project first, then confirm the table total and each group count before assigning new reservations.

## Phase 16 two-hour table stays

Back up the existing Supabase project, then run [`phase16_two_hour_table_stays.sql`](../supabase/phase16_two_hour_table_stays.sql) in the SQL Editor as the database owner. Apply it after the already-applied Phases 12–15 and before deploying the updated app. Do not paste the full baseline schema into an existing database or rerun Phases 12–15. Fresh installations using the updated `supabase-schema.sql` already include these rules.

Reservations and walk-ins get a two-hour window. The full window must fit between 10:00 AM and 9:00 PM, making 7:00 PM the latest start. The database rejects out-of-hours active bookings and prevents overlapping Pending, Confirmed, or Seated bookings on the same table and date, including concurrent assignments. Back-to-back bookings at the exact two-hour boundary are allowed. Walk-ins also count as Seated reservation records and use the same table availability rules.

Live table status is derived from reservations and walk-ins; cached `restaurant_tables.status` and `guest` values are no longer used to decide whether a table is Available, Reserved, or Occupied. Realtime database changes refresh the app, and the Reservations/Table Management views also recalculate every minute. A Seated party stays Occupied after two hours until staff confirms departure and marks it Completed. The app displays a “two-hour limit reached” reminder for staff; it does not automatically complete a reservation, release a table, or message a guest.

The migration does not rewrite existing bookings or resolve any overlaps that were already present. Before relying on table assignments, review active same-table bookings for overlapping two-hour windows and resolve any conflicts through normal reservation status or assignment actions. A Seated booking remains Occupied after its two-hour window and across dates until its linked bill is settled and closed, or an Administrator/Manager resolves a past Walk-in after confirming the party has left. Then test a reservation at 10:00 AM and 7:00 PM, confirm that 7:30 PM and later starts are rejected, verify that a 1:00 PM booking conflicts with 2:30 PM but allows 3:00 PM, and confirm that a still-Seated party remains Occupied after its two-hour limit until its departure is recorded.

## Phase 17 same-day reservation cutoff

After Phase 16 and migrations 013–016, back up the project and run [`017_prevent_past_reservation_times.sql`](../supabase/017_prevent_past_reservation_times.sql) as the database owner before deploying the matching app. Then run [`017_prevent_past_reservation_times_acceptance.sql`](../supabase/017_prevent_past_reservation_times_acceptance.sql); it verifies past-time inserts and rescheduling and ends with `ROLLBACK`. Run the acceptance script after 10:00 AM in the restaurant's Asia/Manila time zone. Fresh installations using the updated `supabase-schema.sql` already include this rule.

For today's date, both management and public reservation forms remove start times that have already passed and check again on submit. The database independently rejects a new reservation or changed schedule that starts earlier than the current Asia/Manila time. This does not block guest-detail-only edits to an unchanged booking, or Walk-ins whose time is recorded as guests arrive. To roll back, run [`017_prevent_past_reservation_times_rollback.sql`](../supabase/017_prevent_past_reservation_times_rollback.sql); it removes only the trigger and function and does not change existing reservations.

After migration 017, apply [`018_restore_stale_walkin_history_guard.sql`](../supabase/018_restore_stale_walkin_history_guard.sql) when migration 016 is installed. Migration 018 restores the guarded stale-Walk-in completion exception while retaining the historical-edit restrictions and settled-bill exception; it does not change data. Then rerun the 016 and 013 acceptance scripts. To roll back 018, run [`018_restore_stale_walkin_history_guard_rollback.sql`](../supabase/018_restore_stale_walkin_history_guard_rollback.sql) before rolling back 017 or 016.

## POS Phase B/C atomic Walk-in billing and safeguards

After applying the current base schema and POS migrations 007–012, including the Phase 16 two-hour table rules, back up the project and run [`013_walkin_atomic_billing_safeguards.sql`](../supabase/013_walkin_atomic_billing_safeguards.sql), [`014_fix_walkin_insert_package_guard.sql`](../supabase/014_fix_walkin_insert_package_guard.sql), [`015_past_reservation_bill_close.sql`](../supabase/015_past_reservation_bill_close.sql), and [`016_stale_walkin_completion.sql`](../supabase/016_stale_walkin_completion.sql) in order as the database owner before deploying the matching browser files. Migration 014 corrects the reservation trigger so a Walk-in with no package does not require an override. Migration 015 allows completion of a past reservation only as part of closing its settled linked bill. Migration 016 adds a separate, audited Manager/Administrator action for a past Seated Walk-in after the party has left; it refuses linked bills that are not Closed and fully settled, and Held deposits, and makes no payment or inventory changes. Migration 013 aborts without changing existing rows if it finds an existing Walk-in package booking without a matching override audit; reconcile that booking with the client before rerunning. Run the [`013_walkin_atomic_billing_safeguards_acceptance.sql`](../supabase/013_walkin_atomic_billing_safeguards_acceptance.sql), [`015_past_reservation_bill_close_acceptance.sql`](../supabase/015_past_reservation_bill_close_acceptance.sql), and [`016_stale_walkin_completion_acceptance.sql`](../supabase/016_stale_walkin_completion_acceptance.sql) scripts afterward; each ends with `ROLLBACK`.

The 015 acceptance must also run as the database owner. It creates its Seated fixtures for today, then clears the simulated auth subject while moving them to yesterday. The nullable audit actor keeps the audit trigger valid, and the production date guard remains enabled.

To resolve an old Walk-in after applying 016 and deploying the matching browser code, open its booking from **Table management**, confirm the party has left, enter a 10–500 character reason under **Clear stale table occupancy**, and choose **Mark guests departed**. The server blocks this if a linked bill is not Closed and fully settled, or if a deposit is still Held. This changes reservation status only; it does not record payment or change table configuration.

The **Seat and open bill** action requires the cashier’s own open shift and creates the Seated reservation and Open bill atomically. The same request key returns the existing result after a retry; payment is still taken after the meal. **Seat only** remains available. Receptionist package overrides are blocked at the database layer; Managers/Administrators must provide a 10–500 character reason, which is audited. The bill form also shows category-count differences for confirmation, warns before closing without a table, reads the Leftover charge from the active catalog, and offers cash tender shortcuts while leaving totals/change calculation to the server.

The rollback [`016_stale_walkin_completion_rollback.sql`](../supabase/016_stale_walkin_completion_rollback.sql) removes the stale-Walk-in action and restores the completion guards from migrations 009/015. Run it before [`015_past_reservation_bill_close_rollback.sql`](../supabase/015_past_reservation_bill_close_rollback.sql), which restores the earlier history guard and can make past bill closure fail again. The rollback [`013_walkin_atomic_billing_safeguards_rollback.sql`](../supabase/013_walkin_atomic_billing_safeguards_rollback.sql) removes the RPC entry point only. It intentionally retains package enforcement and audit/idempotency data, so it is not a full reversal; this avoids deleting records or reopening the package restriction. Migration 014's rollback restores the original broken package guard and should not be used in normal operation. Confirm the application no longer calls the RPC before running a rollback.

## Pricing & Billing Setup governance

After applying the current schema and migrations through `052_fix_verified_account_ocr_validation.sql`, back up the Supabase project and run [`053_pricing_billing_governance.sql`](../supabase/053_pricing_billing_governance.sql) as the database owner before deploying the matching browser files. Then run [`053_pricing_billing_governance_acceptance.sql`](../supabase/053_pricing_billing_governance_acceptance.sql) to check the policies, audit/delete triggers, pricing guards, and existing POS snapshot columns.

Migration 053 reuses the existing audit log and does not add table columns or change billing/reservation calculations. It limits setup writes to Administrators; Managers can only toggle promotion availability. Pricing records cannot be hard-deleted. Package edits are blocked while an active reservation references them, and package, charge, discount, extra-guest, and service-charge changes are blocked while any POS bill is open. See [`pricing-billing-governance.md`](./pricing-billing-governance.md) for role details, dependency paths, acceptance results, and requirements that remain outside the protected billing/reservation workflows.

For existing databases, apply [`054_fix_recipe_save_recordset_columns.sql`](../supabase/054_fix_recipe_save_recordset_columns.sql) as the database owner, then run [`054_fix_recipe_save_recordset_columns_acceptance.sql`](../supabase/054_fix_recipe_save_recordset_columns_acceptance.sql). This fixes the legacy recipe save function, whose final `jsonb_to_recordset` call was missing the required output column types. Fresh installations using the current `supabase-schema.sql` already include the corrected definition.

For the defense demo, apply [`055_enable_package_a_reservation_demo.sql`](../supabase/055_enable_package_a_reservation_demo.sql) after migration 054, then run [`055_enable_package_a_reservation_demo_acceptance.sql`](../supabase/055_enable_package_a_reservation_demo_acceptance.sql). It changes only the existing zero-priced `Package A` item from a Food item to an active reservation package; it does not alter its catalog price or buffet rates.

Apply [`056_reservation_package_catalog_pricing.sql`](../supabase/056_reservation_package_catalog_pricing.sql) after migration 055, then run [`056_reservation_package_catalog_pricing_acceptance.sql`](../supabase/056_reservation_package_catalog_pricing_acceptance.sql). Reservation forms no longer ask for a guest-rate tier or duplicate booked-pax count: the selected package item's catalog price is charged per guest, and the adult, Senior/PWD, and kids counts determine quantity. Thus the zero-priced Package A remains ₱0 for the defense demo. Buffet rates remain in use for bills without a reservation package. The updated [`008_pos_phase3_acceptance.sql`](../supabase/008_pos_phase3_acceptance.sql) now checks that catalog package pricing is used instead of a tier rate.

To let guests select an active reservation package on the public landing page, apply [`057_public_reservation_packages.sql`](../supabase/057_public_reservation_packages.sql) after migration 056 and run [`057_public_reservation_packages_acceptance.sql`](../supabase/057_public_reservation_packages_acceptance.sql). The public catalog RPC exposes only active package IDs, names, and catalog prices; the reservation RPC validates the selected package and its displayed price, then derives quantity from the saved guest categories. Apply the migration before deploying the updated landing page. Reservations remain Pending for staff approval, and buffet rates still apply when no package is selected.

## Provision real users

Do not add public signup or service-role credentials to the browser. Provision the first Administrator manually because no Administrator exists yet to authorize an invitation:

1. Create the first account in **Supabase Dashboard → Authentication → Users** and confirm its email.
2. Copy the Auth user's UUID.
3. In the SQL Editor, create the initial Administrator profile:

```sql
insert into public.profiles (id, email, full_name, role)
values ('<AUTH_USER_UUID>'::uuid, '<EMAIL>', '<FULL_NAME>', 'Administrator');
```

The profile role is authoritative; users cannot change their own role from the app. Once the invitation Edge Function below is deployed, use it for subsequent staff accounts.

## Auth redirect configuration

Serve the files over HTTP(S), not `file://`. In **Authentication → URL Configuration**, set the production Site URL and add the app URL (ending in `/index.html`) to the allowed Redirect URLs so password-reset and invitation links return to the app.

## Phase 3 administrator invitation Edge Function

This phase adds the `invite-user` Edge Function; it does not add the Administrator's invitation form. The original invitation flow supports two authenticated actions:

- `invite`: only an active Administrator can create an invitation. The function validates the request, writes a `Pending` row to `public.user_invites`, creates the Supabase Auth invite (which sends the email using the project's Auth SMTP configuration), and inserts the matching profile.
- `accept`: after the invitee sets a password through the existing password-update screen, the app calls the function with the invitee's session. The function verifies the confirmed email and matching profile, then changes the invitation to `Accepted`; the database trigger stamps `accepted_at`.

An invitation remains `Pending` after the email is sent because it has not yet been accepted. Failed send/profile setup attempts cancel the pending row when cleanup succeeds. The database invitation expires after seven days. Supabase Auth's email-link expiry is configured separately; ensure it is not shorter than the database expiry, or a still-Pending invitation may have an unusable email link. The function uses a compensating delete if Auth created the invited user but profile insertion fails; if cleanup itself fails, use the returned `request_id` to locate the safe server log entry and reconcile the account.

Deploy from the repository root after Phase 2 migration 029 is applied:

```powershell
supabase functions deploy invite-user
supabase secrets set INVITE_REDIRECT_URL="https://your-site.example/index.html"
```

`SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are Supabase Edge Function runtime secrets. The only function-specific secret is `INVITE_REDIRECT_URL`; set it to the real app URL (or a localhost URL for local testing) and add that exact URL to **Authentication → URL Configuration → Redirect URLs**. Do not put the service-role key in the repository, Vercel variables exposed to browser code, or any HTML/JavaScript. Configure an Auth SMTP provider in the Supabase Dashboard for reliable email delivery; the function calls Supabase Auth's `inviteUserByEmail` API.

The invitation request shape is:

```json
{
  "action": "invite",
  "email": "staff@example.com",
  "full_name": "Staff Member",
  "role": "Receptionist"
}
```

Before Stage 6, Administrator actions called `POST {SUPABASE_URL}/functions/v1/invite-user` with the Administrator's access token and project publishable key. After migration 069, invitation, face-check, account, and role-management actions must use the Express API; the Edge Function rejects direct browser attempts for these actions. An accepted invitee's password-update screen continues to invoke the Edge Function directly with `{"action":"accept"}` and the invitee's own token.

Database integration:

1. Phase 2's `user_invites` unique partial index prevents concurrent duplicate pending invitations. Its trigger independently validates the email, role, and Administrator inviter.
2. The function verifies the JWT with Supabase Auth and reads the caller's role from `profiles` before creating a service-role client.
3. The service-role client is used only server-side for Auth Admin operations and writes to `user_invites`/`profiles`; RLS is bypassed for these operations, so caller authorization is mandatory.
4. Profile role and invitation status are authoritative in PostgreSQL, not user metadata.

Acceptance tests:

```powershell
deno test supabase/functions/invite-user/validation_test.ts
```

In a development project, invoke the deployed function with an Administrator token and a unique test email. Confirm the new Auth user, profile, Pending invite, seven-day expiry, and delivered email; complete the email link and password update; then verify the row becomes Accepted with `accepted_at`. Repeat with a Manager token, no token, invalid role/email, an existing profile, and the same email twice. Expected results are respectively `403`, `401`, `400`, `409`, and `409`, with no extra Auth users or pending rows. Do not use a real employee address for failure-path tests.

The app invokes `accept` after password setup, and the function requires a confirmed email plus a matching profile and pending invitation. Supabase Auth does not expose a server-verifiable flag proving that a password was set, so a caller with the confirmed invitee session could invoke this action directly; treat `Accepted` as the invitee's acceptance callback, not independent proof of password creation. The status lifecycle has no separate `Sent` value; do not mark a just-sent invitation Accepted. No automatic expiry job or Administrator invite UI is included in this phase.

## Staff account lifecycle

Migration 031 separates invited accounts from active staff and adds audited deactivation/reactivation:

1. Apply `supabase/031_user_account_lifecycle.sql` after migrations 029 and 030.
2. Run `supabase/031_user_account_lifecycle_acceptance.sql`; it runs in a transaction and ends with `ROLLBACK`.
3. Deploy the updated `invite-user` function with `supabase functions deploy invite-user`.

New invitees receive a `Pending` profile that is excluded from the active staff list. The acceptance action atomically changes the invitation to `Accepted` and the profile to `Active`. User Management exposes cancellation for pending/expired invitations; cancellation blocks database access, removes an unconfirmed Auth user and its pending profile, and retains the cancelled invitation record. If the invited email has already been confirmed, cancellation blocks the Auth user but retains the profile for review.

Administrators can deactivate or reactivate existing staff from User Management. Deactivation changes the profile status, blocks role-based RLS access immediately, and bans Auth sign-in while preserving the profile and operational history. An open CostTrack session subscribes to its own profile status and signs out when deactivation arrives. Reactivation restores Auth access and the profile's `Active` state. The last active Administrator and self-deactivation are protected. Account status changes are recorded in `profile_account_status_audit`; only active Administrators can read that audit.

The updated `invite-user` Edge Function supports `invite`, `accept`, `cancel`, `deactivate`, `reactivate`, and `remove_user` actions. Invitation creation, acceptance, cancellation, account status transitions, and staff-account removal must go through the deployed Edge Function. The migration removes direct authenticated insert/update access to `user_invites`; do not expose the service-role key to the browser. Auth cleanup may remove `Pending` or `Cancelled` profiles; Active and Deactivated staff profiles can be removed only through the guarded migration 045 workflow.

## User Management safety hardening (migration 032)

Apply the server/database safeguards after 031:

1. As the database owner, run `supabase/032_user_management_safety.sql`.
2. Run `supabase/032_user_management_safety_acceptance.sql`. It ends with `ROLLBACK`; it requires one active Administrator and active Manager, Receptionist, Inventory Clerk, and Chef / Kitchen Staff profiles.
3. Deploy the updated Edge Function: `supabase functions deploy invite-user`.
4. Confirm the production app URL is in **Authentication → URL Configuration → Redirect URLs**.

Migration 032 removes authenticated profile INSERT permission (including for Administrators), so invitations and profile creation are possible only through the Administrator-verified server workflow. Authenticated profile and invitation table writes remain unavailable. Before migration 069, role changes used the Administrator-only `costtrack_update_profile_role` RPC; after 069, they use `PATCH /api/admin/users/:id/role` and the service-role-only `costtrack_api_update_profile_role` wrapper. Role changes and deactivation require a non-blank reason in PostgreSQL. The last active Administrator cannot be demoted, deactivated, or removed, and an Administrator cannot demote, deactivate, or remove their own account.

The migration adds append-only invitation audit history for Sent, Resent, and Cancelled events. Resend is available through the Edge Function for Pending or Expired invitations; it refreshes the database expiry to seven days and asks Supabase Auth to reissue the invitation email. A repeated new-invite request returns a structured `pending_invitation_exists` error so the UI can offer Resend. Supabase Auth's `429` email rate-limit response is returned as `rate_limited`; `422` for a registered address is returned as `already_registered`. Error JSON includes `error`, `message`, `code`, and `request_id`.

The User Management UI provides an Administrator-only two-card landing view and a Staff / Invitations workspace. Staff can be searched and filtered by role and status. Role changes and deactivation/reactivation require a reason and a confirmation dialog; permanent removal uses a Remove account confirmation. The current account and last active Administrator are marked Protected in the UI as well as enforced by PostgreSQL. The invitation history shows inviter and lifecycle dates, with Resend available for Pending or Expired invitations and Cancel available for Pending invitations. The invite form warns about existing accounts and invitations and offers Resend for the latter.

All User Management actions show a success or server-error toast and end their loading state. Requests time out after 15 seconds. After a successful write, the app refreshes the affected lists without a full reload; if that refresh fails, it reports that the save succeeded and offers a retry. These UI protections complement, but do not replace, the migration 032 RLS, RPC, trigger, and Edge Function checks.

No new secret is required for 032. Supabase Edge Functions provide `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` as server-managed runtime secrets. Keep `INVITE_REDIRECT_URL` configured as described above; never copy the service-role key into `supabase-config.js`, browser variables, or HTML. Configure a production SMTP provider in **Authentication → SMTP Settings** (host, port, username, password, sender name/address) and ensure its sending limits accommodate the invitation workflow. Supabase Auth remains responsible for sending mail and applying its email rate limits.

The 032 rollback is deliberately data-preserving: run `supabase/032_user_management_safety_rollback.sql` only after redeploying the previous Edge Function. It removes the new resend/sent-event RPCs but retains stricter profile-write and reason checks, append-only protections, and invitation audit data; it does not delete rows or reopen direct profile insertion.

## Receptionist table cleaning (migration 033)

For an existing database, run [`supabase/033_receptionist_table_cleaning.sql`](../supabase/033_receptionist_table_cleaning.sql) as the database owner before deploying the updated app. Run [`supabase/033_receptionist_table_cleaning_acceptance.sql`](../supabase/033_receptionist_table_cleaning_acceptance.sql) afterward; it requires active Receptionist and Chef / Kitchen Staff profiles and ends with `ROLLBACK`. Fresh installations using the updated `supabase-schema.sql` already include the RPC.

Receptionists can mark a table in **Needs cleaning** as **Available** from Table Management. The RPC only permits that single status transition and does not grant direct table-edit access; existing Manager and Administrator table-management permissions remain unchanged. The migration can be reversed with [`supabase/033_receptionist_table_cleaning_rollback.sql`](../supabase/033_receptionist_table_cleaning_rollback.sql).

## Shared cashier shift (migration 036)

For an existing database, apply the updated [`036_cashier_one_shift_per_business_day.sql`](../supabase/036_cashier_one_shift_per_business_day.sql). It changes shifts to one shared restaurant shift per Manila business day for Administrators, Managers, and Receptionists. All three roles can see the shared shift and use it for cashier actions. Historical shift rows are preserved; the previous per-user date index is removed because it can fail when older duplicate records exist. If a shift has already been opened or closed today, no role can open another until the next Manila business day. A shift left open overnight can be closed on a later day; it must be closed before another shift can open.

If an earlier attempt failed while creating the old unique index, rerun this updated migration; the failed transaction should not have changed data. Confirm the migration completes before applying 037.

## Activity Log (migration 037)

After migration 036 succeeds, apply [`037_activity_log_own_access.sql`](../supabase/037_activity_log_own_access.sql). The Activity Log module is available to every role and shows only record changes made by the signed-in user. It uses the existing append-only `audit_logs` records and intentionally excludes old/new record snapshots from the module. RLS enforces own-actor access for non-Administrators; the existing Administrator audit access remains unchanged. Roll back the module's additional access policy with [`037_activity_log_own_access_rollback.sql`](../supabase/037_activity_log_own_access_rollback.sql).

## Reservation calendar

The **Tables / Calendar** page uses FullCalendar 7.1.4 from jsDelivr and reads the reservations already loaded from Supabase. It provides month, week, day, and agenda views, with status/type filters and guest search. Timed views display 10:00 AM–9:00 PM. Select a date to open the existing reservation form with that date prefilled, or click a time slot to prefill both the date and time; select a booking to edit it. The calendar does not save bookings directly; existing reservation validation, permissions, and Supabase persistence still apply.

The calendar assets are served by the CDN, so the calendar page requires an internet connection; the Reservations page remains available as a fallback if those assets cannot load. Reservations currently store a start time but no duration, so week/day views show only a short visual marker and do not imply or save a booking length.

## Operational checks

- Confirm anonymous clients cannot select, insert, update, or delete business tables or profiles.
- Confirm authenticated roles can only access the modules assigned by the RLS policies; Revenue is limited to Administrators and Managers.
- Confirm recipe writes use the atomic `save_recipe` RPC and reservation status lookups require both a reference and matching email/phone.
- Keep the publishable key in the browser; never expose a Supabase `service_role` key.
- Use the app's connection indicator to retry queued changes. Resolve stale-record conflicts by reloading before reapplying a change.

## POS Phase 2 billing workflow

Apply the POS migrations in this order as the database owner, after the base schema and its prerequisites:

1. [`004_pos_foundation_schema.sql`](../supabase/004_pos_foundation_schema.sql) — Phase 1 catalog, package tiers, discounts, settings, and billing tables.
2. [`005_pos_foundation_security.sql`](../supabase/005_pos_foundation_security.sql) — Phase 1 RLS and role matrix.
3. [`006_pos_billing_workflow.sql`](../supabase/006_pos_billing_workflow.sql) — server-calculated bills, payment and approval RPCs, and RPC-only bill writes.

Phase 2 seeds Adult 449, Senior/PWD 360, Kids 225, Comped 0, and a 200 non-food Leftover charge example. The service-charge mode remains `none`. Deposits are bill-payment records; they are not discounts. Bills with applied payments cannot be voided in this phase because refunds are not implemented.

After applying the migrations, [`006_pos_billing_workflow_acceptance.sql`](../supabase/006_pos_billing_workflow_acceptance.sql) checks the worked example, role denials, approval audit fields, cash change, and repeated close. It requires profiles for Receptionist, Manager, Inventory Clerk, and Chef / Kitchen Staff. The script rolls its rows back, but PostgreSQL sequence values do not roll back, so it may leave harmless bill-number gaps.

If Phase 2 must be rolled back, back up the database and run [`006_pos_billing_workflow_rollback.sql`](../supabase/006_pos_billing_workflow_rollback.sql). It removes only Phase 2 POS changes and restores the Phase 1 bill/settings policies; the bill-number sequence is intentionally retained to prevent reuse. Do not run the Phase 1 rollback unless you also intend to remove the POS foundation.
