import { createHash } from "node:crypto";
import type { ItemKind, WorkItem } from "../types.ts";

/**
 * A stable id for an issue: the same issue found on a later scan (even if its line moved) gets the
 * same id, so it is queued and fixed once.
 */
export function itemId(kind: ItemKind, ...parts: string[]): string {
  const normalized = parts.map((part) => part.replaceAll("\\", "/").replaceAll(/\s+/g, " ").trim());
  return `${kind}-${createHash("sha1").update(normalized.join("|")).digest("hex").slice(0, 10)}`;
}

/** Identical code twice in one file gives the same id; number the repeats so none is lost. */
export function uniqueIds(items: readonly WorkItem[]): WorkItem[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const count = (seen.get(item.id) ?? 0) + 1;
    seen.set(item.id, count);
    return count === 1 ? item : { ...item, id: `${item.id}-${count}` };
  });
}

export function clip(text: string, max = 1_500): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
