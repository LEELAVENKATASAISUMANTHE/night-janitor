export type ItemKind = "failing-test" | "flaky-test" | "lint" | "todo" | "outdated-dep" | "vulnerable-dep" | "security";
export type Severity = "high" | "medium" | "low";

export const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
export const SEVERITY_BADGE: Record<Severity, string> = { high: "🔴 high", medium: "🟠 medium", low: "⚪ low" };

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
  /** For security findings: how it was found, and so how far to trust it. */
  readonly foundBy?: "pattern" | "advisory" | "model";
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
