import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localIso, type Config } from "./config.ts";
import { createContext } from "./context.ts";
import { execFileOk } from "./exec.ts";
import { readJson, writeJsonAtomic } from "./json-file.ts";
import type { RunLog } from "./log.ts";
import { errorMessage, sleep as realSleep, withRetry } from "./retry.ts";
import { code, plain, scanSecurity, writeSecurityReport, type SecurityScan } from "./security.ts";
import { resolveScanTarget } from "./target.ts";
import type { Severity } from "./types.ts";

export interface AccountRepo {
  readonly name: string;
  readonly url: string;
}

export interface RepoListing {
  readonly repos: AccountRepo[];
  readonly skipped: { readonly name: string; readonly reason: string }[];
}

interface RepoResult {
  readonly commit: string;
  readonly scannedAt: string;
  readonly counts: Record<Severity, number>;
  readonly topFindings: string[];
  readonly filesScanned: number;
  readonly filesReviewed: number;
  readonly gaps: number;
  /** The provider stopped answering before the review was done; it is tried again on a later pass. */
  readonly reviewPending?: boolean;
}

interface RepoState {
  /** The last complete scan. Kept when a later attempt fails. */
  result?: RepoResult;
  error?: string;
  /** Failed attempts since the last success or new commit. */
  failures: number;
  failedCommit?: string;
}

export interface AccountState {
  readonly user: string;
  readonly startedAt: string;
  readonly endAt: string;
  readonly model?: string;
  modelCalls: number;
  passes: number;
  restarts: number;
  repos: Record<string, RepoState>;
  skipped: RepoListing["skipped"];
  finishedAt?: string;
}

const MAX_FAILURES = 2;
const USER = /^[A-Za-z\d][A-Za-z\d-]{0,38}$/;
const REPO_NAME = /^(?!\.{1,2}$)[\w.-]+$/;

/** A GitHub username, given as such or as a profile URL. */
export function parseGithubUser(value: string): string {
  const user = value.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/^@/, "").replace(/\/$/, "");
  if (!USER.test(user)) throw new Error(`"${value}" is not a GitHub username.`);
  return user;
}

interface ApiRepo {
  readonly name: string;
  readonly private: boolean;
  readonly fork: boolean;
  readonly archived: boolean;
}

/** Every public repo the account owns. No token is sent, so private repos can never be listed. */
export async function listPublicRepos(user: string, includeForks: boolean, fetcher: typeof fetch = fetch): Promise<RepoListing> {
  const listing: RepoListing = { repos: [], skipped: [] };
  for (let page = 1; ; page++) {
    const batch = await withRetry(async () => {
      const response = await fetcher(`https://api.github.com/users/${user}/repos?type=owner&sort=full_name&per_page=100&page=${page}`, {
        headers: { accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(30_000)
      });
      if (response.status === 404) throw new Error(`GitHub has no user "${user}".`);
      if (!response.ok) throw Object.assign(new Error(`GitHub answered ${response.status} when listing repositories${response.status === 403 ? " (rate limit reached; try again within the hour)" : ""}`), { status: response.status });
      return (await response.json()) as ApiRepo[];
    }, { attempts: 3 });
    for (const repo of batch) {
      if (repo.private || !REPO_NAME.test(repo.name)) continue;
      if (repo.fork && !includeForks) listing.skipped.push({ name: repo.name, reason: "fork" });
      else if (repo.archived) listing.skipped.push({ name: repo.name, reason: "archived" });
      else listing.repos.push({ name: repo.name, url: `https://github.com/${user}/${repo.name}` });
    }
    if (batch.length < 100) return listing;
  }
}

/** The commit HEAD points at, or undefined for an empty repo. */
async function remoteHead(url: string, cwd: string): Promise<string | undefined> {
  const out = await execFileOk("git", ["ls-remote", "--", url, "HEAD"], cwd, { timeoutMs: 60_000 });
  return /^[0-9a-f]{40,64}/.exec(out)?.[0];
}

export interface AccountOptions {
  readonly config: Config;
  readonly user: string;
  readonly endAt: Date;
  readonly useModel: boolean;
  readonly includeForks: boolean;
  /** Stop after one pass instead of watching for new commits until the end time. */
  readonly once: boolean;
  readonly fresh: boolean;
  readonly log: RunLog;
  readonly list?: () => Promise<RepoListing>;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
}

const severityCounts = (scan: SecurityScan): Record<Severity, number> => {
  const count = (severity: Severity) => scan.items.filter((item) => item.severity === severity).length;
  return { high: count("high"), medium: count("medium"), low: count("low") };
};

/**
 * Scan every public repo of an account, one at a time, then watch for new commits until the end
 * time. State is saved after each repo, so running the same command after a kill carries on.
 */
export async function runAccountScan(options: AccountOptions): Promise<AccountState> {
  const { config, user, log, useModel } = options;
  const now = options.now ?? (() => new Date());
  const wait = options.sleep ?? realSleep;
  const list = options.list ?? (() => listPublicRepos(user, options.includeForks));
  const stamp = () => localIso(now(), config.tzOffset);
  const statePath = join(config.stateDir, "account-scan.json");
  const model = useModel ? config.model : undefined;

  const saved = readJson<AccountState | undefined>(statePath, undefined);
  const resumable = saved && !options.fresh && !saved.finishedAt && saved.user.toLowerCase() === user.toLowerCase() && saved.model === model && Date.parse(saved.endAt) > now().getTime();
  const state: AccountState = resumable
    ? { ...saved, restarts: saved.restarts + 1 }
    : { user, startedAt: now().toISOString(), endAt: options.endAt.toISOString(), model, modelCalls: 0, passes: 0, restarts: 0, repos: {}, skipped: [] };
  const endAt = Date.parse(state.endAt);
  const save = () => {
    writeJsonAtomic(statePath, state);
    writeFileSync(config.accountReportPath, buildAccountReport(state, stamp()), "utf8");
  };
  save();
  log.write({ agent: "Night", status: resumable ? "resumed" : "account-scan-started", message: `${user}: until ${localIso(new Date(endAt), config.tzOffset)}, ${model ? `model ${model}, up to ${config.maxAuditCalls} review calls` : "no model"}${resumable ? `, ${Object.keys(state.repos).length} repo(s) already handled` : ""}` });

  // Set for the rest of a pass once the provider refuses calls, so other repos do not waste one each.
  let providerStopped = false;

  const scanOne = async (repo: AccountRepo, head: string): Promise<void> => {
    log.write({ agent: "Scout", item: repo.name, status: "repo-started", message: head.slice(0, 8) });
    const { repo: dir, label } = await resolveScanTarget(config, repo.url);
    try {
      const ctx = createContext(model ? config : { ...config, model: "offline:janitor" }, dir, { log, now });
      const callsBefore = state.modelCalls;
      const scan = await scanSecurity(ctx, {
        useModel,
        maxCalls: providerStopped ? 0 : Math.max(0, config.maxAuditCalls - callsBefore),
        // Saved per call, so a kill cannot reset the night's spending limit.
        onCall: () => { state.modelCalls++; writeJsonAtomic(statePath, state); }
      });
      if (scan.reviewStopped) providerStopped = true;
      const reviewPending = useModel && providerStopped;
      const commit = (await execFileOk("git", ["rev-parse", "HEAD"], dir)).trim();
      const previous = state.repos[repo.name]?.result;
      if (reviewPending && previous?.commit === commit && previous.filesReviewed >= scan.filesReviewed) {
        log.write({ agent: "Scout", item: repo.name, status: "repo-kept", message: "the review is still blocked; keeping the earlier, fuller result" });
        return;
      }
      mkdirSync(config.accountReportsDir, { recursive: true });
      writeSecurityReport(join(config.accountReportsDir, `${repo.name}.md`), { scan, repoLabel: label, commit: commit.slice(0, 8), model, generatedAt: stamp() });
      const counts = severityCounts(scan);
      // The repo's own code first: dependency advisories are many and share one fix.
      const own = scan.items.filter((item) => item.kind !== "vulnerable-dep" && item.severity === "high");
      state.repos[repo.name] = { failures: 0, result: { commit, scannedAt: stamp(), counts, topFindings: own.slice(0, 3).map((item) => item.title), filesScanned: scan.filesScanned, filesReviewed: scan.filesReviewed, gaps: scan.gaps.length, ...(reviewPending ? { reviewPending } : {}) } };
      log.write({ agent: "Scout", item: repo.name, status: "repo-done", message: `${counts.high} high, ${counts.medium} medium, ${counts.low} low` });
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // Left for the next clone of this repo, which replaces it.
      }
    }
  };

  const pass = async (): Promise<void> => {
    providerStopped = false;
    const listing = await list();
    state.skipped = [...listing.skipped];
    for (const repo of listing.repos) {
      if (now().getTime() >= endAt) return;
      const known = state.repos[repo.name];
      let head: string | undefined;
      try {
        head = await remoteHead(repo.url, config.root);
        if (!head) {
          state.skipped.push({ name: repo.name, reason: "empty" });
          continue;
        }
        if (known?.result?.commit === head && (!known.result.reviewPending || providerStopped)) continue;
        if (known?.failedCommit === head && known.failures >= MAX_FAILURES) continue;
        await scanOne(repo, head);
      } catch (error) {
        const failures = (known?.failedCommit === head ? known?.failures ?? 0 : 0) + 1;
        state.repos[repo.name] = { result: known?.result, error: errorMessage(error).slice(0, 300), failures, failedCommit: head };
        log.write({ agent: "Scout", item: repo.name, status: "repo-error", message: errorMessage(error) });
      }
      save();
    }
    state.passes++;
    save();
  };

  const beat = () => log.write({ agent: "Night", status: "heartbeat", message: `${Object.values(state.repos).filter((repo) => repo.result).length} repo(s) scanned, ${state.modelCalls} review call(s), ${(Math.max(0, endAt - now().getTime()) / 3_600_000).toFixed(2)}h left` });
  const timer = setInterval(beat, config.heartbeatMs);
  try {
    while (now().getTime() < endAt) {
      try {
        await pass();
      } catch (error) {
        // With nothing scanned yet this is a setup problem (wrong name, no network): say so now.
        if (Object.keys(state.repos).length === 0) throw error;
        log.write({ agent: "Night", status: "pass-error", message: errorMessage(error) });
      }
      if (options.once) break;
      const pause = Math.min(config.scanIntervalMs, endAt - now().getTime());
      if (pause <= 0) break;
      log.write({ agent: "Night", status: "idle", message: `next check for new commits in ${Math.round(pause / 60_000)}m` });
      await wait(pause);
    }
  } finally {
    clearInterval(timer);
  }
  state.finishedAt = now().toISOString();
  save();
  log.write({ agent: "Night", status: "account-scan-complete", message: `${Object.keys(state.repos).length} repo(s), ${state.modelCalls} review call(s)` });
  return state;
}

/** One page for the whole account, worst repo first. */
export function buildAccountReport(state: AccountState, generatedAt: string): string {
  const repos = Object.entries(state.repos);
  const done = repos.flatMap(([name, repo]) => (repo.result ? [{ name, ...repo.result, stale: repo.error !== undefined }] : []));
  done.sort((a, b) => b.topFindings.length - a.topFindings.length || b.counts.high - a.counts.high || b.counts.medium - a.counts.medium || a.name.localeCompare(b.name));
  const failed = repos.filter(([, repo]) => repo.error !== undefined);
  const total = (severity: Severity) => done.reduce((sum, repo) => sum + repo.counts[severity], 0);
  const pending = done.filter((repo) => repo.reviewPending).map((repo) => repo.name);
  const urgent = done.filter((repo) => repo.topFindings.length > 0);
  return [
    "# 🔒 Account security report",
    "",
    `**Account:** ${code(state.user)} · **Status:** ${state.finishedAt ? "finished" : "in progress"} · **Updated:** ${generatedAt}`,
    "",
    `**${done.length} repo(s) scanned:** ${total("high")} high, ${total("medium")} medium, ${total("low")} low. ${state.model ? `${state.modelCalls} review call(s) to ${code(state.model)}` : "No model review"}. Restarts: ${state.restarts}.`,
    "",
    "Findings are leads: confirm each one before acting on it. Repos with serious findings in their own code come first.",
    "",
    ...(pending.length > 0 ? [`⚠️ **Model review unfinished** (the provider stopped accepting calls) for: ${plain(pending.join(", "))}.`, ""] : []),
    "| Repo | High | Medium | Low | Files | Model-reviewed | Not checked |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...done.map((repo) => `| [${plain(repo.name)}](security-reports/${repo.name}.md)${repo.stale ? " (older commit)" : ""} | ${repo.counts.high} | ${repo.counts.medium} | ${repo.counts.low} | ${repo.filesScanned} | ${repo.filesReviewed} | ${repo.gaps} |`),
    "",
    ...(urgent.length > 0 ? ["## Look at these first", "", ...urgent.flatMap((repo) => [`- **${plain(repo.name)}**`, ...repo.topFindings.map((title) => `  - ${plain(title)}`)]), ""] : []),
    ...(failed.length > 0 ? ["## Could not be scanned", "", ...failed.map(([name, repo]) => `- **${plain(name)}**: ${plain((repo.error ?? "").replaceAll(/\s+/g, " "))}`), ""] : []),
    ...(state.skipped.length > 0 ? ["## Skipped", "", ...state.skipped.map(({ name, reason }) => `- ${plain(name)} (${reason})`), ""] : [])
  ].join("\n");
}
