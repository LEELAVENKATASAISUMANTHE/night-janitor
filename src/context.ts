import { join } from "node:path";
import { FileOmegaDurableTaskJournalStore, type ModelProvider, type OmegaApp } from "@future-agi/omega-core";
import { createCrewApp, createModelProvider } from "./agents.ts";
import { localIso, type Config } from "./config.ts";
import { RunLog } from "./log.ts";
import type { RetryOptions } from "./retry.ts";
import { Ledger } from "./work/ledger.ts";

/** Everything a step needs, built once per process from the config. */
export interface JanitorContext {
  readonly config: Config;
  readonly repo: string;
  readonly log: RunLog;
  readonly ledger: Ledger;
  readonly app: OmegaApp;
  readonly provider: ModelProvider;
  readonly journal: FileOmegaDurableTaskJournalStore;
  readonly worktreesDir: string;
  readonly retry?: RetryOptions;
  readonly stepDelayMs: number;
  readonly now: () => Date;
  readonly stamp: () => string;
}

export function createContext(config: Config, repo: string, overrides: Partial<JanitorContext> = {}): JanitorContext {
  const now = overrides.now ?? (() => new Date());
  const log = overrides.log ?? new RunLog(config.logsDir, config.tzOffset, { now, echo: true });
  const provider = overrides.provider ?? createModelProvider(config.model, config.maxOutputTokens);
  return {
    config,
    repo,
    log,
    provider,
    ledger: new Ledger(config.stateDir),
    app: overrides.app ?? createCrewApp(provider),
    journal: new FileOmegaDurableTaskJournalStore(join(config.stateDir, "journal.json")),
    worktreesDir: join(config.stateDir, "worktrees"),
    retry: {
      onRetry: (error, attempt, waitMs) => log.write({ agent: "Night", status: "retry", message: `model call failed (attempt ${attempt}), retrying in ${Math.round(waitMs / 1000)}s: ${String(error)}` }),
      ...overrides.retry
    },
    stepDelayMs: overrides.stepDelayMs ?? Number(process.env.DEMO_STEP_DELAY_SEC ?? 0) * 1000,
    now,
    stamp: () => localIso(now(), config.tzOffset)
  };
}
