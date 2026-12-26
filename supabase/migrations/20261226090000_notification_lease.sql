-- claim_pending_notifications was a claim in name only.
--
-- Every other hand-out in this system takes a bounded lease before releasing its row lock:
-- claim_recovery_tasks and claim_stuck_events both push next_attempt_at 60 seconds out
-- inside the same UPDATE. claim_pending_notifications set `status = 'pending'` on rows that
-- were already 'pending', so the only thing stopping a second caller was the FOR UPDATE
-- SKIP LOCKED lock -- which is released the instant the function's own transaction commits.
--
-- Two deliverers exist and they overlap: the cron worker runs every minute, and
-- admin-restock calls deliverPendingNotifications inline right after arming the links.
-- Either pair, running within a few hundred milliseconds of each other, claims the same
-- rows and delivers them twice. The duplicated message carries the plaintext purchase
-- link, so this is a private bearer credential being emailed more than once -- not just a
-- cosmetic duplicate.
--
-- Reproduced before the fix by calling the function twice on separate connections: both
-- calls returned the same six pending rows.

alter table public.notifications
  add column next_attempt_at timestamptz not null default now();

comment on column public.notifications.next_attempt_at is
  'Delivery lease. A claimer pushes this 60s out so a second deliverer -- the cron worker '
  'racing admin-restock, say -- cannot hand the same notification to the provider twice. '
  'A claimer that dies mid-delivery releases the work after the lease rather than forever.';

create index notifications_claimable_idx
  on public.notifications (next_attempt_at)
  where status = 'pending';

create or replace function public.claim_pending_notifications(p_limit integer default 50)
returns setof public.notifications
language plpgsql security definer set search_path = ''
as $$
begin
  return query
    update public.notifications n
       set next_attempt_at = now() + pg_catalog.make_interval(secs => 60)
     where n.id in (
       select id from public.notifications
        where status = 'pending'
          and next_attempt_at <= now()
        order by created_at
        limit p_limit
        for update skip locked
     )
    returning n.*;
end;
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
