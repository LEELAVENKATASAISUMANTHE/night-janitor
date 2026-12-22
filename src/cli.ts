import { existsSync } from "node:fs";
import { join } from "node:path";
import { preflightModel } from "./agents.ts";
import { loadConfig, localIso, nextEndTime, type Config } from "./config.ts";
import { createContext, type JanitorContext } from "./context.ts";
import { processItem } from "./durable/item-epoch.ts";
import { createWorkQueue } from "./durable/queue.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import { NightStateStore, type NightState } from "./night-state.ts";
import { runNight } from "./night.ts";
import { writeMorningReport } from "./report.ts";
import { errorMessage } from "./retry.ts";
import { resolveTarget, setupDemoTarget } from "./target.ts";

type Command = "start" | "resume" | "report" | "setup-demo";

if (existsSync(".env")) process.loadEnvFile(".env");

function newNight(config: Config, repo: string, now: Date): NightState {
  const minutes = Number(process.env.NIGHT_DURATION_MIN);
  const end = Number.isFinite(minutes) && minutes > 0 ? new Date(now.getTime() + minutes * 60_000) : nextEndTime(config.endAt, config.tzOffset, now);
  return { nightId: `night-${localIso(now, config.tzOffset).slice(0, 16).replace(":", "")}`, startedAt: now.toISOString(), endAt: end.toISOString(), repo, model: config.model, scans: 0, restarts: 0 };
}

async function runNightCommand(ctx: JanitorContext, command: "start" | "resume", ownsClone: boolean): Promise<void> {
  const { config, log } = ctx;
  log.write({ agent: "Night", status: "preflight", message: await preflightModel(ctx.provider, config.maxOutputTokens) });
  const lockPath = join(config.stateDir, "night.lock");
  const lock = acquireLock(lockPath);
  const states = new NightStateStore(config.stateDir);
  let night = states.load();
  const fresh = process.argv.includes("--fresh");
  if (command === "resume" && (!night || night.finishedAt)) {
    releaseLock(lockPath);
    throw new Error("There is no unfinished night to resume. Use `npm start`.");
  }
  if (!night || night.finishedAt || fresh) {
    night = states.save(newNight(config, ctx.repo, ctx.now()));
    log.write({ agent: "Night", status: "night-started", message: `${night.nightId}: until ${localIso(new Date(night.endAt), config.tzOffset)}, model ${config.model}, repo ${ctx.repo}` });
  } else {
    night = states.update({ restarts: night.restarts + 1 });
    const why = lock.recoveredFromCrash ? `previous process (pid ${lock.previousPid}) died mid-run` : "restarted";
    log.write({ agent: "Night", status: "resumed", message: `${night.nightId}: ${why}; continuing from checkpoints until ${localIso(new Date(night.endAt), config.tzOffset)}` });
  }

  const queue = createWorkQueue(config.stateDir, async (itemId) => {
    const result = await processItem(ctx, itemId);
    return { itemId: result.itemId, outcome: result.outcome, replayedSteps: result.replayedSteps, skipped: result.skipped };
  });
  const orphans = await queue.recoverOrphans();
  if (orphans > 0) log.write({ agent: "Worker", status: "recovered", message: `${orphans} run(s) left running by the killed process were re-queued and resumed` });

  await runNight({ ctx, queue, state: states, pullUpdates: ownsClone });
  await writeMorningReport(ctx, states.load() ?? night);
  releaseLock(lockPath);
}

async function main(command: Command): Promise<void> {
  const config = loadConfig();
  if (command === "setup-demo") {
    console.log(`Sample target ready at ${await setupDemoTarget(config)}`);
    return;
  }
  const { repo, ownsClone } = await resolveTarget(config);
  const ctx = createContext(config, repo);
  if (command === "report") {
    const night = new NightStateStore(config.stateDir).load();
    if (!night) throw new Error("No night has run yet: nothing to report.");
    await writeMorningReport(ctx, night);
    console.log(`Wrote ${config.reportPath}`);
    return;
  }
  await runNightCommand(ctx, command, ownsClone);
}

const command = process.argv[2] as Command;
if (!["start", "resume", "report", "setup-demo"].includes(command)) {
  console.error("usage: node src/cli.ts start [--fresh] | resume | report | setup-demo");
  process.exit(2);
}
main(command).catch((error: unknown) => {
  console.error(`night-janitor: ${errorMessage(error)}`);
  process.exit(1);
});
