import { localIso } from "./config.ts";
import type { JanitorContext } from "./context.ts";
import { triageItems } from "./crews.ts";
import type { WorkQueue } from "./durable/queue.ts";
import { exec } from "./exec.ts";
import type { NightStateStore } from "./night-state.ts";
import { errorMessage, sleep as realSleep } from "./retry.ts";
import { scanRepo } from "./scan/index.ts";
import { SEVERITY_ORDER, type WorkItem } from "./types.ts";

const TRIAGE_BATCH = 25;
const IDLE_START_MS = 60_000;

const NOT_FIXABLE_REASON: Record<string, string> = {
  "flaky-test": "Flaky tests need investigation (timing, shared state, randomness), not a blind patch.",
  "outdated-dep": "Dependency bumps change the lockfile; review the changelog and upgrade deliberately.",
  "vulnerable-dep": "Upgrading a vulnerable dependency changes the lockfile; review the advisory and upgrade deliberately.",
  security: "Security findings need a human to confirm the risk and choose the fix.",
  todo: "A TODO/FIXME describes intended work; a human should decide whether to do it.",
  "failing-test": "The Scout judged this failure too broad for a small, safe overnight patch.",
  lint: "The Scout judged this lint finding not safely auto-fixable."
};

export interface NightDeps {
  readonly ctx: JanitorContext;
  readonly queue: WorkQueue;
  readonly state: NightStateStore;
  readonly scan?: typeof scanRepo;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pullUpdates?: boolean;
}

const bySeverity = (a: WorkItem, b: WorkItem) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];

async function triageInBatches(ctx: JanitorContext, items: WorkItem[]): Promise<WorkItem[]> {
  const triaged: WorkItem[] = [];
  for (let start = 0; start < items.length; start += TRIAGE_BATCH) {
    const batch = items.slice(start, start + TRIAGE_BATCH);
    try {
      triaged.push(...(await triageItems(ctx.app, batch, ctx.retry)));
    } catch (error) {
      ctx.log.write({ agent: "Scout", status: "triage-fallback", message: `using scanner severities: ${errorMessage(error)}` });
      triaged.push(...batch);
    }
  }
  return triaged;
}

/** One Scout pass: scan, triage what is new, queue the fixable items, hand the rest to a human. */
export async function scanCycle(deps: NightDeps): Promise<number> {
  const { ctx, queue, state } = deps;
  ctx.log.write({ agent: "Scout", status: "scan-started", message: ctx.repo });
  if (deps.pullUpdates) await exec("git pull --ff-only -q", ctx.repo, 120_000);
  const found = await (deps.scan ?? scanRepo)({ repo: ctx.repo, testCmd: ctx.config.testCmd, lintCmd: ctx.config.lintCmd, at: ctx.stamp(), log: ctx.log });
  // On a big repo, take the most severe new findings first; the rest wait for a later scan.
  const unseen = found.filter((item) => ctx.ledger.get(item.id) === undefined).sort(bySeverity);
  const fresh = unseen.slice(0, ctx.config.maxNewItemsPerScan);
  if (unseen.length > fresh.length) ctx.log.write({ agent: "Scout", status: "capped", message: `${unseen.length} new finding(s); taking the ${fresh.length} most severe now, the rest on later scans` });
  const triaged = (await triageInBatches(ctx, fresh)).sort(bySeverity);
  for (const item of triaged) {
    ctx.ledger.discover(item, ctx.stamp());
    if (!item.fixable) {
      ctx.ledger.record(item, "needs-human", { reason: NOT_FIXABLE_REASON[item.kind] }, ctx.stamp());
      ctx.log.write({ agent: "Scout", item: item.id, status: "needs-human", message: `[${item.severity}] ${item.title}` });
    }
  }
  // A failed item gets one more attempt, under a new epoch and run id.
  for (const entry of ctx.ledger.all()) {
    if (ctx.ledger.retry(entry.item.id, ctx.stamp())) ctx.log.write({ agent: "Scout", item: entry.item.id, status: "retrying", message: `previous attempt failed: ${entry.reason ?? "unknown error"}` });
  }
  // Queue every fixable item that has no result yet, including any a crash left un-queued.
  let queued = 0;
  for (const entry of ctx.ledger.all().filter((candidate) => candidate.outcome === "discovered" && candidate.item.fixable)) {
    if (await queue.enqueue(entry.item, entry.attempt ?? 1)) {
      queued++;
      ctx.log.write({ agent: "Scout", item: entry.item.id, status: "queued", message: `[${entry.item.severity}] ${entry.item.title}` });
    }
  }
  const current = state.load();
  state.update({ scans: (current?.scans ?? 0) + 1, lastScanAt: ctx.now().toISOString() });
  ctx.log.write({ agent: "Scout", status: "scan-finished", message: `${found.length} finding(s), ${fresh.length} new, ${queued} queued` });
  return queued;
}

/** Continue items whose run was interrupted under a new run id (their step journal skips finished work). */
export async function redriveInterrupted(deps: NightDeps): Promise<number> {
  const { ctx, queue } = deps;
  const isOpen = (itemId: string) => ctx.ledger.get(itemId)?.outcome === "discovered";
  const redriven = await queue.redrive(isOpen, (itemId) => ctx.ledger.get(itemId)?.item);
  for (const itemId of redriven) {
    ctx.log.write({ agent: "Worker", item: itemId, status: "redrive", message: "interrupted run closed by Omega's tool journal; continuing under a new run id from the item's last checkpoint" });
  }
  return redriven.length;
}

async function heartbeat(deps: NightDeps, endAt: number, startedAt: number): Promise<void> {
  const counts = await deps.queue.counts();
  const now = deps.ctx.now().getTime();
  const hours = (ms: number) => `${(ms / 3_600_000).toFixed(2)}h`;
  deps.ctx.log.write({
    agent: "Night",
    status: "heartbeat",
    message: `up ${hours(now - startedAt)}, ${hours(Math.max(0, endAt - now))} left; queue queued=${counts.queued} running=${counts.running} done=${counts.succeeded} interrupted=${counts.failed}`
  });
}

/**
 * The night loop: re-scan on an interval, drain the queue one item at a time, back off when idle,
 * heartbeat throughout, and stop at the end time. One failing item or scan never stops the night.
 */
export async function runNight(deps: NightDeps): Promise<void> {
  const { ctx, queue, state } = deps;
  const wait = deps.sleep ?? realSleep;
  const night = state.load();
  if (!night) throw new Error("No night has been started.");
  const endAt = Date.parse(night.endAt);
  const startedAt = Date.parse(night.startedAt);
  const timer = setInterval(() => void heartbeat(deps, endAt, startedAt).catch(() => undefined), ctx.config.heartbeatMs);
  let idleMs = IDLE_START_MS;
  try {
    await heartbeat(deps, endAt, startedAt);
    await redriveInterrupted(deps);
    while (ctx.now().getTime() < endAt) {
      const lastScan = Date.parse(state.load()?.lastScanAt ?? "1970-01-01T00:00:00Z");
      const nextScanAt = lastScan + ctx.config.scanIntervalMs;
      if (ctx.now().getTime() >= nextScanAt) {
        await scanCycle(deps).catch((error: unknown) => ctx.log.write({ agent: "Scout", status: "scan-error", message: errorMessage(error) }));
        continue;
      }
      const record = await queue.worker.runOnce().catch((error: unknown) => {
        ctx.log.write({ agent: "Worker", status: "dispatch-error", message: errorMessage(error) });
        return undefined;
      });
      if (record) {
        if (record.status === "failed") await redriveInterrupted(deps);
        idleMs = IDLE_START_MS;
        continue;
      }
      const now = ctx.now().getTime();
      const pause = Math.max(1_000, Math.min(idleMs, nextScanAt - now, endAt - now));
      ctx.log.write({ agent: "Night", status: "idle", message: `queue empty; next check in ${Math.round(pause / 1000)}s (next scan ${localIso(new Date(nextScanAt), ctx.config.tzOffset)})` });
      await wait(pause);
      idleMs = Math.min(idleMs * 2, ctx.config.maxIdleBackoffMs);
    }
  } finally {
    clearInterval(timer);
  }
  state.update({ finishedAt: ctx.now().toISOString() });
  ctx.log.write({ agent: "Night", status: "night-complete", message: `end time ${night.endAt} reached` });
}
