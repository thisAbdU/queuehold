-- Phase 4: the one thing the browser needs from the database that is not a table read.

-- Countdowns on the dashboard are anchored to this, never to the browser's clock.
-- Display only -- the deadline is decided inside claim_payment_capture under a row lock.
create function public.server_now() returns timestamptz
language sql stable security definer set search_path = ''
as $$ select now(); $$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
