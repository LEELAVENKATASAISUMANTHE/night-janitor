export type ItemKind = "failing-test" | "flaky-test" | "lint" | "todo" | "outdated-dep";
export type Severity = "high" | "medium" | "low";

/** One thing the Scout found. `id` is a stable fingerprint: the same issue always gets the same id. */
export interface WorkItem {
  readonly id: string;
  readonly kind: ItemKind;
  readonly title: string;
  readonly detail: string;
  readonly file?: string;
  readonly line?: number;
  readonly rule?: string;
  severity: Severity;
  fixable: boolean;
  readonly foundAt: string;
}

export type Outcome = "discovered" | "fixed" | "rejected" | "needs-human" | "failed";

export interface FileEdit {
  readonly file: string;
  readonly find: string;
  readonly replace: string;
}

/** What the Fixer proposes and the guardrail verified. */
export interface PatchResult {
  readonly edits: FileEdit[];
  readonly summary: string;
  readonly linesChanged: number;
  readonly testsPassed: boolean;
  readonly testOutput: string;
}

export interface ReviewVerdict {
  readonly decision: "approve" | "reject";
  readonly risk: Severity;
  readonly reason: string;
}

export interface LedgerEntry {
  readonly item: WorkItem;
  outcome: Outcome;
  reason?: string;
  branch?: string;
  branchUrl?: string;
  patchSummary?: string;
  linesChanged?: number;
  /** 1 for the first try; a failed item is retried once with attempt 2 (its own epoch and run). */
  attempt?: number;
  updatedAt: string;
}
