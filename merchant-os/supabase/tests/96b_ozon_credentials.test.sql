-- Ozon Express account (1.24.0). Rolled back.
\set ON_ERROR_STOP 1
\set QUIET 1
begin;

create schema tests;
grant usage on schema tests to anon, authenticated, service_role;
create function tests.expect_error(p_sql text, p_expected text) returns void language plpgsql as $$
begin
  begin execute p_sql;
  exception when others then
    if sqlerrm not like '%' || p_expected || '%' then
      raise exception 'Expected error "%" but got "%" for: %', p_expected, sqlerrm, p_sql;
    end if;
    return;
  end;
  raise exception 'Expected error "%" but statement succeeded: %', p_expected, p_sql;
end; $$;
create function tests.eq(p_actual anyelement, p_expected anyelement, p_label text) returns void language plpgsql as $$
begin
  if p_actual is distinct from p_expected then
    raise exception 'FAIL %: expected %, got %', p_label, p_expected, p_actual;
  end if;
  raise notice 'ok - %', p_label;
end; $$;
create function tests.login(p_user uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
grant execute on all functions in schema tests to anon, authenticated, service_role;

\set owner_a '20000000-0000-0000-0000-0000000000c1'
\set oper_a  '20000000-0000-0000-0000-0000000000c2'
\set owner_b '20000000-0000-0000-0000-0000000000c3'
insert into auth.users (id) values (:'owner_a'), (:'oper_a'), (:'owner_b');

set local role authenticated;
select tests.login(:'owner_a');
select id as org_a from public.create_organization('Ozon A', 'ozon-a') \gset
insert into public.organization_members (organization_id, user_id, role) values (:'org_a', :'oper_a', 'operator');
select tests.login(:'owner_b');
select id as org_b from public.create_organization('Ozon B', 'ozon-b') \gset

-- Validation ------------------------------------------------------------------------
select tests.login(:'owner_a');
select tests.expect_error(format($$select public.set_ozon_credentials(%L, '107618', '')$$, :'org_a'), 'KEYS_INCOMPLETE');
select tests.expect_error(format($$select public.set_ozon_credentials(%L, 'abc', 'key_aaaaaaaa')$$, :'org_a'), 'KEYS_INCOMPLETE');
select tests.expect_error(format($$select public.set_ozon_credentials(%L, '107618', 'short')$$, :'org_a'), 'KEYS_INCOMPLETE');
select tests.expect_error(format($$select public.set_ozon_credentials(%L, '107618', 'has/slash/key')$$, :'org_a'), 'KEYS_INCOMPLETE');

-- A short customer number is accepted; the provider is created once ---------------------
select public.set_ozon_credentials(:'org_a', ' 107618 ', 'key_aaaaaaaa') as prov_a \gset
select tests.eq((select adapter_key from public.shipping_providers where id = :'prov_a'), 'ozon', 'an Ozon provider is created when missing');
select tests.eq((select name from public.shipping_providers where id = :'prov_a'), 'Ozon Express', 'it is named Ozon Express');
select tests.eq((select credentials_set from public.shipping_providers where id = :'prov_a'), true, 'account set: the provider shows it');
select tests.eq(public.set_ozon_credentials(:'org_a', '107618', 'key_bbbbbbbb'), :'prov_a'::uuid, 'updating keeps the same provider');
select tests.expect_error('select * from public.provider_secrets', 'permission denied');

-- Sendit and Ozon live side by side; Sendit keeps its 8-character rule -------------------
select public.set_sendit_credentials(:'org_a', 'pk_aaaaaaaa', 'sk_aaaaaaaa') as sendit_a \gset
select tests.eq((select count(*) from public.shipping_providers where organization_id = :'org_a' and credentials_set), 2::bigint, 'both carriers are set for the same organization');
select tests.expect_error(format($$select public.set_sendit_credentials(%L, 'short', 'short')$$, :'org_a'), 'KEYS_INCOMPLETE');

-- Roles and tenants -----------------------------------------------------------------
select tests.login(:'oper_a');
select tests.expect_error(format($$select public.set_ozon_credentials(%L, '1', 'key_cccccccc')$$, :'org_a'), 'FORBIDDEN');
select tests.login(:'owner_b');
select tests.expect_error(format($$select public.set_ozon_credentials(%L, '1', 'key_cccccccc')$$, :'org_a'), 'FORBIDDEN');

reset role;
set local role service_role;
select tests.eq((select public_key || ':' || secret_key from public.provider_secrets where provider_id = :'prov_a'), '107618:key_bbbbbbbb', 'the server reads the trimmed customer number and the new key');

-- Clearing ----------------------------------------------------------------------------
reset role;
set local role authenticated;
select tests.login(:'owner_a');
select public.set_ozon_credentials(:'org_a', '', '');
select tests.eq((select credentials_set from public.shipping_providers where id = :'prov_a'), false, 'cleared account: the provider shows it');
reset role;
select tests.eq((select count(*) from public.provider_secrets where provider_id = :'prov_a'), 0::bigint, 'cleared account is deleted');
select tests.eq((select count(*) from public.provider_secrets where provider_id = :'sendit_a'), 1::bigint, 'Sendit keys are untouched');

rollback;
