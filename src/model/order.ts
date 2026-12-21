import { generateKeyBetween } from "fractional-indexing";

/** Order key placed after `key` (and before `next`, if given). */
export function orderAbove(key: string | null | undefined, next: string | null | undefined = null): string {
  return generateKeyBetween(key ?? null, next ?? null);
}

/** Order key above every given key (top of the paint order). */
export function orderTop(keys: Iterable<string> = []): string {
  let max: string | null = null;
  for (const k of keys) if (max === null || k > max) max = k;
  return generateKeyBetween(max, null);
}
