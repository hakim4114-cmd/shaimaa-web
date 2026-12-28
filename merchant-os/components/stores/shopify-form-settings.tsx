"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { connectShopifyForm, resendToShopify } from "@/app/(app)/settings/store-actions";
import { FormAlert } from "@/components/auth/form-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { AppErrorCode } from "@/lib/data/errors";
import { interpolate } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { CopyField } from "./copy-field";

/** Order form on the Shopify product page: keys, address to paste in Shopify, orders still to send. */
export function ShopifyFormSettings({ storeId, shopDomain, waiting, origin }: { storeId: string; shopDomain: string | null; waiting: number; origin: string }) {
  const { t } = useI18n();
  const tf = t.stores.form;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<AppErrorCode | null>(null);
  const [missing, setMissing] = useState<string[]>([]);
  const [domain, setDomain] = useState(shopDomain ?? "");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");

  return (
    <details className="rounded-md ring-1 ring-border">
      <summary className="flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2 font-medium">
        {tf.title}
        <Badge tone={shopDomain ? "success" : "neutral"}>{shopDomain ? tf.connected : tf.notConnected}</Badge>
        {waiting ? <Badge tone="warning">{interpolate(tf.waiting, { count: waiting })}</Badge> : null}
      </summary>
      <div className="flex flex-col gap-3 border-t border-border p-3">
        {error ? <FormAlert>{t.errors[error]}</FormAlert> : null}
        {missing.length ? <FormAlert>{interpolate(tf.missing, { scopes: missing.join(", ") })}</FormAlert> : null}
        <p className="text-muted-foreground">{tf.description}</p>
        <ol className="list-inside list-decimal space-y-1">
          {tf.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <span className="font-medium">{tf.proxyUrl}</span>
        <CopyField value={`${origin}/api/webhooks/shopify-form/${storeId}`} label={t.shipping.copy} />
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            startTransition(async () => {
              setError(null);
              setMissing([]);
              const result = await connectShopifyForm({ storeId, shopDomain: domain, clientId, clientSecret });
              if (result.error) return setError(result.error);
              if (result.missing) return setMissing(result.missing);
              setClientId("");
              setClientSecret("");
              router.refresh();
            });
          }}
        >
          <label className="flex flex-col gap-1">
            <span className="font-medium">{tf.shopDomain}</span>
            <Input dir="ltr" value={domain} required maxLength={200} placeholder="xxxx.myshopify.com" onChange={(e) => setDomain(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-medium">Client ID</span>
            <Input dir="ltr" value={clientId} required maxLength={200} autoComplete="off" onChange={(e) => setClientId(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-medium">Client secret</span>
            <Input dir="ltr" type="password" value={clientSecret} required maxLength={200} autoComplete="off" onChange={(e) => setClientSecret(e.target.value)} />
            <span className="text-xs text-muted-foreground">{tf.secretHint}</span>
          </label>
          <Button type="submit" className="self-start" disabled={pending}>
            {tf.save}
          </Button>
        </form>
        {waiting ? (
          <Button
            variant="secondary"
            className="self-start"
            disabled={pending}
            onClick={() =>
              startTransition(async () => {
                setError(null);
                const result = await resendToShopify(storeId);
                if (result.error) return setError(result.error);
                if (!result.sent) setError("SHOPIFY_UNAVAILABLE");
                router.refresh();
              })
            }
          >
            {tf.resend}
          </Button>
        ) : null}
      </div>
    </details>
  );
}
