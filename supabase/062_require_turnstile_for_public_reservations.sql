-- Prevent browser roles from bypassing the Express Turnstile verification.
-- The Express API invokes this RPC with its server-only service-role key.

begin;

revoke all on function public.public_create_reservation(jsonb)
  from public, anon, authenticated;
grant execute on function public.public_create_reservation(jsonb)
  to service_role;

comment on function public.public_create_reservation(jsonb) is
  'Reservation entry point restricted to the server API, which verifies Turnstile before invocation.';

commit;
