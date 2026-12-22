import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { processItem } from "../src/durable/item-epoch.ts";
import { createWorkQueue } from "../src/durable/queue.ts";
import { execOk } from "../src/exec.ts";
import { branchFor } from "../src/work/git.ts";
import { makeItem } from "./helpers.ts";
import { EQEQ_ITEM, makeHarness } from "./target-fixture.ts";

const CHILD = fileURLToPath(new URL("./fixtures/process-item-child.ts", import.meta.url));

function readLog(logsDir: string): string {
  return readdirSync(logsDir).map((file) => readFileSync(join(logsDir, file), "utf8")).join("");
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 45_000): Promise<void> {
  for (const started = Date.now(); !check(); ) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("work item epoch", () => {
  it("fixes a lint item on its own branch and records it once", async () => {
    const { ctx, repo } = await makeHarness();
    ctx.ledger.discover(EQEQ_ITEM, ctx.stamp());
    const result = await processItem(ctx, EQEQ_ITEM.id);
    expect(result).toMatchObject({ outcome: "fixed", skipped: false });
    const branch = branchFor(EQEQ_ITEM.id);
    expect(await execOk(`git show ${branch}:src/math.js`, repo)).toContain("a === 1");
    expect(await execOk("git show main:src/math.js", repo)).toContain("a == 1");
    expect(ctx.ledger.get(EQEQ_ITEM.id)).toMatchObject({ outcome: "fixed", branch, linesChanged: 2 });

    // Running it again does nothing: the item is finished.
    expect(await processItem(ctx, EQEQ_ITEM.id)).toMatchObject({ outcome: "fixed", skipped: true });
    expect(ctx.ledger.all()).toHaveLength(1);
  });

  it("hands an item the offline fixer cannot fix to a human", async () => {
    const { ctx } = await makeHarness();
    const item = makeItem({ id: "lint-other00001", rule: "no-console", detail: "Unexpected console.\nLine: console.log(x)" });
    ctx.ledger.discover(item, ctx.stamp());
    expect(await processItem(ctx, item.id)).toMatchObject({ outcome: "needs-human" });
    expect(ctx.ledger.get(item.id)?.reason).toMatch(/Offline mode only fixes/);
  });

  it("records a broken item as failed without throwing", async () => {
    const { ctx } = await makeHarness();
    const item = makeItem({ id: "lint-badfile0001", file: "src/missing.js", detail: "x\nLine: a == 1" });
    ctx.ledger.discover(item, ctx.stamp());
    expect((await processItem(ctx, item.id)).outcome).toMatch(/failed|needs-human/);
    expect(await processItem(ctx, "lint-not-in-ledger")).toMatchObject({ outcome: "failed", skipped: true });
  });

  it("survives a kill mid-step: finished steps replay, the branch is made once", async () => {
    const { ctx, root, repo, config } = await makeHarness();
    ctx.ledger.discover(EQEQ_ITEM, ctx.stamp());

    const child = spawn(process.execPath, [CHILD, root, repo, EQEQ_ITEM.id, "1500"], { stdio: "ignore" });
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    await waitFor(() => readLog(config.logsDir).includes("step branch"), "the child to reach the branch step");
    child.kill("SIGKILL"); // pull the plug while the branch step is in flight
    await exited;
    expect(ctx.ledger.get(EQEQ_ITEM.id)?.outcome).toBe("discovered");

    const resumed = await processItem(ctx, EQEQ_ITEM.id);
    expect(resumed.outcome).toBe("fixed");
    expect(resumed.replayedSteps).toEqual(["fix-and-review"]);

    const log = readLog(config.logsDir);
    expect(count(log, "| Fixer    | item=lint-eqeqeq0001 | started |")).toBe(1); // the crew did not run twice
    expect(log).toContain("| resumed | checkpoint found: done=[fix-and-review] interrupted=[branch]");
    expect(await execOk(`git rev-list --count ${branchFor(EQEQ_ITEM.id)}`, repo)).toBe("2");
    expect(ctx.ledger.all()).toHaveLength(1);
  });
});

describe("durable work queue", () => {
  it("queues each item once and drains it through the worker", async () => {
    const { ctx } = await makeHarness();
    ctx.ledger.discover(EQEQ_ITEM, ctx.stamp());
    const seen: string[] = [];
    const queue = createWorkQueue(ctx.config.stateDir, async (itemId) => {
      seen.push(itemId);
      const result = await processItem(ctx, itemId);
      return { itemId, outcome: result.outcome };
    });
    expect(await queue.enqueue(EQEQ_ITEM)).toBe(true);
    expect(await queue.enqueue(EQEQ_ITEM)).toBe(false);
    expect((await queue.counts()).queued).toBe(1);

    const record = await queue.worker.runOnce();
    expect(record?.status).toBe("succeeded");
    expect(record?.output?.content).toContain("fixed");
    expect(await queue.worker.runOnce()).toBeUndefined();
    expect(seen).toEqual([EQEQ_ITEM.id]);
    expect(await queue.recoverOrphans()).toBe(0);
    expect(await queue.counts()).toMatchObject({ queued: 0, succeeded: 1 });
  });
});
