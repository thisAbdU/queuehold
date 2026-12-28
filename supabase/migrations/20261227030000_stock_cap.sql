-- The scenario is three jackets, not three jackets per click.
--
-- Restocking twice produced six units and six reservations. Nothing was oversold -- six
-- jackets had arrived, so six people held one each -- but a reader checking "never more
-- than three" sees six and reads it as the invariant breaking. The scenario says three
-- jackets came back, so three is the ceiling, and the system should say no rather than
-- rely on nobody clicking twice.
--
-- The ceiling is a per-product column rather than a literal: receiving more stock is a
-- real thing a shop does, and a hard-coded 3 would be a lie about why the limit exists.
-- Like reservation_ttl_seconds it is server-side and admin-only; no request body can
-- raise it.
--
-- It is enforced inside restock_inventory, in the same transaction that inserts the
-- units, under the product row lock that function already takes. A second concurrent
-- restock therefore blocks on that lock, re-counts after the first commits, and is
-- refused -- it cannot read a stale count and sum past the cap. The button that disables
-- itself in the browser is a courtesy; this is the guarantee.

alter table public.products
  add column max_units integer not null default 3
    constraint products_max_units_positive check (max_units > 0);

comment on column public.products.max_units is
  'Hard ceiling on inventory_units for this product. Enforced inside restock_inventory '
  'under the product row lock, so concurrent restocks cannot sum past it.';

create or replace function public.restock_inventory(
  p_product_id uuid,
  p_quantity integer,
  p_purchase_base_url text default 'http://localhost:5173',
  p_actor text default 'admin'
) returns setof public.allocation_result
language plpgsql security definer set search_path = ''
as $$
declare
  v_existing integer;
  v_cap integer;
  i integer;
begin
  if p_quantity < 1 or p_quantity > 1000 then
    raise exception 'restock quantity % out of range', p_quantity using errcode = '22023';
  end if;

  -- The lock and the cap are read together: every restock of this product serialises
  -- here, so the count below cannot be stale by the time the units are inserted.
  select p.max_units into v_cap from public.products p where p.id = p_product_id for update;
  if not found then
    raise exception 'unknown product %', p_product_id using errcode = 'P0002';
  end if;

  select pg_catalog.count(*)::integer into v_existing
    from public.inventory_units u where u.product_id = p_product_id;

  if v_existing + p_quantity > v_cap then
    raise exception 'restock refused: % units exist, cap is %', v_existing, v_cap
      using errcode = 'QH001';
  end if;

  for i in 1 .. p_quantity loop
    insert into public.inventory_units (product_id, serial)
    values (p_product_id, 'JKT-' || pg_catalog.lpad((v_existing + i)::text, 3, '0'));
  end loop;

  insert into public.audit_logs (actor, action, product_id, detail)
  values (p_actor, 'inventory.restocked', p_product_id,
          pg_catalog.jsonb_build_object('quantity', p_quantity));

  return query
    select * from public.allocate_available_inventory(p_product_id, null, p_purchase_base_url, p_actor);
end;
$$;

revoke execute on function public.restock_inventory(uuid, integer, text, text) from public;
grant execute on function public.restock_inventory(uuid, integer, text, text) to service_role;
