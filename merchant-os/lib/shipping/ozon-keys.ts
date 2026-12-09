import "server-only";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import type { OzonKeys } from "./ozon-core";

// Reads an organization's Ozon Express account from provider_secrets
// (service role only): public_key = customer number, secret_key = API key.
// Call it only after requireOrganization() checked the user's role.
export async function loadOzonKeys(organizationId: string): Promise<OzonKeys | null> {
  const admin = createSupabaseAdminClient();
  if (!admin) return null;
  const { data: provider } = await admin
    .from("shipping_providers")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("adapter_key", "ozon")
    .maybeSingle();
  if (!provider) return null;
  const { data } = await admin.from("provider_secrets").select("public_key, secret_key").eq("provider_id", provider.id).maybeSingle();
  return data ? { customerId: data.public_key, apiKey: data.secret_key } : null;
}
