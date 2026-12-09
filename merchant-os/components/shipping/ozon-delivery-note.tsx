"use client";

import { ExternalLink, FileText } from "lucide-react";
import { useState, useTransition } from "react";
import { ozonDeliveryNote } from "@/app/(app)/shipping/actions";
import { FormAlert } from "@/components/auth/form-alert";
import { Button } from "@/components/ui/button";
import type { AppErrorCode } from "@/lib/data/errors";
import { interpolate } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";

type Links = { note: string; labelsA4: string; labels10x10: string };

/** Ozon parcels waiting to be handed over: one delivery note, then its PDFs (note and labels). */
export function OzonDeliveryNote({ count }: { count: number }) {
  const { t } = useI18n();
  const ts = t.shipping;
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<{ code: AppErrorCode; detail?: string } | null>(null);
  const [done, setDone] = useState<{ ref: string; links: Links } | null>(null);

  return (
    <div className="flex flex-col gap-3 rounded-md bg-surface-muted p-3 text-sm">
      <p className="font-medium">Ozon Express</p>
      {error ? (
        <FormAlert>
          {t.errors[error.code]}
          {error.detail ? ` (${error.detail})` : ""}
        </FormAlert>
      ) : null}
      {done ? (
        <div className="flex flex-col gap-2">
          <p>{interpolate(ts.ozonNoteReady, { ref: done.ref })}</p>
          <div className="flex flex-wrap gap-2">
            {(
              [
                [done.links.note, ts.ozonNotePdf],
                [done.links.labels10x10, ts.ozonLabels10],
                [done.links.labelsA4, ts.labelA4]
              ] as const
            ).map(([href, label]) => (
              <a key={href} href={href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-9 items-center gap-1.5 rounded-md px-3 ring-1 ring-border hover:bg-surface-hover">
                <ExternalLink className="size-4" aria-hidden /> {label}
              </a>
            ))}
          </div>
        </div>
      ) : (
        <>
          <p className="text-muted-foreground">{ts.ozonNoteHint}</p>
          <div>
            <Button
              size="sm"
              disabled={pending || count === 0}
              onClick={() =>
                startTransition(async () => {
                  setError(null);
                  const result = await ozonDeliveryNote();
                  if (result.error || !result.data) {
                    setError({ code: result.error ?? "UNKNOWN", detail: result.detail });
                    return;
                  }
                  setDone({ ref: result.data.ref, links: result.data.links });
                })
              }
            >
              <FileText /> {pending ? t.common.loading : interpolate(ts.ozonNoteCreate, { count })}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
