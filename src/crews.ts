import { defineCrew, type CrewGuardrailVerdict, type JsonObject, type JsonValue, type OmegaApp } from "@future-agi/omega-core";
import { AGENT_IDS } from "./agents.ts";
import { withRetry, type RetryOptions } from "./retry.ts";
import type { FileEdit, PatchResult, ReviewVerdict, Severity, WorkItem } from "./types.ts";

const SEVERITY = { type: "string", enum: ["high", "medium", "low"] };

const strictObject = (properties: Record<string, JsonObject>): JsonObject => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties
});

const TRIAGE_SCHEMA = strictObject({
  items: { type: "array", items: strictObject({ id: { type: "string" }, severity: SEVERITY, fixable: { type: "boolean" }, note: { type: "string" } }) }
});

const PATCH_SCHEMA = strictObject({
  edits: { type: "array", items: strictObject({ file: { type: "string" }, find: { type: "string" }, replace: { type: "string" } }) },
  summary: { type: "string" }
});

const REVIEW_SCHEMA = strictObject({ decision: { type: "string", enum: ["approve", "reject"] }, risk: SEVERITY, reason: { type: "string" } });

/** Omega rejects any single input string over 8192 characters. */
const MAX_INPUT_STRING = 8_000;

/** Long text as several inputs: put `slots` in the task description and `inputs` in the kickoff. */
export function longInput(name: string, text: string): { slots: string; inputs: Record<string, string> } {
  const parts: string[] = [];
  for (let start = 0; start < text.length || parts.length === 0; start += MAX_INPUT_STRING) parts.push(text.slice(start, start + MAX_INPUT_STRING));
  return { slots: parts.map((_, index) => `{${name}${index}}`).join(""), inputs: Object.fromEntries(parts.map((part, index) => [`${name}${index}`, part])) };
}

/** Kinds no model may mark auto-fixable: flaky tests need investigation, dependency bumps touch lockfiles. */
const NEVER_AUTOFIX = new Set(["flaky-test", "outdated-dep", "todo", "vulnerable-dep", "security"]);

/** Kinds whose severity comes from the scanner: no model may play down a leaked key or an advisory. */
const FIXED_SEVERITY = new Set(["vulnerable-dep", "security"]);

interface Triage {
  readonly id: string;
  readonly severity: Severity;
  readonly fixable: boolean;
  readonly note: string;
}

/** Scout crew: one triage task over the scanners' findings. Model output can only tighten safety rules. */
export async function triageItems(app: OmegaApp, items: readonly WorkItem[], retry?: RetryOptions): Promise<WorkItem[]> {
  if (items.length === 0) return [];
  const crew = defineCrew({
    app,
    tasks: [{
      id: "triage",
      agent: AGENT_IDS.scout,
      description: "Triage these scanner findings:\n<items>{items}</items>",
      expectedOutput: "One entry per input item with id, severity, fixable and a one-line note.",
      outputSchema: TRIAGE_SCHEMA,
      maxRetries: 2
    }]
  });
  const brief = items.map(({ id, kind, title, detail }) => ({ id, kind, title, detail: detail.slice(0, 300) }));
  const result = await withRetry(() => crew.kickoff({ items: brief as unknown as JsonValue }), retry);
  const verdicts = new Map((result.output as unknown as { items: Triage[] }).items.map((entry) => [entry.id, entry]));
  return items.map((item) => {
    const verdict = verdicts.get(item.id);
    if (!verdict) return item;
    return { ...item, severity: FIXED_SEVERITY.has(item.kind) ? item.severity : verdict.severity, fixable: item.fixable && verdict.fixable && !NEVER_AUTOFIX.has(item.kind) };
  });
}

export interface VerifyOutcome {
  readonly ok: boolean;
  readonly linesChanged: number;
  readonly testOutput: string;
  readonly feedback?: string;
}

/** Applies a proposed patch in a scratch worktree, checks policy and runs the tests. */
export type PatchVerifier = (edits: FileEdit[], attempt: number) => Promise<VerifyOutcome>;

export interface FixReviewResult {
  readonly patch: PatchResult;
  readonly review: ReviewVerdict;
  readonly attempts: number;
}

function patchGuardrail(verify: PatchVerifier) {
  return async (output: JsonValue, task: { attempt: number }): Promise<CrewGuardrailVerdict> => {
    const proposal = output as unknown as { edits: FileEdit[]; summary: string };
    if (proposal.edits.length === 0) {
      return { ok: true, output: { ...proposal, linesChanged: 0, testsPassed: false, testOutput: "" } as unknown as JsonValue };
    }
    const outcome = await verify(proposal.edits, task.attempt);
    if (!outcome.ok) return { ok: false, feedback: outcome.feedback ?? "The patch did not pass verification." };
    return { ok: true, output: { ...proposal, linesChanged: outcome.linesChanged, testsPassed: true, testOutput: outcome.testOutput } as unknown as JsonValue };
  };
}

/**
 * Per-item crew: the Fixer proposes edits (its guardrail applies them and runs the tests, sending
 * failures back for another try), then the Reviewer judges the verified patch, received through
 * the task `context`.
 */
export async function fixAndReview(app: OmegaApp, item: WorkItem, sources: string, verify: PatchVerifier, retry?: RetryOptions): Promise<FixReviewResult> {
  const source = longInput("sources", sources);
  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "fix",
        agent: AGENT_IDS.fixer,
        description: `Fix this issue with a minimal patch.\n<item>{item}</item>\nRelevant source files:\n${source.slots}`,
        expectedOutput: "JSON with edits (file, find, replace) and a one-sentence summary.",
        outputSchema: PATCH_SCHEMA,
        guardrail: patchGuardrail(verify),
        guardrailMaxRetries: 2
      },
      {
        id: "review",
        agent: AGENT_IDS.reviewer,
        description: "Review the Fixer's verified patch (in the context data) for this issue:\n<item>{item}</item>",
        expectedOutput: "JSON with decision (approve or reject), risk and a one-sentence reason.",
        outputSchema: REVIEW_SCHEMA,
        context: ["fix"]
      }
    ]
  });
  const brief = { id: item.id, kind: item.kind, title: item.title, detail: item.detail, file: item.file ?? null, line: item.line ?? null, rule: item.rule ?? null };
  const result = await withRetry(() => crew.kickoff({ item: brief, ...source.inputs }), retry);
  const [fix, review] = result.tasks;
  return { patch: fix.output as unknown as PatchResult, review: review.output as unknown as ReviewVerdict, attempts: fix.attempts };
}

const AUDIT_SCHEMA = strictObject({
  findings: {
    type: "array",
    items: strictObject({
      file: { type: "string" }, line: { type: "integer" }, quote: { type: "string" }, title: { type: "string" },
      cwe: { type: "string" }, severity: SEVERITY, explanation: { type: "string" }, fix: { type: "string" }
    })
  }
});

export interface AuditFinding {
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  readonly title: string;
  readonly cwe: string;
  readonly severity: Severity;
  readonly explanation: string;
  readonly fix: string;
}

/** Auditor crew: one security review over a batch of line-numbered source. */
export async function auditCode(app: OmegaApp, sources: string, alreadyReported: readonly string[], retry?: RetryOptions): Promise<AuditFinding[]> {
  const source = longInput("sources", sources);
  const crew = defineCrew({
    app,
    tasks: [{
      id: "audit",
      agent: AGENT_IDS.auditor,
      description: `Review these source files for security vulnerabilities.\nAlready reported, do not repeat: {reported}\n<sources>\n${source.slots}\n</sources>`,
      expectedOutput: "JSON with findings: file, line, quote, title, cwe (like CWE-89), severity, explanation (one or two sentences) and fix (one sentence).",
      outputSchema: AUDIT_SCHEMA,
      maxRetries: 2
    }]
  });
  const result = await withRetry(() => crew.kickoff({ ...source.inputs, reported: alreadyReported.slice(0, 50) }), retry);
  return (result.output as unknown as { findings: AuditFinding[] }).findings;
}

export interface NarrativeInput {
  readonly stats: JsonObject;
  readonly logExcerpt: string;
}

/** Reporter crew: digest the run log, then write the morning summary from that digest (via context). */
export async function writeNarrative(app: OmegaApp, input: NarrativeInput, retry?: RetryOptions): Promise<string> {
  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "digest",
        agent: AGENT_IDS.reporter,
        description: "Summarise this overnight run log in at most 5 bullet points (restarts, long gaps, errors, what kept the crew busy):\n<log>{log}</log>",
        expectedOutput: "Up to 5 short markdown bullet points."
      },
      {
        id: "summary",
        agent: AGENT_IDS.reporter,
        description: "Write the opening of the morning report: 3 to 5 sentences on what the crew found, fixed and left for a human, and anything the reader must look at first. Facts:\n<stats>{stats}</stats>",
        expectedOutput: "One short paragraph of plain prose, then the digest bullets from the context.",
        context: ["digest"]
      }
    ]
  });
  const result = await withRetry(() => crew.kickoff({ stats: input.stats, log: input.logExcerpt }), retry);
  return String(result.output);
}
