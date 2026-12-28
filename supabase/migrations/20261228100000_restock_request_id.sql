-- Restock is not idempotent at the HTTP layer.
--
-- The transaction commits server-side; only the response travels back over the network.
-- An administrator whose connection drops before the answer arrives has no way to tell
-- "it did not happen" from "it happened and I did not hear about it", and pressing the
-- button again sends a second, unrelated request.
--
-- Today the stock cap absorbs that, but only by coincidence: the button sends 3 and
-- max_units is 3, so the retry is refused by the ceiling rather than recognised as a
-- retry. Raise max_units to 6 because six jackets are genuinely arriving and the same
-- double press inserts three more units for stock that does not exist.
--
-- So the retry carries an identifier the browser keeps across attempts, and a repeat of
-- an identifier we have already applied is refused. Checked under the product lock the
-- function already takes, so two simultaneous retries of the same press serialise; the
-- partial unique index is the backstop if that lock is ever removed. Same shape as the
-- stock cap above it.
--
-- It rides on the audit row restock already writes rather than a table of its own: that
-- row exists exactly once per applied restock, which is precisely the thing being
-- deduplicated.

alter table public.audit_logs add column request_id text;

comment on column public.audit_logs.request_id is
  'Caller-supplied identifier for an action that must not be applied twice. Unique where '
  'present, so a retried request is refused rather than duplicated.';

create unique index audit_logs_request_id_key
  on public.audit_logs (request_id)
  where request_id is not null;

-- Dropped rather than replaced: the new parameter changes the signature, and leaving the
-- four-argument version in place would make a named-argument call ambiguous.
drop function public.restock_inventory(uuid, integer, text, text);

create function public.restock_inventory(
  p_product_id uuid,
  p_quantity integer,
  p_purchase_base_url text default 'http://localhost:5173',
  p_actor text default 'admin',
  p_request_id text default null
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

  -- The lock, the cap and the replay check are read together: every restock of this
  -- product serialises here, so neither the count nor the request-id lookup can be stale
  -- by the time the units are inserted.
  select p.max_units into v_cap from public.products p where p.id = p_product_id for update;
  if not found then
    raise exception 'unknown product %', p_product_id using errcode = 'P0002';
  end if;

  if p_request_id is not null and exists (
       select 1 from public.audit_logs a where a.request_id = p_request_id
     ) then
    raise exception 'restock request % already applied', p_request_id using errcode = 'QH002';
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

  insert into public.audit_logs (actor, action, product_id, detail, request_id)
  values (p_actor, 'inventory.restocked', p_product_id,
          pg_catalog.jsonb_build_object('quantity', p_quantity), p_request_id);

  return query
    select * from public.allocate_available_inventory(p_product_id, null, p_purchase_base_url, p_actor);
end;
$$;

-- Supabase's default privileges grant EXECUTE on a newly created function to anon and
-- authenticated, so every migration that adds one re-asserts the whole block.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.server_now() to authenticated;
