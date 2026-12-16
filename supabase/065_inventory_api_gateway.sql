begin;

create or replace function public.costtrack_api_require_staff(
  actor_user_id uuid,
  allowed_roles text[]
)
returns void
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  actor_role text;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Inventory API functions are server-only'
      using errcode = '42501';
  end if;

  select p.role
  into actor_role
  from public.profiles as p
  where p.id = actor_user_id
    and p.account_status = 'Active';

  if actor_role is null or not (actor_role = any(allowed_roles)) then
    raise exception 'An active staff account with an allowed role is required'
      using errcode = '42501';
  end if;

  perform set_config('request.jwt.claim.sub', actor_user_id::text, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config(
    'request.jwt.claims',
    jsonb_build_object(
      'sub', actor_user_id,
      'role', 'authenticated',
      'aud', 'authenticated'
    )::text,
    true
  );
end;
$$;

create or replace function public.costtrack_api_save_product(
  actor_user_id uuid,
  payload jsonb,
  expected_updated_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  saved jsonb;
  shelf_life_days_value integer;
  updated_at_value timestamptz;
begin
  perform public.costtrack_api_require_staff(actor_user_id, array['Administrator']);
  if payload ? 'shelf_life_days' then
    shelf_life_days_value := nullif(payload ->> 'shelf_life_days', '')::integer;
    if shelf_life_days_value is not null
       and (shelf_life_days_value < 1 or shelf_life_days_value > 3650) then
      raise exception 'Product shelf life must be between 1 and 3650 days'
        using errcode = '22023';
    end if;
  end if;

  saved := public.costtrack_save_product(payload, expected_updated_at);
  if payload ? 'shelf_life_days' then
    update public.ingredients as i
    set shelf_life_days = shelf_life_days_value,
        updated_at = clock_timestamp(),
        updated_by = actor_user_id
    where i.id = saved ->> 'id'
    returning i.updated_at into updated_at_value;
    if not found then
      raise exception 'The saved product could not be updated'
        using errcode = 'P0001';
    end if;
    saved := jsonb_set(
      jsonb_set(saved, '{shelf_life_days}', coalesce(to_jsonb(shelf_life_days_value), 'null'::jsonb), true),
      '{updated_at}',
      to_jsonb(updated_at_value),
      true
    );
  end if;
  return saved;
end;
$$;

create or replace function public.costtrack_api_receive_delivery(
  actor_user_id uuid,
  payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  line jsonb;
  quantity_value numeric;
  unit_cost_value numeric;
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Inventory Clerk']
  );

  if jsonb_typeof(payload) is distinct from 'object'
     or jsonb_typeof(payload -> 'lines') is distinct from 'array' then
    raise exception 'A valid delivery payload is required'
      using errcode = '22023';
  end if;

  for line in select value from jsonb_array_elements(payload -> 'lines')
  loop
    quantity_value := nullif(line ->> 'quantity', '')::numeric;
    unit_cost_value := nullif(line ->> 'unit_cost', '')::numeric;
    if quantity_value is null or quantity_value <= 0 or quantity_value > 1000000
       or quantity_value <> round(quantity_value, 4) then
      raise exception 'Batch quantity is outside supported limits'
        using errcode = '22023';
    end if;
    if unit_cost_value is null or unit_cost_value < 0 or unit_cost_value > 1000000000
       or unit_cost_value <> round(unit_cost_value, 6) then
      raise exception 'Unit cost is outside supported limits'
        using errcode = '22023';
    end if;
  end loop;

  return public.costtrack_receive_delivery(payload);
end;
$$;

create or replace function public.costtrack_api_product_lifecycle(
  actor_user_id uuid,
  action_value text,
  product_id_value text,
  reason_value text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  perform public.costtrack_api_require_staff(actor_user_id, array['Administrator']);
  return public.costtrack_product_lifecycle(action_value, product_id_value, reason_value);
end;
$$;

create or replace function public.costtrack_api_record_stock_count(
  actor_user_id uuid,
  count_id text,
  ingredient_id_value text,
  actual_value numeric,
  count_date_value date default current_date
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  expected_value numeric;
  saved public.physical_counts%rowtype;
begin
  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Inventory Clerk']
  );

  if nullif(btrim(count_id), '') is null
     or nullif(btrim(ingredient_id_value), '') is null
     or actual_value is null
     or actual_value < 0
     or actual_value > 1000000
     or actual_value <> round(actual_value, 4)
     or count_date_value is null
     or count_date_value > current_date then
    raise exception 'Stock count values are invalid or outside supported limits'
      using errcode = '22023';
  end if;

  select i.stock
  into expected_value
  from public.ingredients as i
  where i.id = ingredient_id_value and i.is_active
  for update;

  if not found then
    raise exception 'Select an active product for this stock count'
      using errcode = 'P0001';
  end if;
  if expected_value < 0 or expected_value > 1000000 then
    raise exception 'Current product stock is outside supported limits'
      using errcode = '22023';
  end if;

  insert into public.physical_counts (
    id, ingredient_id, expected, actual, count_date
  )
  values (
    count_id, ingredient_id_value, expected_value, actual_value, count_date_value
  )
  returning * into saved;

  return jsonb_build_object(
    'id', saved.id,
    'ingredient_id', saved.ingredient_id,
    'expected', saved.expected,
    'actual', saved.actual,
    'count_date', saved.count_date
  );
end;
$$;

revoke all on function public.costtrack_api_require_staff(uuid, text[]) from public, anon, authenticated;
revoke all on function public.costtrack_api_save_product(uuid, jsonb, timestamptz) from public, anon, authenticated;
revoke all on function public.costtrack_api_receive_delivery(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.costtrack_api_product_lifecycle(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.costtrack_api_record_stock_count(uuid, text, text, numeric, date) from public, anon, authenticated;

grant execute on function public.costtrack_api_save_product(uuid, jsonb, timestamptz) to service_role;
grant execute on function public.costtrack_api_receive_delivery(uuid, jsonb) to service_role;
grant execute on function public.costtrack_api_product_lifecycle(uuid, text, text, text) to service_role;
grant execute on function public.costtrack_api_record_stock_count(uuid, text, text, numeric, date) to service_role;

revoke all on function public.costtrack_save_product(jsonb, timestamptz) from authenticated;
revoke all on function public.costtrack_receive_delivery(jsonb) from authenticated;
revoke all on function public.costtrack_product_lifecycle(text, text, text) from authenticated;
revoke insert on public.inventory_transactions from authenticated;
revoke insert on public.physical_counts from authenticated;

commit;
