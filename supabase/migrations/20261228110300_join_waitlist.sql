-- Joining the queue, with a quantity.
--
-- The quantity selector needs somewhere to send its answer. Until now the waiting list
-- was seeded data only; this is the one write a member of the public can cause, so it is
-- narrow on purpose: a SECURITY DEFINER function reachable only through a rate-limited
-- Edge Function, taking three values and returning a position.
--
-- The quantity is validated here as well as in the browser, and the column's own CHECK
-- constraint is the backstop under both.

create type public.join_result as (
  outcome            text,
  position           bigint,
  quantity_requested integer
);

create function public.join_waitlist(
  p_product_id uuid,
  p_email text,
  p_full_name text,
  p_quantity integer default 1
) returns setof public.join_result
language plpgsql security definer set search_path = ''
as $$
declare
  v_email    text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_email, '')));
  v_name     text := pg_catalog.btrim(coalesce(p_full_name, ''));
  v_customer uuid;
  v_entry    public.waitlist_entries%rowtype;
begin
  if p_quantity is null or p_quantity < 1 or p_quantity > 3 then
    return next ('invalid_quantity', null, p_quantity)::public.join_result;
    return;
  end if;
  -- Deliberately not an RFC-complete address parser: enough to reject obvious rubbish,
  -- and nothing downstream trusts this beyond addressing a simulated notification.
  if v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or pg_catalog.length(v_email) > 254 then
    return next ('invalid_email', null, p_quantity)::public.join_result;
    return;
  end if;
  if pg_catalog.length(v_name) < 1 or pg_catalog.length(v_name) > 80 then
    return next ('invalid_name', null, p_quantity)::public.join_result;
    return;
  end if;
  if not exists (select 1 from public.products p where p.id = p_product_id) then
    return next ('unknown_product', null, p_quantity)::public.join_result;
    return;
  end if;

  insert into public.customers (email, full_name)
  values (v_email, v_name)
  on conflict (lower(email)) do update set full_name = excluded.full_name
  returning id into v_customer;

  select * into v_entry from public.waitlist_entries w
   where w.product_id = p_product_id and w.customer_id = v_customer;

  if found then
    -- Already in line. The place is theirs; only the quantity is theirs to change, and
    -- only while they are still waiting.
    if v_entry.state = 'WAITING' and v_entry.quantity_requested is distinct from p_quantity then
      update public.waitlist_entries set quantity_requested = p_quantity where id = v_entry.id;
      insert into public.audit_logs (actor, action, product_id, customer_id, detail)
      values ('customer', 'waitlist.quantity_changed', p_product_id, v_customer,
              pg_catalog.jsonb_build_object('from', v_entry.quantity_requested, 'to', p_quantity));
      return next ('updated', v_entry.position, p_quantity)::public.join_result;
      return;
    end if;
    return next ('already_waiting', v_entry.position, v_entry.quantity_requested)::public.join_result;
    return;
  end if;

  insert into public.waitlist_entries (product_id, customer_id, quantity_requested)
  values (p_product_id, v_customer, p_quantity)
  returning * into v_entry;

  insert into public.audit_logs (actor, action, product_id, customer_id, detail)
  values ('customer', 'waitlist.joined', p_product_id, v_customer,
          pg_catalog.jsonb_build_object('position', v_entry.position, 'quantity', p_quantity));

  return next ('joined', v_entry.position, p_quantity)::public.join_result;
end;
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;

-- The join page has to name the thing it is queueing for, and anon holds no table
-- privileges at all. This is the public-facing subset of a product: nothing about stock,
-- nothing about anyone in the queue.
create function public.public_products()
returns table (id uuid, name text, description text, price_minor integer, currency text)
language sql stable security definer set search_path = ''
as $$
  select p.id, p.name, p.description, p.price_minor, p.currency
    from public.products p
   order by p.name;
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
