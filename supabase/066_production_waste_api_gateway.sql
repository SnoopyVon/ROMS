begin;

create or replace function public.costtrack_api_start_production_batches(
  actor_user_id uuid,
  recipe_id_value text,
  service_date_value date,
  batch_ids jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  batches_value jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Production API functions are server-only'
      using errcode = '42501';
  end if;

  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Chef / Kitchen Staff']
  );
  select coalesce(jsonb_agg(to_jsonb(started_batch)), '[]'::jsonb)
  into batches_value
  from public.costtrack_start_production_batches(
    recipe_id_value,
    service_date_value,
    batch_ids
  ) as started_batch;

  return batches_value;
end;
$$;

create or replace function public.costtrack_api_complete_production_batch(
  actor_user_id uuid,
  batch_id_value text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  batch public.production_batches%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Production API functions are server-only'
      using errcode = '42501';
  end if;

  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Chef / Kitchen Staff']
  );

  select * into batch
  from public.production_batches as production_batch
  where production_batch.id = batch_id_value
  for update;
  if not found then
    raise exception 'Production batch not found'
      using errcode = 'P0001';
  end if;

  if batch.status <> 'Ready' then
    perform ingredient.id
    from public.recipe_ingredients as recipe_line
    join public.ingredients as ingredient
      on ingredient.id = recipe_line.ingredient_id
    where recipe_line.recipe_id = batch.recipe_id
    order by ingredient.id
    for update of ingredient;

    if exists (
      select 1
      from public.recipe_ingredients as recipe_line
      join public.ingredients as ingredient
        on ingredient.id = recipe_line.ingredient_id
      where recipe_line.recipe_id = batch.recipe_id
        and not ingredient.is_active
    ) then
      raise exception 'Production recipes must use active inventory ingredients'
        using errcode = '23514';
    end if;
  end if;

  return public.costtrack_complete_production_batch(batch_id_value);
end;
$$;

create or replace function public.costtrack_api_log_waste(
  actor_user_id uuid,
  payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  ingredient_id_value text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Waste API functions are server-only'
      using errcode = '42501';
  end if;

  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Chef / Kitchen Staff']
  );

  if not exists (
    select 1
    from public.waste_logs as existing_waste
    where existing_waste.id = nullif(btrim(payload ->> 'id'), '')
  ) then
    ingredient_id_value := nullif(btrim(payload ->> 'ingredient_id'), '');
    perform ingredient.id
    from public.ingredients as ingredient
    where ingredient.id = ingredient_id_value
      and ingredient.is_active
    for update;
    if not found then
      raise exception 'Select an active inventory ingredient'
        using errcode = 'P0001';
    end if;
  end if;

  return public.costtrack_log_waste(payload);
end;
$$;

create or replace function public.costtrack_api_log_prepared_food_waste(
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
    raise exception 'Waste API functions are server-only'
      using errcode = '42501';
  end if;

  perform public.costtrack_api_require_staff(
    actor_user_id,
    array['Administrator', 'Manager', 'Chef / Kitchen Staff']
  );
  return public.costtrack_log_prepared_food_waste(payload);
end;
$$;

revoke all on function public.costtrack_api_start_production_batches(uuid, text, date, jsonb)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_complete_production_batch(uuid, text)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_log_waste(uuid, jsonb)
  from public, anon, authenticated;
revoke all on function public.costtrack_api_log_prepared_food_waste(uuid, jsonb)
  from public, anon, authenticated;

grant execute on function public.costtrack_api_start_production_batches(uuid, text, date, jsonb)
  to service_role;
grant execute on function public.costtrack_api_complete_production_batch(uuid, text)
  to service_role;
grant execute on function public.costtrack_api_log_waste(uuid, jsonb)
  to service_role;
grant execute on function public.costtrack_api_log_prepared_food_waste(uuid, jsonb)
  to service_role;

revoke all on function public.costtrack_start_production_batches(text, date, jsonb)
  from public, anon, authenticated;
revoke all on function public.costtrack_complete_production_batch(text)
  from public, anon, authenticated;
revoke all on function public.costtrack_log_waste(jsonb)
  from public, anon, authenticated;
revoke all on function public.costtrack_log_prepared_food_waste(jsonb)
  from public, anon, authenticated;

revoke insert, update, delete on public.production_logs
  from public, anon, authenticated;
revoke insert, update, delete on public.production_batches
  from public, anon, authenticated;
revoke insert, update, delete on public.waste_logs
  from public, anon, authenticated;
revoke insert, update, delete on public.prepared_food_waste_logs
  from public, anon, authenticated;

commit;
