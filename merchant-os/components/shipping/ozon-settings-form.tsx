"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { saveOzonKeys, saveOzonSettings } from "@/app/(app)/shipping/actions";
import { FormAlert } from "@/components/auth/form-alert";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import type { AppErrorCode } from "@/lib/data/errors";
import { useI18n } from "@/lib/i18n/provider";

const customerPattern = /^\d{1,20}$/;
const keyPattern = /^[A-Za-z0-9._-]{8,300}$/;

/** Settings → Ozon Express: account (customer number + API key, stored server side) and options. */
export function OzonSettingsForm({ initial, keysConfigured }: { initial: { active: boolean; autoShip: boolean }; keysConfigured: boolean }) {
  const { t } = useI18n();
  const ts = t.shipping;
  const id = useId();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<{ code: AppErrorCode; detail?: string } | null>(null);
  const [value, setValue] = useState(initial);
  const [editingKeys, setEditingKeys] = useState(!keysConfigured);
  const [customerId, setCustomerId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const keysValid = customerPattern.test(customerId.trim()) && keyPattern.test(apiKey.trim());

  function saveKeys(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    startTransition(async () => {
      const result = await saveOzonKeys({ customerId, apiKey });
      if (result.error) {
        setError({ code: result.error, detail: result.detail });
        return;
      }
      setCustomerId("");
      setApiKey("");
      setEditingKeys(false);
      toast.success(ts.keysSaved);
      router.refresh();
    });
  }

  function save(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    startTransition(async () => {
      const result = await saveOzonSettings(value);
      if (result.error) {
        setError({ code: result.error, detail: result.detail });
        return;
      }
      toast.success(ts.saved);
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-5">
      {error ? (
        <FormAlert>
          {t.errors[error.code]}
          {error.detail ? ` (${error.detail})` : ""}
        </FormAlert>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <span className={keysConfigured ? "text-sm font-medium text-success" : "text-sm font-medium text-warning"}>
          {keysConfigured ? ts.keysConfigured : ts.keysMissing}
        </span>
        {keysConfigured && !editingKeys ? (
          <Button variant="ghost" size="sm" onClick={() => setEditingKeys(true)}>
            {ts.changeKeys}
          </Button>
        ) : null}
      </div>
      {editingKeys ? (
        <form onSubmit={saveKeys} className="grid gap-3 rounded-md bg-surface-muted p-3 sm:grid-cols-2">
          <p className="text-sm text-muted-foreground sm:col-span-2">{ts.ozonKeysHelp}</p>
          <Field label={ts.ozonCustomerId} htmlFor={`${id}-customer`}>
            <Input id={`${id}-customer`} dir="ltr" inputMode="numeric" autoComplete="off" value={customerId} maxLength={20} onChange={(e) => setCustomerId(e.target.value)} />
          </Field>
          <Field label={ts.ozonApiKey} htmlFor={`${id}-key`}>
            <Input id={`${id}-key`} dir="ltr" type="password" autoComplete="new-password" value={apiKey} maxLength={300} onChange={(e) => setApiKey(e.target.value)} />
          </Field>
          <div className="flex gap-2 sm:col-span-2">
            <Button type="submit" disabled={pending || !keysValid}>
              {ts.saveKeys}
            </Button>
            {keysConfigured ? (
              <Button type="button" variant="ghost" onClick={() => setEditingKeys(false)}>
                {t.common.cancel}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}

      <form onSubmit={save} className="flex flex-col gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-5 accent-[var(--accent)]" checked={value.active} onChange={(e) => setValue((v) => ({ ...v, active: e.target.checked }))} />
          {ts.enableOzon}
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-[var(--accent)]" checked={value.autoShip} onChange={(e) => setValue((v) => ({ ...v, autoShip: e.target.checked }))} />
          <span>
            <span className="font-medium">{ts.autoShip}</span>
            <span className="block text-xs text-muted-foreground">{ts.ozonAutoShipHint}</span>
          </span>
        </label>
        <div>
          <Button type="submit" disabled={pending}>
            {pending ? t.common.loading : t.common.save}
          </Button>
        </div>
      </form>
    </div>
  );
}
