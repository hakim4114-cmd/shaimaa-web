import "server-only";
import { timingSafeEqual } from "node:crypto";
import { webhookTokenPattern } from "./ozon-core";

/** Constant-time comparison of the token in a webhook URL with the stored one. */
export function sameToken(given: string, stored: string | null): boolean {
  if (!stored || !webhookTokenPattern.test(given)) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}
