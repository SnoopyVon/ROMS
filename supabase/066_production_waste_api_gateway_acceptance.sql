do $$
begin
  if to_regprocedure('public.costtrack_api_require_staff(uuid,text[])') is null then
    raise exception 'Stage 2 inventory API staff guard must be installed first';
  end if;

  if has_function_privilege(
    'anon',
    'public.costtrack_api_start_production_batches(uuid,text,date,jsonb)',
    'execute'
  ) or has_function_privilege(
    'anon',
    'public.costtrack_api_complete_production_batch(uuid,text)',
    'execute'
  ) or has_function_privilege(
    'anon',
    'public.costtrack_api_log_waste(uuid,jsonb)',
    'execute'
  ) or has_function_privilege(
    'anon',
    'public.costtrack_api_log_prepared_food_waste(uuid,jsonb)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_api_start_production_batches(uuid,text,date,jsonb)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_api_complete_production_batch(uuid,text)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_api_log_waste(uuid,jsonb)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_api_log_prepared_food_waste(uuid,jsonb)',
    'execute'
  ) then
    raise exception 'Authenticated clients must not execute production or waste API wrappers';
  end if;

  if not has_function_privilege(
    'service_role',
    'public.costtrack_api_start_production_batches(uuid,text,date,jsonb)',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.costtrack_api_complete_production_batch(uuid,text)',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.costtrack_api_log_waste(uuid,jsonb)',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.costtrack_api_log_prepared_food_waste(uuid,jsonb)',
    'execute'
  ) then
    raise exception 'The server role must execute all production and waste API wrappers';
  end if;

  if has_function_privilege(
    'anon',
    'public.costtrack_start_production_batches(text,date,jsonb)',
    'execute'
  ) or has_function_privilege(
    'anon',
    'public.costtrack_complete_production_batch(text)',
    'execute'
  ) or has_function_privilege(
    'anon',
    'public.costtrack_log_waste(jsonb)',
    'execute'
  ) or has_function_privilege(
    'anon',
    'public.costtrack_log_prepared_food_waste(jsonb)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_start_production_batches(text,date,jsonb)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_complete_production_batch(text)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_log_waste(jsonb)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_log_prepared_food_waste(jsonb)',
    'execute'
  ) then
    raise exception 'Authenticated clients must not call legacy production or waste RPCs directly';
  end if;

  if has_table_privilege('anon', 'public.production_logs', 'insert')
     or has_table_privilege('anon', 'public.production_logs', 'update')
     or has_table_privilege('anon', 'public.production_logs', 'delete')
     or has_table_privilege('anon', 'public.production_batches', 'insert')
     or has_table_privilege('anon', 'public.production_batches', 'update')
     or has_table_privilege('anon', 'public.production_batches', 'delete')
     or has_table_privilege('anon', 'public.waste_logs', 'insert')
     or has_table_privilege('anon', 'public.waste_logs', 'update')
     or has_table_privilege('anon', 'public.waste_logs', 'delete')
     or has_table_privilege('anon', 'public.prepared_food_waste_logs', 'insert')
     or has_table_privilege('anon', 'public.prepared_food_waste_logs', 'update')
     or has_table_privilege('anon', 'public.prepared_food_waste_logs', 'delete')
     or has_table_privilege('authenticated', 'public.production_logs', 'insert')
     or has_table_privilege('authenticated', 'public.production_logs', 'update')
     or has_table_privilege('authenticated', 'public.production_logs', 'delete')
     or has_table_privilege('authenticated', 'public.production_batches', 'insert')
     or has_table_privilege('authenticated', 'public.production_batches', 'update')
     or has_table_privilege('authenticated', 'public.production_batches', 'delete')
     or has_table_privilege('authenticated', 'public.waste_logs', 'insert')
     or has_table_privilege('authenticated', 'public.waste_logs', 'update')
     or has_table_privilege('authenticated', 'public.waste_logs', 'delete')
     or has_table_privilege('authenticated', 'public.prepared_food_waste_logs', 'insert')
     or has_table_privilege('authenticated', 'public.prepared_food_waste_logs', 'update')
     or has_table_privilege('authenticated', 'public.prepared_food_waste_logs', 'delete') then
    raise exception 'Authenticated clients must not write production or waste tables directly';
  end if;
end;
$$;
