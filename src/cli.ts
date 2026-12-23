import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseGithubUser, runAccountScan } from "./account.ts";
import { createModelProvider, preflightModel } from "./agents.ts";
import { loadConfig, localIso, nextEndTime, type Config } from "./config.ts";
import { createContext, type JanitorContext } from "./context.ts";
import { processItem } from "./durable/item-epoch.ts";
import { createWorkQueue } from "./durable/queue.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import { NightStateStore, type NightState } from "./night-state.ts";
import { runNight } from "./night.ts";
import { writeMorningReport } from "./report.ts";
import { errorMessage } from "./retry.ts";
import { execFileOk } from "./exec.ts";
import { RunLog } from "./log.ts";
import { scanSecurity, writeSecurityReport } from "./security.ts";
import { resolveScanTarget, resolveTarget, setupDemoTarget } from "./target.ts";

type Command = "start" | "resume" | "report" | "setup-demo" | "scan" | "scan-account";

if (existsSync(".env")) process.loadEnvFile(".env");

function endTime(config: Config, now: Date): Date {
  const minutes = Number(process.env.NIGHT_DURATION_MIN);
  return Number.isFinite(minutes) && minutes > 0 ? new Date(now.getTime() + minutes * 60_000) : nextEndTime(config.endAt, config.tzOffset, now);
}

function newNight(config: Config, repo: string, now: Date): NightState {
  const end = endTime(config, now);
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

/** One-shot security scan of any repository. Separate from the night: no lock, ledger or queue. */
async function runScanCommand(config: Config, args: readonly string[]): Promise<void> {
  const unknown = args.find((arg) => arg.startsWith("-") && arg !== "--static");
  if (unknown) throw new Error(`Unknown option ${unknown}. Usage: npm run scan -- <path or git URL> [--static]`);
  const source = args.find((arg) => !arg.startsWith("-")) ?? config.targetRepo;
  if (!source) throw new Error("Which repository? Usage: npm run scan -- <path or git URL> [--static]");
  const useModel = !args.includes("--static") && !config.model.startsWith("offline:");
  const log = new RunLog(join(config.logsDir, "security"), config.tzOffset, { echo: true });
  const { repo, label } = await resolveScanTarget(config, source);
  const ctx = createContext(useModel ? config : { ...config, model: "offline:janitor" }, repo, { log });
  if (useModel) log.write({ agent: "Auditor", status: "preflight", message: await preflightModel(ctx.provider, config.maxOutputTokens) });
  const scan = await scanSecurity(ctx, { useModel });
  const commit = await execFileOk("git", ["rev-parse", "--short", "HEAD"], repo).then((out) => out.trim(), () => "no commits yet");
  writeSecurityReport(config.securityReportPath, { scan, repoLabel: label, commit, model: useModel ? config.model : undefined, generatedAt: ctx.stamp() });
  const high = scan.items.filter((item) => item.severity === "high").length;
  console.log(`${scan.items.length} finding(s), ${high} high. Wrote ${config.securityReportPath}`);
}

const ACCOUNT_USAGE = "Usage: npm run scan:account -- <GitHub username> [--static] [--once] [--include-forks] [--fresh]";

/** Security scan of every public repo of a GitHub account, until the end time. Run it again after a kill to carry on. */
async function runAccountCommand(config: Config, args: readonly string[]): Promise<void> {
  const flags = args.filter((arg) => arg.startsWith("-"));
  const names = args.filter((arg) => !arg.startsWith("-"));
  const unknown = flags.find((flag) => !["--static", "--once", "--include-forks", "--fresh"].includes(flag));
  if (unknown || names.length !== 1) throw new Error(`${unknown ? `Unknown option ${unknown}. ` : ""}${ACCOUNT_USAGE}`);
  const user = parseGithubUser(names[0]);
  const useModel = !flags.includes("--static") && !config.model.startsWith("offline:");
  const log = new RunLog(join(config.logsDir, "account"), config.tzOffset, { echo: true });
  const lockPath = join(config.stateDir, "account.lock");
  acquireLock(lockPath);
  try {
    if (useModel) log.write({ agent: "Auditor", status: "preflight", message: await preflightModel(createModelProvider(config.model, config.maxOutputTokens), config.maxOutputTokens) });
    await runAccountScan({ config, user, endAt: endTime(config, new Date()), useModel, includeForks: flags.includes("--include-forks"), once: flags.includes("--once"), fresh: flags.includes("--fresh"), log });
  } finally {
    releaseLock(lockPath);
  }
  console.log(`Wrote ${config.accountReportPath}`);
}

async function main(command: Command): Promise<void> {
  const config = loadConfig();
  if (command === "setup-demo") {
    console.log(`Sample target ready at ${await setupDemoTarget(config)}`);
    return;
  }
  if (command === "scan") {
    await runScanCommand(config, process.argv.slice(3));
    return;
  }
  if (command === "scan-account") {
    await runAccountCommand(config, process.argv.slice(3));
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
if (!["start", "resume", "report", "setup-demo", "scan", "scan-account"].includes(command)) {
  console.error("usage: node src/cli.ts start [--fresh] | resume | report | setup-demo | scan <path or git URL> [--static] | scan-account <GitHub username>");
  process.exit(2);
}
main(command).catch((error: unknown) => {
  console.error(`night-janitor: ${errorMessage(error)}`);
  process.exit(1);
});
