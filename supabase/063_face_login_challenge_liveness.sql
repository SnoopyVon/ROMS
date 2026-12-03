begin;

create table if not exists public.face_login_challenges (
  challenge_id uuid primary key default gen_random_uuid(),
  action_sequence text[] not null,
  ip_hash text not null
    check (ip_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  check (
    cardinality(action_sequence) = 3
    and action_sequence <@ array[
      'blink', 'left', 'right', 'closer', 'farther'
    ]::text[]
    and array_position(action_sequence, null) is null
    and action_sequence[1] <> action_sequence[2]
    and action_sequence[1] <> action_sequence[3]
    and action_sequence[2] <> action_sequence[3]
  ),
  check (
    expires_at > created_at
    and expires_at <= created_at + interval '3 minutes'
  )
);

create index if not exists face_login_challenges_expires_at_idx
  on public.face_login_challenges (expires_at);

alter table public.face_login_challenges enable row level security;
revoke all on table public.face_login_challenges
  from public, anon, authenticated;
grant all on table public.face_login_challenges to service_role;

create or replace function public.costtrack_create_face_login_challenge(
  p_action_sequence text[],
  p_ip_hash text
)
returns table (
  challenge_id uuid,
  action_sequence text[],
  created_at timestamptz,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
begin
  if p_ip_hash is null
    or p_ip_hash !~ '^[0-9a-f]{64}$'
    or p_action_sequence is null
    or cardinality(p_action_sequence) <> 3
    or not (p_action_sequence <@ array[
      'blink', 'left', 'right', 'closer', 'farther'
    ]::text[])
    or array_position(p_action_sequence, null) is not null
    or p_action_sequence[1] = p_action_sequence[2]
    or p_action_sequence[1] = p_action_sequence[3]
    or p_action_sequence[2] = p_action_sequence[3]
  then
    raise exception 'Invalid face login challenge'
      using errcode = '22023';
  end if;

  delete from public.face_login_challenges as challenge
  where challenge.expires_at < v_now;

  return query
  insert into public.face_login_challenges as challenge (
    action_sequence,
    ip_hash,
    created_at,
    expires_at
  ) values (
    p_action_sequence,
    p_ip_hash,
    v_now,
    v_now + interval '120 seconds'
  )
  returning
    challenge.challenge_id,
    challenge.action_sequence,
    challenge.created_at,
    challenge.expires_at;
end;
$$;

create or replace function public.costtrack_consume_face_login_challenge(
  p_challenge_id uuid,
  p_ip_hash text
)
returns table (
  action_sequence text[],
  created_at timestamptz,
  expires_at timestamptz
)
language sql
security definer
set search_path = pg_catalog, public
as $$
  update public.face_login_challenges as challenge
  set consumed_at = clock_timestamp()
  where challenge.challenge_id = p_challenge_id
    and challenge.ip_hash = p_ip_hash
    and challenge.consumed_at is null
    and challenge.expires_at > clock_timestamp()
  returning
    challenge.action_sequence,
    challenge.created_at,
    challenge.expires_at;
$$;

revoke all on function public.costtrack_create_face_login_challenge(text[], text)
  from public, anon, authenticated;
grant execute on function public.costtrack_create_face_login_challenge(text[], text)
  to service_role;

revoke all on function public.costtrack_consume_face_login_challenge(uuid, text)
  from public, anon, authenticated;
grant execute on function public.costtrack_consume_face_login_challenge(uuid, text)
  to service_role;

comment on table public.face_login_challenges is
  'Short-lived, single-use face login challenges. Accessible only to service_role.';

commit;
