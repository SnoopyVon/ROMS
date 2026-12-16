-- Acceptance checks for 067_pos_api_gateway.sql.
-- Run as the database owner after migrations 065 and 066.

do $$
declare
  wrapper_signature text;
  legacy_signature text;
  table_name text;
  privilege_name text;
begin
  if to_regprocedure('public.costtrack_api_require_staff(uuid,text[])') is null then
    raise exception 'Stage 2 staff guard must be installed before the POS gateway.';
  end if;

  foreach wrapper_signature in array array[
    'public.costtrack_api_pos_open_shift(uuid,numeric,text)',
    'public.costtrack_api_pos_close_shift(uuid,text,numeric,text)',
    'public.costtrack_api_pos_record_cash_movement(uuid,text,text,numeric,text,text)',
    'public.costtrack_api_pos_save_bill(uuid,jsonb)',
    'public.costtrack_api_pos_close_bill(uuid,text,numeric,text)',
    'public.costtrack_api_pos_request_bill_void(uuid,text,text)',
    'public.costtrack_api_pos_decide_bill_approval(uuid,text,text,text)',
    'public.costtrack_api_pos_seat_and_open_walkin(uuid,jsonb)'
  ]
  loop
    if to_regprocedure(wrapper_signature) is null then
      raise exception 'Required POS API wrapper is missing: %', wrapper_signature;
    end if;
    if has_function_privilege('anon', wrapper_signature, 'execute')
      or has_function_privilege('authenticated', wrapper_signature, 'execute') then
      raise exception 'Browser roles must not execute POS API wrappers: %', wrapper_signature;
    end if;
    if not has_function_privilege('service_role', wrapper_signature, 'execute') then
      raise exception 'The server role cannot execute POS API wrapper: %', wrapper_signature;
    end if;
  end loop;

  foreach legacy_signature in array array[
    'public.pos_open_shift(numeric,text)',
    'public.pos_close_shift(text,numeric,text)',
    'public.pos_record_cash_movement(text,text,numeric,text,text)',
    'public.pos_save_bill_phase3(text,text,text,text,integer,integer,integer,integer,text,text,jsonb,text,text,boolean)',
    'public.pos_close_bill_phase3(text,numeric,text)',
    'public.pos_request_bill_void_phase3(text,text)',
    'public.pos_decide_bill_approval_phase3(text,text,text)',
    'public.pos_seat_and_open_walkin(text,text,text,date,text,text,integer,integer,integer,text,text)',
    'public.pos_save_bill(text,text,text,text,integer,integer,integer,integer,text,text,jsonb,numeric,text)',
    'public.pos_close_bill(text,numeric,text)',
    'public.pos_request_bill_void(text,text)',
    'public.pos_decide_bill_approval(text,text,text)'
  ]
  loop
    if has_function_privilege('anon', legacy_signature, 'execute')
      or has_function_privilege('authenticated', legacy_signature, 'execute') then
      raise exception 'Browser roles must not call POS write RPCs directly: %', legacy_signature;
    end if;
  end loop;

  foreach table_name in array array[
    'pos_shifts',
    'pos_cash_movements',
    'pos_bills',
    'pos_bill_lines',
    'pos_bill_payments',
    'pos_bill_approvals'
  ]
  loop
    foreach privilege_name in array array[
      'insert', 'update', 'delete', 'truncate', 'references', 'trigger'
    ]
    loop
      if has_table_privilege('anon', 'public.' || table_name, privilege_name)
        or has_table_privilege('authenticated', 'public.' || table_name, privilege_name) then
        raise exception 'Browser roles must not have % on public.%', privilege_name, table_name;
      end if;
    end loop;
  end loop;

  if not has_table_privilege('authenticated', 'public.pos_shifts', 'select')
    or not has_table_privilege('authenticated', 'public.pos_bills', 'select')
    or not has_table_privilege('authenticated', 'public.pos_bill_payments', 'select') then
    raise exception 'Existing authenticated POS read access must remain available.';
  end if;
end;
$$;
