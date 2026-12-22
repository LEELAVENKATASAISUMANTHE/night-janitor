import {
  CrewTaskError,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskStepDefinition
} from "@future-agi/omega-core";
import type { JanitorContext } from "../context.ts";
import { fixAndReview, type PatchVerifier, type VerifyOutcome } from "../crews.ts";
import { exec } from "../exec.ts";
import type { AgentName } from "../log.ts";
import { errorMessage, sleep } from "../retry.ts";
import type { FileEdit, Outcome, PatchResult, ReviewVerdict, WorkItem } from "../types.ts";
import { branchFor, commitToBranch, prepareWorktree, pushBranch, removeWorktree } from "../work/git.ts";
import { PatchError, applyEdits, patchHash } from "../work/patch.ts";
import { checkPolicy } from "../work/policy.ts";
import { judgeTests, readSources } from "../work/sources.ts";

/** The checkpointed steps of one work item, in order. */
export const ITEM_STEPS = ["fix-and-review", "branch", "record"] as const;
export const epochIdFor = (attempt = 1): string => `fix-${attempt}`;
const STEP_LEASE_MS = 60 * 60_000;

type Decision = "approve" | "reject" | "declined";

interface FixStepResult {
  readonly decision: Decision;
  readonly reason: string;
  readonly patch?: PatchResult;
  readonly review?: ReviewVerdict;
}

interface BranchStepResult {
  readonly branch?: string;
  readonly url?: string;
  readonly created?: boolean;
  readonly skipped?: boolean;
}

export const taskIdFor = (itemId: string): string => `item:${itemId}`;

const asJson = (value: object): JsonValue => value as unknown as JsonValue;

/** Names of tests already known to fail or flake: a patch is not blamed for them. */
function knownBadTests(ctx: JanitorContext): Set<string> {
  return new Set(ctx.ledger.all().filter((entry) => entry.item.kind.endsWith("-test") && entry.item.rule).map((entry) => String(entry.item.rule)));
}

/** The Fixer's guardrail: apply the edits in a throwaway worktree, check policy, run the tests. */
function verifierFor(ctx: JanitorContext, item: WorkItem): PatchVerifier {
  return async (edits, attempt): Promise<VerifyOutcome> => {
    const log = (status: string, message: string) => ctx.log.write({ agent: "Fixer", item: item.id, status, message: `attempt ${attempt}: ${message}` });
    const worktree = await prepareWorktree(ctx.repo, ctx.worktreesDir, `${item.id}-verify`, "HEAD");
    try {
      log("patch-proposed", `${edits.length} edit(s) to ${[...new Set(edits.map((edit) => edit.file))].join(", ")}`);
      const linesChanged = applyEdits(worktree, edits);
      const policy = checkPolicy(edits, linesChanged);
      if (!policy.ok) {
        log("policy-blocked", policy.reasons.join("; "));
        return { ok: false, linesChanged, testOutput: "", feedback: `Patch blocked by policy: ${policy.reasons.join("; ")}. Make it smaller.` };
      }
      const run = await exec(ctx.config.testCmd, worktree);
      const output = `${run.stdout}\n${run.stderr}`;
      const verdict = judgeTests(item, run.code, output, knownBadTests(ctx));
      log(verdict.ok ? "tests-passed" : "tests-failed", verdict.reason);
      const tail = output.slice(-2_500);
      return verdict.ok
        ? { ok: true, linesChanged, testOutput: tail }
        : { ok: false, linesChanged, testOutput: tail, feedback: `Tests failed with your patch (${verdict.reason}). Output:\n${tail}` };
    } catch (error) {
      if (!(error instanceof PatchError)) throw error;
      log("patch-invalid", error.message);
      return { ok: false, linesChanged: 0, testOutput: "", feedback: `${error.message} Copy "find" exactly from the file.` };
    } finally {
      await removeWorktree(ctx.repo, worktree);
    }
  };
}

async function fixStep(ctx: JanitorContext, item: WorkItem): Promise<FixStepResult> {
  ctx.log.write({ agent: "Fixer", item: item.id, status: "started", message: item.title });
  try {
    const { patch, review, attempts } = await fixAndReview(ctx.app, item, readSources(ctx.repo, item), verifierFor(ctx, item), ctx.retry);
    if (patch.edits.length === 0) {
      ctx.log.write({ agent: "Fixer", item: item.id, status: "declined", message: patch.summary });
      return { decision: "declined", reason: patch.summary, patch };
    }
    const policy = checkPolicy(patch.edits, patch.linesChanged);
    const approved = review.decision === "approve" && patch.testsPassed && policy.ok;
    const reason = policy.ok ? review.reason : `${review.reason} Policy: ${policy.reasons.join("; ")}`;
    ctx.log.write({ agent: "Reviewer", item: item.id, status: approved ? "approved" : "rejected", message: `risk=${review.risk}; ${reason} (fixer attempts: ${attempts})` });
    return { decision: approved ? "approve" : "reject", reason, patch, review };
  } catch (error) {
    if (error instanceof CrewTaskError && error.code === "guardrail_failed") {
      const reason = "The Fixer could not produce a patch that passes the tests in 3 attempts.";
      ctx.log.write({ agent: "Fixer", item: item.id, status: "gave-up", message: reason });
      return { decision: "declined", reason };
    }
    throw error;
  }
}

async function branchStep(ctx: JanitorContext, item: WorkItem, fix: FixStepResult): Promise<BranchStepResult> {
  if (fix.decision !== "approve" || !fix.patch) return { skipped: true };
  const edits: FileEdit[] = fix.patch.edits;
  const branch = branchFor(item.id);
  const worktree = await prepareWorktree(ctx.repo, ctx.worktreesDir, item.id, "HEAD");
  try {
    applyEdits(worktree, edits);
    const commit = await commitToBranch(ctx.repo, worktree, branch, `fix(${item.kind}): ${item.title}\n\n${fix.patch.summary}`, patchHash(edits));
    const url = ctx.config.pushBranches ? await pushBranch(ctx.repo, branch) : undefined;
    ctx.log.write({ agent: "Worker", item: item.id, status: commit.created ? "branch-created" : "branch-exists", message: `${branch} @ ${commit.commit.slice(0, 8)}${url ? ` ${url}` : ""}` });
    return { branch, url, created: commit.created };
  } finally {
    await removeWorktree(ctx.repo, worktree);
  }
}

function outcomeOf(fix: FixStepResult): Outcome {
  if (fix.decision === "approve") return "fixed";
  return fix.decision === "reject" ? "rejected" : "needs-human";
}

function recordStep(ctx: JanitorContext, item: WorkItem, fix: FixStepResult, branch: BranchStepResult): { outcome: Outcome } {
  const outcome = outcomeOf(fix);
  ctx.ledger.record(item, outcome, {
    reason: fix.reason,
    branch: branch.branch,
    branchUrl: branch.url,
    patchSummary: fix.patch?.summary,
    linesChanged: fix.patch?.linesChanged
  }, ctx.stamp());
  ctx.log.write({ agent: "Worker", item: item.id, status: "done", message: `outcome=${outcome}` });
  return { outcome };
}

function step(ctx: JanitorContext, item: WorkItem, stepId: string, agent: AgentName, handler: (prior: Readonly<Record<string, JsonValue>>) => Promise<object> | object): OmegaDurableTaskStepDefinition {
  return {
    stepId,
    stepKind: "activity",
    input: { itemId: item.id },
    handler: async ({ priorResults }) => {
      if (ctx.stepDelayMs > 0) {
        ctx.log.write({ agent, item: item.id, status: "working", message: `step ${stepId} (demo delay ${ctx.stepDelayMs / 1000}s)` });
        await sleep(ctx.stepDelayMs);
      }
      return { result: asJson(await handler(priorResults)) };
    }
  };
}

export function itemSteps(ctx: JanitorContext, item: WorkItem): OmegaDurableTaskStepDefinition[] {
  const fixOf = (prior: Readonly<Record<string, JsonValue>>) => prior["fix-and-review"] as unknown as FixStepResult;
  return [
    step(ctx, item, "fix-and-review", "Fixer", () => fixStep(ctx, item)),
    step(ctx, item, "branch", "Worker", (prior) => branchStep(ctx, item, fixOf(prior))),
    step(ctx, item, "record", "Worker", (prior) => recordStep(ctx, item, fixOf(prior), prior.branch as unknown as BranchStepResult))
  ];
}

export interface ItemResult {
  readonly itemId: string;
  readonly outcome: Outcome;
  readonly replayedSteps: string[];
  readonly skipped: boolean;
}

/**
 * Process one work item as a journaled epoch. Steps that already succeeded (before a crash) are
 * replayed from the journal, not re-run; a step that was mid-flight when the process died is
 * taken over and re-run, which is safe because every step is idempotent. Never throws: a broken
 * item is recorded as failed and the night goes on.
 */
export async function processItem(ctx: JanitorContext, itemId: string): Promise<ItemResult> {
  const entry = ctx.ledger.get(itemId);
  if (!entry) {
    ctx.log.write({ agent: "Worker", item: itemId, status: "unknown-item", message: "not in the ledger; skipping" });
    return { itemId, outcome: "failed", replayedSteps: [], skipped: true };
  }
  if (ctx.ledger.isFinished(itemId)) {
    ctx.log.write({ agent: "Worker", item: itemId, status: "skip-finished", message: `already ${entry.outcome}` });
    return { itemId, outcome: entry.outcome, replayedSteps: [], skipped: true };
  }
  const taskId = taskIdFor(itemId);
  const epochId = epochIdFor(entry.attempt);
  try {
    // Only one night runner holds the lock, so a started step belongs to a process that is gone.
    const plan = await planOmegaDurableTaskRecovery({ taskId, epochId, journal: ctx.journal, expectedStepIds: [...ITEM_STEPS], staleAfterMs: 0 });
    if (plan.completedStepIds.length > 0 || plan.unsafeStartedStepIds.length > 0) {
      ctx.log.write({ agent: "Worker", item: itemId, status: "resumed", message: `checkpoint found: done=[${plan.completedStepIds.join(",")}] interrupted=[${plan.unsafeStartedStepIds.join(",")}]` });
    }
    const receipt = await runOmegaDurableTaskEpoch({
      taskId,
      epochId,
      journal: ctx.journal,
      steps: itemSteps(ctx, entry.item),
      takeOverStepIds: plan.unsafeStartedStepIds,
      claimLeaseMs: STEP_LEASE_MS
    });
    const replayedSteps = receipt.steps.filter((receiptStep) => receiptStep.replayed).map((receiptStep) => receiptStep.stepId);
    if (replayedSteps.length > 0) ctx.log.write({ agent: "Worker", item: itemId, status: "replayed", message: `skipped finished step(s): ${replayedSteps.join(", ")}` });
    if (receipt.status === "failed") throw new Error(receipt.steps.find((receiptStep) => receiptStep.status === "failed")?.error ?? receipt.summary);
    return { itemId, outcome: ctx.ledger.get(itemId)?.outcome ?? "failed", replayedSteps, skipped: false };
  } catch (error) {
    const reason = errorMessage(error);
    ctx.ledger.record(entry.item, "failed", { reason }, ctx.stamp());
    ctx.log.write({ agent: "Worker", item: itemId, status: "failed", message: reason });
    return { itemId, outcome: "failed", replayedSteps: [], skipped: false };
  }
}
