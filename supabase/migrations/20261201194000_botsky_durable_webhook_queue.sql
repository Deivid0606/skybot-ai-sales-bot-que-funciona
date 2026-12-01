-- Durable, idempotent WhatsApp inbound queue. Only the server service role may access it.
create table if not exists public.botsky_webhook_jobs (
  id bigint generated always as identity primary key,
  event_key text not null unique,
  phone_number_id text not null,
  sender_phone text not null,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending','processing','retry','done','dead')),
  attempts integer not null default 0 check (attempts >= 0),
  available_at timestamptz not null default now(),
  leased_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint botsky_webhook_jobs_payload_object check (jsonb_typeof(payload) = 'object')
);
create index if not exists botsky_webhook_jobs_ready_idx
  on public.botsky_webhook_jobs(status,available_at,created_at,id);
create index if not exists botsky_webhook_jobs_processing_idx
  on public.botsky_webhook_jobs(phone_number_id,sender_phone,leased_until)
  where status='processing';
alter table public.botsky_webhook_jobs enable row level security;
revoke all on public.botsky_webhook_jobs from anon,authenticated;
grant select,insert,update on public.botsky_webhook_jobs to service_role;
grant usage,select on sequence public.botsky_webhook_jobs_id_seq to service_role;

-- Atomic leases: serialized claims avoid parallel workers claiming the same chat.
-- Expired jobs are reclaimed; per-sender order is preserved.
create or replace function public.botsky_claim_webhook_jobs(p_limit integer default 3)
returns setof public.botsky_webhook_jobs
language plpgsql
security invoker
set search_path=public
as $$
begin
  perform pg_advisory_xact_lock(82114, 2026);
  update public.botsky_webhook_jobs
  set status=case when attempts>=6 then 'dead' else 'retry' end,
      available_at=case when attempts>=6 then available_at else now() end,
      leased_until=null,updated_at=now(),
      last_error=coalesce(last_error,'Worker lease expired; safe retry required')
  where status='processing' and leased_until < now();
  -- Keep Vercel concurrency bounded when calls run longer than cron cadence.
  if (select count(*) from public.botsky_webhook_jobs
      where status='processing' and leased_until>now()) >= 12 then
    return;
  end if;
  return query
    with candidates as (
      select distinct on (q.phone_number_id,q.sender_phone) q.id,q.created_at
      from public.botsky_webhook_jobs q
      where q.status in ('pending','retry') and q.available_at<=now() and q.attempts<6
        and not exists (
          select 1 from public.botsky_webhook_jobs running
          where running.status='processing' and running.leased_until>now()
            and running.phone_number_id=q.phone_number_id and running.sender_phone=q.sender_phone
        )
        and not exists (
          select 1 from public.botsky_webhook_jobs earlier
          where earlier.phone_number_id=q.phone_number_id
            and earlier.sender_phone=q.sender_phone
            and earlier.id<q.id and earlier.status in ('pending','retry','processing')
        )
      order by q.phone_number_id,q.sender_phone,q.created_at,q.id
    ),
    selected as (
      select id from candidates order by created_at,id limit least(greatest(p_limit,1),4,
        12-(select count(*) from public.botsky_webhook_jobs
           where status='processing' and leased_until>now()))
    )
    update public.botsky_webhook_jobs target
    set status='processing',attempts=target.attempts+1,
        leased_until=now()+interval '8 minutes',updated_at=now()
    from selected
    where target.id=selected.id
    returning target.*;
end;
$$;
revoke all on function public.botsky_claim_webhook_jobs(integer) from public,anon,authenticated;
grant execute on function public.botsky_claim_webhook_jobs(integer) to service_role;
