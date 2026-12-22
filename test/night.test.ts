import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createContext } from "../src/context.ts";
import { processItem } from "../src/durable/item-epoch.ts";
import { MAX_DRIVES, createWorkQueue } from "../src/durable/queue.ts";
import { RunLog } from "../src/log.ts";
import { NightStateStore } from "../src/night-state.ts";
import { redriveInterrupted, runNight, scanCycle } from "../src/night.ts";
import type { WorkItem } from "../src/types.ts";
import { makeItem } from "./helpers.ts";
import { EQEQ_ITEM, makeHarness } from "./target-fixture.ts";

const TODO_ITEM: WorkItem = makeItem({ id: "todo-0000000001", kind: "todo", title: "TODO in src/math.js:1", rule: "TODO", severity: "low", fixable: false });
const FLAKY_ITEM: WorkItem = makeItem({ id: "flaky-test-00001", kind: "flaky-test", title: "Flaky test: cache", severity: "medium", fixable: true });

async function nightHarness() {
  const harness = await makeHarness();
  let now = Date.parse("2026-12-22T17:00:00Z"); // 22:30 IST
  const ctx = createContext(harness.config, harness.repo, { now: () => new Date(now), log: new RunLog(harness.config.logsDir, "+05:30", { now: () => new Date(now) }), stepDelayMs: 0 });
  const queue = createWorkQueue(harness.config.stateDir, async (itemId) => ({ outcome: (await processItem(ctx, itemId)).outcome }));
  const state = new NightStateStore(harness.config.stateDir);
  state.save({ nightId: "n1", startedAt: new Date(now).toISOString(), endAt: new Date(now + 2 * 3_600_000).toISOString(), repo: harness.repo, model: "offline:janitor", scans: 0, restarts: 0 });
  const advance = async (ms: number) => { now += ms; };
  return { ...harness, ctx, queue, state, advance };
}

const logText = (dir: string) => readdirSync(dir).map((file) => readFileSync(join(dir, file), "utf8")).join("");

describe("night loop", () => {
  it("scans on an interval, fixes, hands off, backs off when idle and stops at the end time", async () => {
    const { ctx, queue, state, advance, config } = await nightHarness();
    const scan = async () => [EQEQ_ITEM, TODO_ITEM, FLAKY_ITEM];
    await runNight({ ctx, queue, state, scan, sleep: advance });

    expect(ctx.ledger.get(EQEQ_ITEM.id)?.outcome).toBe("fixed");
    expect(ctx.ledger.get(TODO_ITEM.id)?.outcome).toBe("needs-human");
    // The Scout's triage can never make a flaky test auto-fixable.
    expect(ctx.ledger.get(FLAKY_ITEM.id)?.outcome).toBe("needs-human");
    const night = state.load();
    expect(night?.scans).toBe(4); // every 30 minutes across 2 hours
    expect(night?.finishedAt).toBeDefined();

    const log = logText(config.logsDir);
    expect(log).toContain("| Scout    | item=- | scan-finished | 3 finding(s), 3 new, 1 queued");
    expect(log).toContain("| scan-finished | 3 finding(s), 0 new, 0 queued");
    expect(log).toMatch(/idle \| queue empty; next check in 60s/);
    expect(log).toMatch(/idle \| queue empty; next check in 120s/);
    expect(log).toContain("| Night    | item=- | night-complete |");
  });

  it("retries a failed item once with a new attempt", async () => {
    const { ctx, queue, state } = await nightHarness();
    ctx.ledger.discover(EQEQ_ITEM, ctx.stamp());
    ctx.ledger.record(EQEQ_ITEM, "failed", { reason: "model was down" }, ctx.stamp());
    await scanCycle({ ctx, queue, state, scan: async () => [] });
    expect(ctx.ledger.get(EQEQ_ITEM.id)).toMatchObject({ outcome: "discovered", attempt: 2 });
    expect((await queue.counts()).queued).toBe(1);
    expect(ctx.ledger.retry(EQEQ_ITEM.id, ctx.stamp())).toBe(false);
  });
});

describe("big repos", () => {
  it("takes only the most severe new findings per scan and the rest later", async () => {
    const { ctx, queue, state, config } = await nightHarness();
    const capped = { ...ctx, config: { ...config, maxNewItemsPerScan: 2 } };
    const items = [TODO_ITEM, EQEQ_ITEM, FLAKY_ITEM];
    await scanCycle({ ctx: capped, queue, state, scan: async () => items });
    expect(ctx.ledger.all().map((entry) => entry.item.id).sort((a, b) => a.localeCompare(b))).toEqual([FLAKY_ITEM.id, EQEQ_ITEM.id].sort((a, b) => a.localeCompare(b)));
    expect(logText(config.logsDir)).toContain("3 new finding(s); taking the 2 most severe now");
    await scanCycle({ ctx: capped, queue, state, scan: async () => items });
    expect(ctx.ledger.get(TODO_ITEM.id)?.outcome).toBe("needs-human");
  });
});

describe("re-driving interrupted runs", () => {
  it("continues an open item whose run failed under a new run id, up to a limit", async () => {
    const { ctx, queue, state } = await nightHarness();
    ctx.ledger.discover(EQEQ_ITEM, ctx.stamp());
    await queue.enqueue(EQEQ_ITEM);
    for (let drive = 1; drive <= MAX_DRIVES; drive++) {
      const [run] = await queue.controller.store.list("queued");
      await queue.controller.fail(run.id, "Durable tool step x is started; its external effect is indeterminate, so Omega will not execute it again.");
      expect(await redriveInterrupted({ ctx, queue, state })).toBe(drive < MAX_DRIVES ? 1 : 0);
    }
    expect((await queue.controller.store.list()).length).toBe(MAX_DRIVES);
  });

  it("leaves finished items alone", async () => {
    const { ctx, queue, state } = await nightHarness();
    ctx.ledger.discover(EQEQ_ITEM, ctx.stamp());
    await queue.enqueue(EQEQ_ITEM);
    const [run] = await queue.controller.store.list("queued");
    await queue.controller.fail(run.id, "boom");
    ctx.ledger.record(EQEQ_ITEM, "fixed", {}, ctx.stamp());
    expect(await redriveInterrupted({ ctx, queue, state })).toBe(0);
  });
});
