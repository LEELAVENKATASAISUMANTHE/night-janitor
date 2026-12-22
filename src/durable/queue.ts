import { join } from "node:path";
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  tool,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStatus,
  type ModelRequest
} from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import type { WorkItem } from "../types.ts";

export const DISPATCH_MODEL_ID = "janitor-dispatch";
export const PROCESS_TOOL = "process_work_item";

/** The durable run's agent: it hands its item to the crew via one tool call. */
export const ITEM_AGENT: AgentSpec = {
  id: "janitor-item",
  name: "Night Janitor item runner",
  instructions: `Process the work item named in the input by calling ${PROCESS_TOOL} once, then report its outcome.`,
  model: DISPATCH_MODEL_ID,
  tools: [PROCESS_TOOL]
};

export type ItemHandler = (itemId: string) => Promise<Record<string, string | number | boolean | string[]>>;

const ITEM_IN_INPUT = /item=(\S+)/;

/**
 * A deterministic dispatcher, not an LLM: the first turn calls the tool with the item id from the
 * run's input, the second turn returns the tool's result. The LLM agents run inside the tool.
 */
function dispatcherModel() {
  return functionModel({
    id: DISPATCH_MODEL_ID,
    respond: (request: ModelRequest) => {
      const toolReply = request.messages.findLast((message) => message.role === "tool");
      if (toolReply) return { content: typeof toolReply.content === "string" ? toolReply.content : JSON.stringify(toolReply.content) };
      const input = request.messages.findLast((message) => message.role === "user")?.content;
      const itemId = ITEM_IN_INPUT.exec(typeof input === "string" ? input : JSON.stringify(input))?.[1] ?? "";
      return { content: "", toolCalls: [{ id: `call_${itemId}`, name: PROCESS_TOOL, arguments: { itemId } }] };
    }
  });
}

export interface WorkQueue {
  readonly controller: DurableRunController;
  readonly worker: DurableRunWorker;
  /** Queue an item's attempt once. Returns false when a run for that attempt already exists (any status). */
  enqueue(item: WorkItem, attempt?: number): Promise<boolean>;
  /** Re-queue runs a killed process left `running`, and run them now. */
  recoverOrphans(): Promise<number>;
  /**
   * A run interrupted mid-tool-call is failed closed by Omega's runtime journal on recovery ("its
   * external effect is indeterminate"). As Omega's durability docs prescribe, continue such an item
   * under a new run id: its own step journal replays finished steps, so no work is redone.
   */
  redrive(isOpen: (itemId: string) => boolean, itemOf: (itemId: string) => WorkItem | undefined): Promise<string[]>;
  counts(): Promise<Record<DurableRunStatus, number>>;
}

export const RECOVER_STALE_AFTER_MS = 10 * 60_000;
/** How many runs one item attempt may get when its runs keep getting interrupted. */
export const MAX_DRIVES = 5;

const runKey = (record: DurableRunRecord): string =>
  `${record.metadata?.itemId}#${record.metadata?.attempt ?? 1}#${record.metadata?.drive ?? 1}`;

export function createWorkQueue(stateDir: string, handler: ItemHandler, workerId = `night-${process.pid}`): WorkQueue {
  const tools = new ToolRegistry();
  tools.register(tool({
    name: PROCESS_TOOL,
    description: "Run the Fixer and Reviewer crew on one work item, checkpointing each step.",
    inputSchema: { itemId: "string" },
    execute: async ({ itemId }: { itemId: string }) => handler(itemId)
  }));
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(dispatcherModel()), maxTurns: 2 });
  const controller = new DurableRunController({ runtime, store: new FileDurableRunStore(join(stateDir, "runs.json")), trace: new InMemoryTraceSink() });
  const worker = new DurableRunWorker({ controller, workerId, idleTimeoutMs: 0, pollIntervalMs: 50, recoverStaleAfterMs: RECOVER_STALE_AFTER_MS });

  const submit = (item: WorkItem, attempt: number, drive: number) =>
    controller.submitIfAbsent(
      ITEM_AGENT,
      { input: `Process work item item=${item.id} attempt=${attempt} drive=${drive}` },
      (records) => records.some((record) => runKey(record) === `${item.id}#${attempt}#${drive}`),
      { metadata: { itemId: item.id, attempt, drive, kind: item.kind, severity: item.severity }, reason: drive === 1 ? `Scout found: ${item.title}` : `Re-drive ${drive} after an interrupted run` }
    );

  return {
    controller,
    worker,
    async enqueue(item, attempt = 1) {
      return (await submit(item, attempt, 1)) !== undefined;
    },
    async recoverOrphans() {
      const orphans = await controller.store.list("running");
      for (const _ of orphans) await controller.dispatchNext({ workerId, recoverStaleAfterMs: 1 });
      return orphans.length;
    },
    async redrive(isOpen, itemOf) {
      const records = await controller.store.list();
      const latest = new Map<string, DurableRunRecord>();
      for (const record of records) {
        const key = `${record.metadata?.itemId}#${record.metadata?.attempt ?? 1}`;
        const current = latest.get(key);
        if (!current || Number(record.metadata?.drive ?? 1) > Number(current.metadata?.drive ?? 1)) latest.set(key, record);
      }
      const redriven: string[] = [];
      for (const record of latest.values()) {
        const itemId = String(record.metadata?.itemId ?? "");
        const drive = Number(record.metadata?.drive ?? 1);
        const item = itemOf(itemId);
        if (record.status !== "failed" || !isOpen(itemId) || !item || drive >= MAX_DRIVES) continue;
        if (await submit(item, Number(record.metadata?.attempt ?? 1), drive + 1)) redriven.push(itemId);
      }
      return redriven;
    },
    async counts() {
      const counts: Record<DurableRunStatus, number> = { queued: 0, running: 0, paused: 0, waiting_for_input: 0, succeeded: 0, failed: 0, cancelled: 0 };
      for (const record of await controller.store.list()) counts[record.status]++;
      return counts;
    }
  };
}
