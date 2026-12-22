import { join } from "node:path";
import { readJson, writeJsonAtomic } from "../json-file.ts";
import type { LedgerEntry, Outcome, WorkItem } from "../types.ts";

interface LedgerFile {
  readonly version: 1;
  entries: Record<string, LedgerEntry>;
}

export const MAX_ATTEMPTS = 2;

const FINAL: ReadonlySet<Outcome> = new Set(["fixed", "rejected", "needs-human", "failed"]);

/**
 * The night's results, keyed by item id. Every write is an upsert, so recording the same item twice
 * leaves one entry, and the morning report (built from here) can never list an item twice.
 */
export class Ledger {
  readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, "ledger.json");
  }

  private load(): LedgerFile {
    return readJson<LedgerFile>(this.path, { version: 1, entries: {} });
  }

  get(id: string): LedgerEntry | undefined {
    return this.load().entries[id];
  }

  all(): LedgerEntry[] {
    return Object.values(this.load().entries);
  }

  /** Remember a newly found item. Returns false (and changes nothing) when it is already known. */
  discover(item: WorkItem, at: string): boolean {
    const file = this.load();
    if (file.entries[item.id] !== undefined) return false;
    file.entries[item.id] = { item, outcome: "discovered", updatedAt: at };
    writeJsonAtomic(this.path, file);
    return true;
  }

  /** Record the final outcome for an item (idempotent: the same call twice yields the same entry). */
  record(item: WorkItem, outcome: Outcome, details: Partial<Omit<LedgerEntry, "item" | "outcome" | "updatedAt">>, at: string): LedgerEntry {
    const file = this.load();
    const entry: LedgerEntry = { ...file.entries[item.id], ...details, item, outcome, updatedAt: at };
    file.entries[item.id] = entry;
    writeJsonAtomic(this.path, file);
    return entry;
  }

  /** Give a failed item one more attempt. Returns false when it did not fail or has no attempts left. */
  retry(id: string, at: string, maxAttempts = MAX_ATTEMPTS): boolean {
    const file = this.load();
    const entry = file.entries[id];
    const attempt = entry?.attempt ?? 1;
    if (entry?.outcome !== "failed" || attempt >= maxAttempts) return false;
    file.entries[id] = { ...entry, outcome: "discovered", attempt: attempt + 1, updatedAt: at };
    writeJsonAtomic(this.path, file);
    return true;
  }

  isFinished(id: string): boolean {
    const entry = this.get(id);
    return entry !== undefined && FINAL.has(entry.outcome);
  }
}
