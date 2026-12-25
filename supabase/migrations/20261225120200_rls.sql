-- Deny by default.
--
-- Anonymous visitors get ZERO direct table access. The public purchase page reads through
-- exactly one SECURITY DEFINER function, addressed by secret token.
-- Administrators get read-only SELECT, gated on public.is_admin().
-- Every write happens through service_role (Edge Functions), which bypasses RLS by design.

-- ---------------------------------------------------------------------------
-- strip the permissive defaults Supabase grants to anon / authenticated
-- ---------------------------------------------------------------------------

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- RLS on, for every table without exception
-- ---------------------------------------------------------------------------

alter table public.products           enable row level security;
alter table public.customers          enable row level security;
alter table public.inventory_units    enable row level security;
alter table public.waitlist_entries   enable row level security;
alter table public.reservations       enable row level security;
alter table public.payments           enable row level security;
alter table public.stripe_events      enable row level security;
alter table public.payment_operations enable row level security;
alter table public.notifications      enable row level security;
alter table public.audit_logs         enable row level security;
alter table public.rate_limits        enable row level security;
alter table public.admin_users        enable row level security;

-- Belt and braces: force RLS even for the table owner, so a future privileged role cannot
-- accidentally read around these policies.
alter table public.reservations       force row level security;
alter table public.payments           force row level security;
alter table public.notifications      force row level security;

-- ---------------------------------------------------------------------------
-- administrator: read only, nothing else
-- ---------------------------------------------------------------------------

do $$
declare t text;
begin
  foreach t in array array[
    'products', 'customers', 'inventory_units', 'waitlist_entries', 'reservations',
    'payments', 'stripe_events', 'payment_operations', 'notifications', 'audit_logs'
  ] loop
    execute pg_catalog.format(
      'create policy admin_read on public.%I for select to authenticated using (public.is_admin())', t);
    execute pg_catalog.format('grant select on public.%I to authenticated', t);
  end loop;
end;
$$;

-- An administrator may see that they are one, and nothing about anyone else.
create policy admin_sees_self on public.admin_users
  for select to authenticated using (user_id = (select auth.uid()));
grant select on public.admin_users to authenticated;

-- rate_limits is never read by a client. No policy, no grant: RLS denies everything.

-- ---------------------------------------------------------------------------
-- function execution
-- ---------------------------------------------------------------------------

grant execute on all functions in schema public to service_role;

-- RLS policies evaluate as the calling role, so it needs EXECUTE on the predicate.
grant execute on function public.is_admin() to anon, authenticated;

-- The single entry point for an unauthenticated customer holding a private link.
grant execute on function public.get_reservation_by_token(text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- realtime: dashboard live updates, still filtered by the policies above
-- ---------------------------------------------------------------------------

alter publication supabase_realtime add table public.reservations;
alter publication supabase_realtime add table public.inventory_units;
alter publication supabase_realtime add table public.waitlist_entries;
alter publication supabase_realtime add table public.payments;
alter publication supabase_realtime add table public.audit_logs;
