# ROMS Hybrid Backend Architecture

## Backend Architecture Overview

ROMS uses a lightweight hybrid architecture:

- **Supabase** remains the primary database, authentication platform, storage platform, RLS layer, and reporting data source.
- **Express** provides public validation, rate limiting, third-party verification, and controlled API endpoints.
- **Socket.IO** provides short-lived realtime event notifications to connected staff dashboards.
- **PostgreSQL** remains the source of truth for restaurant business data.

The staff system continues to use the Supabase JavaScript client. Only selected public-facing operations use the Express API.

## Express Responsibilities

Express currently provides:

- `POST /api/reservations`: validates and submits public reservations through the existing `public_create_reservation` Supabase RPC.
- `POST /api/verify-turnstile`: verifies Cloudflare Turnstile tokens when `TURNSTILE_SECRET_KEY` is configured.
- `GET /api/health`: reports API availability.

Express also applies JSON size limits, CORS restrictions, trusted proxy handling, and reservation rate limiting.

Express is not responsible for inventory, POS, reporting, or authentication business data.

## Socket.IO Responsibilities

Socket.IO is a realtime communication layer for UI events:

- `reservation-created`
- `inventory-updated`
- `pos-updated`
- `notification-created`
- Role-targeted business events for stock, reservations, production, POS, and waste

Staff clients authenticate the Socket.IO connection with their Supabase access token. The server validates the token and account status with Supabase, then assigns rooms from the authenticated profile role. Clients cannot request room membership.

Rooms use the `staff:<slug>` convention. An active Receptionist joins both `staff:receptionist` and `staff:cashier`, because ROMS has no separate Cashier account role and Receptionists perform cashier operations.

| Event | Target rooms |
| --- | --- |
| `inventory-updated` | Administrator, Manager, Inventory Clerk, Kitchen Staff |
| `reservation-created`, `reservation-approved`, `reservation-rejected`, `reservation-cancelled`, `reservation-completed` | Administrator, Manager, Receptionist |
| `low-stock-alert` | Administrator, Manager, Inventory Clerk |
| `out-of-stock-alert` | Administrator, Manager, Inventory Clerk, Kitchen Staff |
| `production-started`, `production-completed`, `production-delayed`, `production-target-reached`, `high-waste-alert` | Administrator, Manager, Kitchen Staff |
| `pos-updated`, `shift-opened`, `shift-closed`, `bill-completed`, `large-sale-recorded`, `deposit-recorded` | Administrator, Manager, Cashier room (Receptionist role) |
| `reservation-reminder` | Manager, Receptionist |
| `inventory-expiring`, `inventory-expired`, `low-stock-reminder` | Manager, Inventory Clerk |
| `shift-overdue`, `shift-requires-attention` | Manager, Receptionist |
| `production-delay-alert`, `production-target-warning`, `waste-warning`, `high-waste-pattern` | Manager, Kitchen Staff |
| `notification-created` | A verified persisted row in `notifications` or `pos_notifications`; only its target-role rooms |

`supabase/059_business_event_engine.sql` adds the Phase 4 event engine without replacing the existing business workflows. PostgreSQL `AFTER` triggers create event notifications in the same transaction as the successful business write; a rollback also removes the event. Production delay checks run every five minutes through `pg_cron`. Durable business-event records stay in the existing `notifications` table and are shown in both the Notification Center and Activity Log for the targeted roles; no business-row snapshots are copied into `audit_logs`.

`supabase/060_operational_automation.sql` adds Phase 5 scheduled monitoring in PostgreSQL using the existing `pg_cron` extension and `notifications` table. A single job runs every 15 minutes, evaluates operational state without requiring a staff session, and inserts durable, role-targeted notifications with stable deduplication keys. It does not update reservation, inventory, POS, production, or waste business records or change their existing calculations. Per-condition cooldown keys suppress repeats; resolved inventory, shift, and production conditions are cleared while their notification history remains.

The scheduled checks use existing source-of-truth data and these explicit windows:

- Reservations receive separate reminders for tomorrow, today, and the two hours before start, while still Pending or Confirmed.
- Inventory batches with remaining stock are alerted at three days, one day, and after the expiration date. Stock at or below an ingredient minimum gets one reminder per Manila business date.
- Open cashier shifts alert after the existing Administrator-configured maximum shift duration (12 hours initially) and again when still open on a later Manila business date.
- Cooking batches receive an early warning at half the existing production-delay threshold. Missed-target checks compare Ready covers with the stored prep target for the prior service date; no target is inferred for recipes without a production batch.
- Waste warnings use entry counts (never add ingredient units to prepared portions): the existing daily count threshold, seven times that threshold across the rolling seven business dates, and repeated identical reason labels (three or more entries in that window).

This is distinct from realtime events: business triggers and Supabase Realtime respond to committed user/database changes; the scheduled monitor polls persisted state on a timer and can create a notification when nobody is using the UI. PostgreSQL remains the source of truth. PostgreSQL stores the notification, Supabase Realtime makes the insert visible to an online target-role client, and that client forwards only the verified event name and IDs to the existing Socket.IO role rooms. If no target-role client is connected, the notification remains in history and is visible on the next dashboard load.

The event rules use existing ROMS values and transitions:

- Low stock is raised when a positive stock balance crosses to or below its configured minimum. Out of stock is raised when a positive balance reaches zero; an event is resolved when stock is replenished.
- A pending reservation changed to `Confirmed` is approved. A pending reservation changed to the existing `Cancelled` status is reported as rejected; no new reservation status or workflow is introduced. Other cancellations and transitions to `Completed` have their own events.
- Production starts when a `Cooking` batch is inserted and completes when it changes to `Ready`. A recipe/day target is reached when ready-batch covers cross the existing `prep_target`. Cooking batches past the configured delay are reported by the scheduled check.
- A bill-completed event is recorded when a bill first changes to `Closed`; a large-sale event is also recorded when its settled `paid_total` reaches the configured PHP threshold. A shift-close event includes both existing closing statuses (`Closed` and `Needs review`).
- High waste is measured as the count of ingredient-waste and prepared-food-waste entries dated today in Manila time. It does not combine quantities or alter waste-cost calculations.

Thresholds are Administrator-editable in Pricing & Billing Setup. Initial values are PHP 10,000 for a large sale, 5 waste entries per Manila business day, and 60 minutes for production delay. The waste threshold is deliberately an entry count because ingredient units and prepared portions are unlike quantities.

Database-generated business notifications are observed through Supabase Realtime. A target-role client forwards the event type, related entity ID, and notification ID to Socket.IO; the server verifies that the notification row exists, its type matches, and its database target roles match the fixed routing policy before broadcasting. Generic `notification-created` signals are likewise accepted only when their persisted row exists in `notifications` or `pos_notifications`, and are routed only to the row's target roles. Event payloads contain only these identifiers, never business-record details. Clients then reload authoritative records through Supabase; the client never uses Socket.IO payloads as business data.

| Event | Sources | Client refresh |
| --- | --- | --- |
| `reservation-created` | Successful public reservation RPC through Express | Reservations and table availability |
| `reservation-approved`, `reservation-rejected`, `reservation-cancelled`, `reservation-completed` | Reservation status transitions committed in PostgreSQL | Reservations and table availability |
| `inventory-updated` | Inventory receiving, inventory/physical-count saves, ingredient waste, and production batch start | Inventory balances, transactions, batches, and permitted alerts |
| `low-stock-alert`, `out-of-stock-alert` | Ingredient balance crosses its minimum or reaches zero | Permitted inventory balances and notification history |
| Phase 5 reservation, expiry, low-stock, shift, production, and waste events | 15-minute PostgreSQL automation job | Role-authorized collections and notification history |
| `pos-updated` | POS bill, walk-in, shift, cash movement, deposit, and approval operations | Relevant POS, reservation, and shift data |
| `shift-opened`, `shift-closed`, `bill-completed`, `large-sale-recorded` | Successful POS status transitions in PostgreSQL | Relevant bill and shift data |
| `production-started`, `production-completed`, `production-delayed`, `production-target-reached` | Production batch transitions and scheduled delay check | Production board and permitted notification history |
| `high-waste-alert` | Today's Manila-date waste-entry count exceeds its configured threshold | Permitted waste records and notification history |
| `deposit-recorded` | Existing POS signal | The caller's role-authorized notification collections |
| `notification-created` | A persisted notification INSERT | Only the roles stored on that notification |

### Live dashboard updates

The dashboard uses stable component targets for its metrics, inventory health and alerts, reservation summaries, and inventory valuation. When a subscribed Supabase Realtime table changes, the client reloads the authoritative row or collection from Supabase and replaces only the affected dashboard component; it does not refresh the page or rebuild the full dashboard. Production-batch changes similarly refresh the production board section and kitchen metrics.

Socket.IO events show short, non-blocking operational toasts. Supabase Realtime remains the normal path for table-driven refreshes. Bill-save events schedule a targeted Supabase bill refresh, and shift-open/close events schedule a targeted shift refresh when Socket.IO is connected; matching Realtime table updates cancel the pending fallback. For other Socket.IO signals, if Supabase Realtime is disconnected, the handler fetches role-permitted collections from Supabase and patches the dashboard. Notification popover counts and sidebar badges are refreshed from the Supabase-backed client state. POS revenue cards continue to use the existing Supabase revenue-report RPC.

Socket.IO payloads remain change signals only; dashboard values and records are always derived from Supabase. Realtime toasts are suppressed while a modal form is open so they do not interrupt an active workflow.

## Supabase Responsibilities

Supabase remains responsible for:

- Staff authentication
- PostgreSQL database storage
- Row Level Security
- Existing RPC business validation
- Reporting data
- Public reservation package and status functions
- Existing business records and audit logs
- PostgreSQL scheduled automation through `pg_cron`

## Reservation Event Flow

```text
Customer
  -> Public reservation form
  -> Express validation
  -> Reservation rate limiting
  -> Optional Turnstile verification
  -> Supabase public_create_reservation RPC
  -> PostgreSQL reservation record
  -> Express Socket.IO broadcast
  -> Staff dashboard refreshes reservations from Supabase
```

## Staff Inventory, POS, and Notification Event Flows

```text
Staff action
  -> Supabase RPC or authenticated database operation
  -> PostgreSQL commits the business-data change
  -> ROMS client publishes a small Socket.IO change signal
  -> Server checks publisher role and sanitizes payload
  -> Authorized staff role rooms receive the event
  -> Receiving clients reload permitted data from Supabase
```

```text
Successful PostgreSQL business transaction
  -> AFTER trigger inserts a concise notification and actor activity entry atomically
  -> Existing Supabase Realtime subscription
  -> Authenticated target-role client forwards notification ID and event type
  -> Socket.IO verifies the notification and broadcasts to its fixed role rooms
  -> Receiving clients reload their permitted notification data from Supabase
```

## Security Measures

- Do not expose Supabase service-role keys to frontend or repository files.
- Set `SUPABASE_PUBLISHABLE_KEY`, never a service-role key, in the Express environment.
- Configure `FRONTEND_ORIGINS` with exact allowed website origins.
- Set `TRUST_PROXY_HOPS` when hosting behind a proxy.
- Configure `TURNSTILE_SECRET_KEY` for server-side captcha verification.
- Configure `RESERVATION_RATE_LIMIT` and `RESERVATION_RATE_WINDOW_MS`.
- Keep RLS enabled and use narrow PostgreSQL RPC permissions.
- Treat Socket.IO events as untrusted refresh signals.
- Authenticate Socket.IO with a valid Supabase session and require an Active staff profile.
- Revalidate connected Socket.IO sessions every 60 seconds and disconnect sessions whose account is inactive, whose role changed, or whose auth check fails. The frontend reconnects when it observes a profile role change.
- Assign role rooms only on the server after authentication; there is no client-controlled room join.
- Verify each business-event notification against Supabase before forwarding; require the stored event type and target-role list to match the server routing policy.
- Authorize event delivery by role room, cap Socket.IO messages at 16 KB, and rate-limit client publications.
- Never include quantities, financial values, guest details, or full business records in Socket.IO payloads.
- Keep subscribed tables in the Supabase Realtime publication. Migration `079_realtime_subscription_publication.sql` adds the POS bill-detail and pricing tables missed by earlier publication migrations; its acceptance query checks publication membership alongside RLS and authenticated read access.

## Defense Explanation

Role-based rooms keep irrelevant changes off unrelated staff sockets and make event access auditable. Room membership is not trusted from the browser: Supabase validates the session and Active profile, and the server maps the verified role to its allowed rooms. A business-event signal must refer to a committed notification row with the matching event type and exact target-role list. The receptionist is placed into the cashier room because ROMS currently has no separate Cashier role.

PostgreSQL generates meaningful operational events only as part of successful transactions and stores them in the existing notification and activity-history mechanisms. Node.js and Express remain the controlled entry point for public operations and server-side protection. Socket.IO provides low-latency delivery, while Supabase and PostgreSQL remain the database and source of truth. Clients reload authoritative records through Supabase; Supabase Realtime remains in place for its existing subscriptions.

Phase 5 scheduled automation is database-owned rather than an Express timer: this avoids duplicate workers when the Node service restarts or scales, and it can inspect rows under the same database semantics as the existing Phase 4 `pg_cron` job. Automation inserts are transactional PostgreSQL writes. Supabase Realtime transports those committed notification inserts to connected browsers; Socket.IO continues to provide authenticated, role-targeted UI signals, not durable storage or business calculations.

This avoids duplicating ROMS business logic in a second backend. The custom layer handles validation and event distribution, while Supabase continues to enforce authentication, RLS, database constraints, and primary data storage.
