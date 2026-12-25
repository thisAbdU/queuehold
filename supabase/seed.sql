-- Demo scenario: one product, fifty people already in line, zero stock.
-- The administrator restocks three jackets and the queue does the rest.
--
-- This file is also the single source of truth for the integration test fixture
-- (tests/db/helpers.ts truncates and replays it), so it must stay deterministic.

insert into public.products (id, sku, name, description, price_minor, currency)
values (
  '00000000-0000-4000-8000-000000000001',
  'JACKET-CLASSIC',
  'Classic Jacket',
  'Waxed cotton shell, brass hardware, tartan-lined. Made in small runs, restocked rarely.',
  18900,
  'usd'
)
on conflict (id) do nothing;

do $$
declare
  v_product constant uuid := '00000000-0000-4000-8000-000000000001';
  v_first text[] := array['Amara','Bo','Camille','Dmitri','Elena','Farid','Greta','Hugo','Ines','Jonah'];
  v_last  text[] := array['Adeyemi','Bauer','Castellanos','Doyle','Eriksen'];
  i integer;
  j integer;
  v_customer uuid;
begin
  -- Deterministic insertion order: waitlist_entries.position becomes 1..50 in exactly
  -- this sequence, which is the FIFO order every test asserts against.
  for i in 1 .. pg_catalog.array_length(v_last, 1) loop
    for j in 1 .. pg_catalog.array_length(v_first, 1) loop
      insert into public.customers (email, full_name)
      values (
        pg_catalog.lower(v_first[j] || '.' || v_last[i]) || '@queuehold.test',
        v_first[j] || ' ' || v_last[i]
      )
      returning id into v_customer;

      insert into public.waitlist_entries (product_id, customer_id)
      values (v_product, v_customer);
    end loop;
  end loop;
end;
$$;
