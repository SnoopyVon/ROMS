-- Stage 4: route cashier shifts and POS financial writes through Express.
-- Apply after migrations 065 and 066.

begin;

create or replace function public.costtrack_api_pos_open_shift(
  actor_user_id uuid,
  opening_cash numeric,
  notes_value text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'POS API functions are server-only' using errcode = '42501';
  end if;
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );
  return public.pos_open_shift(opening_cash, coalesce(notes_value, ''));
end;
$$;

create or replace function public.costtrack_api_pos_close_shift(
  actor_user_id uuid,
  shift_id_value text,
  counted_cash numeric,
  notes_value text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  result_value jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'POS API functions are server-only' using errcode = '42501';
  end if;
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );
  result_value := public.pos_close_shift(
    shift_id_value,
    counted_cash,
    coalesce(notes_value, '')
  );
  if coalesce((result_value ->> 'already_closed')::boolean, false) then
    raise exception 'This cashier shift is already closed.' using errcode = '55000';
  end if;
  return result_value;
end;
$$;

create or replace function public.costtrack_api_pos_record_cash_movement(
  actor_user_id uuid,
  shift_id_value text,
  movement_type_value text,
  amount_value numeric,
  reason_value text,
  idempotency_key_value text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'POS API functions are server-only' using errcode = '42501';
  end if;
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );
  return public.pos_record_cash_movement(
    shift_id_value,
    movement_type_value,
    amount_value,
    reason_value,
    idempotency_key_value
  );
end;
$$;

create or replace function public.costtrack_api_pos_save_bill(
  actor_user_id uuid,
  payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'POS API functions are server-only' using errcode = '42501';
  end if;
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );

  if jsonb_typeof(payload) is distinct from 'object' then
    raise exception 'A valid POS bill payload is required.' using errcode = '22023';
  end if;

  return public.pos_save_bill_phase3(
    p_bill_id => nullif(payload ->> 'bill_id', ''),
    p_customer_name => payload ->> 'customer_name',
    p_notes => coalesce(payload ->> 'notes', ''),
    p_reservation_id => nullif(payload ->> 'reservation_id', ''),
    p_adult_count => (payload ->> 'adult_count')::integer,
    p_senior_count => (payload ->> 'senior_count')::integer,
    p_kids_count => (payload ->> 'kids_count')::integer,
    p_comped_count => (payload ->> 'comped_count')::integer,
    p_discount_id => nullif(payload ->> 'discount_id', ''),
    p_discount_reason => coalesce(payload ->> 'discount_reason', ''),
    p_extra_lines => coalesce(payload -> 'extra_lines', '[]'::jsonb),
    p_idempotency_key => nullif(payload ->> 'idempotency_key', ''),
    p_table_id => nullif(payload ->> 'table_id', ''),
    p_charge_extra_pax => coalesce((payload ->> 'charge_extra_pax')::boolean, false)
  );
end;
$$;

create or replace function public.costtrack_api_pos_close_bill(
  actor_user_id uuid,
  bill_id_value text,
  tendered_amount numeric,
  idempotency_key_value text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'POS API functions are server-only' using errcode = '42501';
  end if;
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );
  return public.pos_close_bill_phase3(
    bill_id_value,
    tendered_amount,
    idempotency_key_value
  );
end;
$$;

create or replace function public.costtrack_api_pos_request_bill_void(
  actor_user_id uuid,
  bill_id_value text,
  reason_value text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'POS API functions are server-only' using errcode = '42501';
  end if;
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );
  return public.pos_request_bill_void_phase3(bill_id_value, reason_value);
end;
$$;

create or replace function public.costtrack_api_pos_decide_bill_approval(
  actor_user_id uuid,
  approval_id_value text,
  decision_value text,
  decision_reason_value text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'POS API functions are server-only' using errcode = '42501';
  end if;
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager']
  );
  return public.pos_decide_bill_approval_phase3(
    approval_id_value,
    decision_value,
    coalesce(decision_reason_value, '')
  );
end;
$$;

create or replace function public.costtrack_api_pos_seat_and_open_walkin(
  actor_user_id uuid,
  payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'POS API functions are server-only' using errcode = '42501';
  end if;
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Receptionist']
  );

  if jsonb_typeof(payload) is distinct from 'object' then
    raise exception 'A valid Walk-in bill payload is required.' using errcode = '22023';
  end if;

  return public.pos_seat_and_open_walkin(
    p_customer_name => payload ->> 'customer_name',
    p_phone => coalesce(payload ->> 'phone', ''),
    p_email => coalesce(payload ->> 'email', ''),
    p_reservation_date => (payload ->> 'reservation_date')::date,
    p_reservation_time => payload ->> 'reservation_time',
    p_table_id => payload ->> 'table_id',
    p_adult_count => (payload ->> 'adult_count')::integer,
    p_senior_count => (payload ->> 'senior_count')::integer,
    p_kids_count => (payload ->> 'kids_count')::integer,
    p_notes => coalesce(payload ->> 'notes', ''),
    p_idempotency_key => payload ->> 'idempotency_key'
  );
end;
$$;

revoke all on function public.costtrack_api_pos_open_shift(uuid, numeric, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_pos_close_shift(uuid, text, numeric, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_pos_record_cash_movement(uuid, text, text, numeric, text, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_pos_save_bill(uuid, jsonb)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_pos_close_bill(uuid, text, numeric, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_pos_request_bill_void(uuid, text, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_pos_decide_bill_approval(uuid, text, text, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_pos_seat_and_open_walkin(uuid, jsonb)
  from public, anon, authenticated;

grant execute on function public.costtrack_api_pos_open_shift(uuid, numeric, text) to service_role;
grant execute on function public.costtrack_api_pos_close_shift(uuid, text, numeric, text) to service_role;
grant execute on function public.costtrack_api_pos_record_cash_movement(uuid, text, text, numeric, text, text)
  to service_role;
grant execute on function public.costtrack_api_pos_save_bill(uuid, jsonb) to service_role;
grant execute on function public.costtrack_api_pos_close_bill(uuid, text, numeric, text) to service_role;
grant execute on function public.costtrack_api_pos_request_bill_void(uuid, text, text) to service_role;
grant execute on function public.costtrack_api_pos_decide_bill_approval(uuid, text, text, text)
  to service_role;
grant execute on function public.costtrack_api_pos_seat_and_open_walkin(uuid, jsonb) to service_role;

revoke all on function public.pos_open_shift(numeric, text) from public, anon, authenticated;
revoke all on function public.pos_close_shift(text, numeric, text) from public, anon, authenticated;
revoke all on function public.pos_record_cash_movement(text, text, numeric, text, text)
  from public, anon, authenticated;
revoke all on function public.pos_save_bill_phase3(
  text, text, text, text, integer, integer, integer, integer, text, text, jsonb, text, text, boolean
) from public, anon, authenticated;
revoke all on function public.pos_close_bill_phase3(text, numeric, text)
  from public, anon, authenticated;
revoke all on function public.pos_request_bill_void_phase3(text, text)
  from public, anon, authenticated;
revoke all on function public.pos_decide_bill_approval_phase3(text, text, text)
  from public, anon, authenticated;
revoke all on function public.pos_seat_and_open_walkin(
  text, text, text, date, text, text, integer, integer, integer, text, text
) from public, anon, authenticated;

revoke all on function public.pos_save_bill(
  text, text, text, text, integer, integer, integer, integer, text, text, jsonb, numeric, text
) from public, anon, authenticated;
revoke all on function public.pos_close_bill(text, numeric, text)
  from public, anon, authenticated;
revoke all on function public.pos_request_bill_void(text, text)
  from public, anon, authenticated;
revoke all on function public.pos_decide_bill_approval(text, text, text)
  from public, anon, authenticated;

revoke insert, update, delete, truncate, references, trigger
  on public.pos_shifts, public.pos_cash_movements, public.pos_bills,
    public.pos_bill_lines, public.pos_bill_payments, public.pos_bill_approvals
  from public, anon, authenticated;

commit;
