-- Merchant OS — second carrier: Ozon Express (1.24.0)
--
-- Ozon Express identifies an account by a customer number (digits, e.g.
-- 107618) and an API key, both sent in the request path. They are stored like
-- the Sendit keys, in provider_secrets (service role only): public_key holds
-- the customer number, secret_key the API key. The customer number is shorter
-- than the 8 characters the table required, so that floor moves into each
-- carrier's own credentials function (Sendit keeps its 8-character rule).

alter table public.provider_secrets drop constraint provider_secrets_public_key_check;
alter table public.provider_secrets add constraint provider_secrets_public_key_check
  check (char_length(public_key) between 1 and 300);

-- Sets or clears an organization's Ozon Express account (owner/admin).
-- Creates the provider row when missing; empty values clear the account.
create function public.set_ozon_credentials(p_organization_id uuid, p_customer_id text, p_api_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_provider uuid;
  v_customer text := btrim(coalesce(p_customer_id, ''));
  v_key text := btrim(coalesce(p_api_key, ''));
begin
  perform app.require_role(p_organization_id, array['owner', 'admin']::public.member_role[]);
  if (v_customer = '') <> (v_key = '')
     or (v_customer <> '' and (v_customer !~ '^\d{1,20}$' or char_length(v_key) not between 8 and 300 or v_key !~ '^[A-Za-z0-9._-]+$')) then
    raise exception 'KEYS_INCOMPLETE' using errcode = 'P0001';
  end if;

  select id into v_provider from public.shipping_providers
  where organization_id = p_organization_id and adapter_key = 'ozon' for update;
  if v_provider is null then
    insert into public.shipping_providers (organization_id, name, kind, adapter_key, settings)
    values (p_organization_id, 'Ozon Express', 'api', 'ozon', '{}')
    returning id into v_provider;
  end if;

  if v_customer = '' then
    delete from public.provider_secrets where provider_id = v_provider;
  else
    insert into public.provider_secrets (provider_id, public_key, secret_key) values (v_provider, v_customer, v_key)
    on conflict (provider_id) do update set public_key = excluded.public_key, secret_key = excluded.secret_key, updated_at = now();
  end if;
  perform set_config('app.setting_credentials', 'on', true);
  update public.shipping_providers set credentials_set = (v_customer <> '') where id = v_provider;
  perform set_config('app.setting_credentials', '', true);
  return v_provider;
end;
$$;

revoke execute on function public.set_ozon_credentials(uuid, text, text) from public, anon;
grant execute on function public.set_ozon_credentials(uuid, text, text) to authenticated;
