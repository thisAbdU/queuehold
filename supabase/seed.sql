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
  v_surname text;
  v_customer uuid;
begin
  -- Deterministic insertion order: waitlist_entries.position becomes 1..50 in exactly
  -- this sequence, which is the FIFO order every test asserts against.
  for i in 1 .. pg_catalog.array_length(v_last, 1) loop
    for j in 1 .. pg_catalog.array_length(v_first, 1) loop
      -- Offset the surname by the first-name index so consecutive queue positions are
      -- visibly different people rather than ten of the same family.
      v_surname := v_last[1 + ((i + j) % pg_catalog.array_length(v_last, 1))];
      insert into public.customers (email, full_name)
      values (
        pg_catalog.lower(v_first[j] || '.' || v_surname) || '@queuehold.test',
        v_first[j] || ' ' || v_surname
      )
      returning id into v_customer;

      insert into public.waitlist_entries (product_id, customer_id)
      values (v_product, v_customer);
    end loop;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Demonstration administrator
--
-- LOCAL SEED DATA ONLY. These credentials exist so a reviewer can run the project
-- without contacting anyone. They are seeded into a throwaway local database by
-- `supabase db reset` and have no meaning anywhere else. Never reuse them, and never
-- seed an account like this into a deployed environment.
-- ---------------------------------------------------------------------------

do $$
declare
  v_admin constant uuid := '00000000-0000-4000-8000-0000000000ad';
begin
  if not exists (select 1 from auth.users where id = v_admin) then
    -- GoTrue scans the token columns into Go strings, so they must be '' and never NULL.
    insert into auth.users (
      instance_id, id, aud, role, email, encrypted_password,
      email_confirmed_at, created_at, updated_at,
      raw_app_meta_data, raw_user_meta_data,
      confirmation_token, recovery_token, email_change_token_new, email_change,
      email_change_token_current, phone_change, phone_change_token, reauthentication_token
    ) values (
      '00000000-0000-0000-0000-000000000000', v_admin, 'authenticated', 'authenticated',
      'admin@queuehold.test',
      extensions.crypt('queuehold-local-demo', extensions.gen_salt('bf')),
      now(), now(), now(),
      '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb,
      '', '', '', '', '', '', '', ''
    );

    -- GoTrue requires a matching identity row for email sign-in.
    insert into auth.identities (
      id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at
    ) values (
      gen_random_uuid(), v_admin, v_admin::text, 'email',
      pg_catalog.jsonb_build_object('sub', v_admin::text, 'email', 'admin@queuehold.test',
                                    'email_verified', true),
      now(), now(), now()
    );
  end if;

  insert into public.admin_users (user_id) values (v_admin) on conflict (user_id) do nothing;
end;
$$;
 