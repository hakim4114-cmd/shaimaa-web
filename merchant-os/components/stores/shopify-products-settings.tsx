"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { sendProductsNow, setProductSync } from "@/app/(app)/settings/store-actions";
import { FormAlert } from "@/components/auth/form-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { AppErrorCode } from "@/lib/data/errors";
import { interpolate } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";

export type ProductSyncStatus = { sent: number; waiting: number; errors: { name: string; error: string }[] };

/** Products, prices and stock sent to Shopify: on or off, what waits and why. */
export function ShopifyProductsSettings({ storeId, status }: { storeId: string; status: ProductSyncStatus | null }) {
  const { t } = useI18n();
  const tp = t.stores.products;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<AppErrorCode | null>(null);
  const [missing, setMissing] = useState<string[]>([]);

  const run = (action: () => Promise<{ error?: AppErrorCode; missing?: string[] }>) =>
    startTransition(async () => {
      setError(null);
      setMissing([]);
      const result = await action();
      if (result.error) return setError(result.error);
      if (result.missing) return setMissing(result.missing);
      router.refresh();
    });

  return (
    <details className="rounded-md ring-1 ring-border">
      <summary className="flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2 font-medium">
        {tp.title}
        <Badge tone={status ? "success" : "neutral"}>{status ? tp.on : tp.off}</Badge>
        {status?.waiting ? <Badge tone="warning">{interpolate(tp.waiting, { count: status.waiting })}</Badge> : null}
      </summary>
      <div className="flex flex-col gap-3 border-t border-border p-3">
        {error ? <FormAlert>{t.errors[error]}</FormAlert> : null}
        {missing.length ? <FormAlert>{interpolate(t.stores.form.missing, { scopes: missing.join(", ") })}</FormAlert> : null}
        <ul className="list-inside list-disc space-y-1 text-muted-foreground">
          {tp.rules.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
        {status ? <p>{interpolate(tp.sent, { count: status.sent })}</p> : <p className="font-medium text-warning">{tp.before}</p>}
        {status?.errors.map((item) => (
          <FormAlert key={item.name}>
            {item.name}: <bdi>{item.error}</bdi>
          </FormAlert>
        ))}
        <div className="flex flex-wrap gap-2">
          {status ? (
            <Button disabled={pending} onClick={() => run(() => sendProductsNow(storeId))}>
              {tp.sendNow}
            </Button>
          ) : null}
          <Button variant={status ? "secondary" : undefined} disabled={pending} onClick={() => run(() => setProductSync(storeId, !status))}>
            {status ? tp.turnOff : tp.turnOn}
          </Button>
        </div>
      </div>
    </details>
  );
}
