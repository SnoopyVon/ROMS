do $$
begin
  if has_function_privilege(
    'authenticated',
    'public.costtrack_api_save_product(uuid,jsonb,timestamptz)',
    'execute'
  ) then
    raise exception 'Authenticated clients must not execute the inventory product API wrapper';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.costtrack_api_receive_delivery(uuid,jsonb)',
    'execute'
  ) then
    raise exception 'Authenticated clients must not execute the inventory receiving API wrapper';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.costtrack_api_product_lifecycle(uuid,text,text,text)',
    'execute'
  ) then
    raise exception 'Authenticated clients must not execute the product lifecycle API wrapper';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.costtrack_api_record_stock_count(uuid,text,text,numeric,date)',
    'execute'
  ) then
    raise exception 'Authenticated clients must not execute the stock-count API wrapper';
  end if;
  if not has_function_privilege(
    'service_role',
    'public.costtrack_api_save_product(uuid,jsonb,timestamptz)',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.costtrack_api_receive_delivery(uuid,jsonb)',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.costtrack_api_product_lifecycle(uuid,text,text,text)',
    'execute'
  ) or not has_function_privilege(
    'service_role',
    'public.costtrack_api_record_stock_count(uuid,text,text,numeric,date)',
    'execute'
  ) then
    raise exception 'The server role must execute all inventory API wrappers';
  end if;
  if has_function_privilege(
    'authenticated',
    'public.costtrack_save_product(jsonb,timestamptz)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_receive_delivery(jsonb)',
    'execute'
  ) or has_function_privilege(
    'authenticated',
    'public.costtrack_product_lifecycle(text,text,text)',
    'execute'
  ) then
    raise exception 'Authenticated clients must not call legacy inventory write RPCs directly';
  end if;
  if has_table_privilege('authenticated', 'public.inventory_transactions', 'insert')
     or has_table_privilege('authenticated', 'public.physical_counts', 'insert') then
    raise exception 'Authenticated clients must not insert inventory movements or physical counts directly';
  end if;
end;
$$;
