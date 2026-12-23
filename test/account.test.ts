import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { describe, expect, it, vi } from "vitest";
import { buildAccountReport, listPublicRepos, parseGithubUser, runAccountScan, type AccountOptions } from "../src/account.ts";
import * as agents from "../src/agents.ts";
import { auditSources } from "../src/auditor.ts";
import { auditCode, fixAndReview } from "../src/crews.ts";
import { loadConfig } from "../src/config.ts";
import { execOk } from "../src/exec.ts";
import { RunLog } from "../src/log.ts";
import * as target from "../src/target.ts";
import { makeRepo } from "./git-repo.ts";
import { makeItem, tempDir } from "./helpers.ts";

const api = (name: string, extra: object = {}) => ({ name, private: false, fork: false, archived: false, ...extra });
const commitAll = (repo: string) => execOk('git -c user.name=t -c user.email=t@t commit -qam next', repo);

/** Local repos stand in for GitHub: a copy is "cloned" so the real one is never cleaned up. */
function stubClone() {
  return vi.spyOn(target, "resolveScanTarget").mockImplementation(async (_config, source) => {
    const dir = join(tempDir(), "clone");
    await execOk(`git clone -q "${source}" "${dir}"`, tempDir());
    return { repo: dir, label: source };
  });
}

function setup(repos: { name: string; url: string }[], extra: Partial<AccountOptions> = {}): AccountOptions {
  const config = loadConfig({}, tempDir());
  return { config, user: "someone", endAt: new Date(Date.now() + 3_600_000), useModel: false, includeForks: false, once: true, fresh: false, log: new RunLog(config.logsDir, config.tzOffset), list: async () => ({ repos, skipped: [{ name: "a-fork", reason: "fork" }] }), ...extra };
}

describe("listing an account's repos", () => {
  it("accepts a name or profile URL and nothing else", () => {
    expect(parseGithubUser("https://github.com/some-one/")).toBe("some-one");
    expect(parseGithubUser("@some-one")).toBe("some-one");
    expect(() => parseGithubUser("a/b")).toThrow(/not a GitHub username/);
    expect(() => parseGithubUser("a?x=1")).toThrow(/not a GitHub username/);
  });

  it("reads every page and leaves out private, forked and archived repos", async () => {
    const first = Array.from({ length: 100 }, (_, index) => api(`r${index}`));
    const second = [api("last"), api("f", { fork: true }), api("old", { archived: true }), api("p", { private: true }), api("..")];
    const fetcher = vi.fn(async (url: unknown) => Response.json(String(url).endsWith("page=1") ? first : second)) as unknown as typeof fetch;
    const { repos, skipped } = await listPublicRepos("someone", false, fetcher);
    expect(repos).toHaveLength(101);
    expect(repos.at(-1)).toEqual({ name: "last", url: "https://github.com/someone/last" });
    expect(skipped).toEqual([{ name: "f", reason: "fork" }, { name: "old", reason: "archived" }]);
    expect((await listPublicRepos("someone", true, fetcher)).repos).toHaveLength(102);
  });

  it("explains an unknown user", async () => {
    await expect(listPublicRepos("nobody", false, (async () => new Response("{}", { status: 404 })) as typeof fetch)).rejects.toThrow(/no user "nobody"/);
  });
});

describe("account scan", () => {
  it("scans each repo, survives a broken one, and rescans only what changed after a restart", async () => {
    const clone = stubClone();
    try {
      const bad = await makeRepo({ "a.js": "eval(input);\n" });
      const clean = await makeRepo({ "b.js": "ok();\n" });
      const missing = join(tempDir(), "gone");
      const options = setup([{ name: "clean", url: clean }, { name: "missing", url: missing }, { name: "bad", url: bad }]);
      const state = await runAccountScan(options);
      expect(state.repos.bad.result).toMatchObject({ counts: { high: 1, medium: 0, low: 0 }, topFindings: ["Dynamic code execution in a.js:1"] });
      expect(state.repos.clean.result?.counts.high).toBe(0);
      expect(state.repos.missing).toMatchObject({ failures: 1, result: undefined });
      expect(clone).toHaveBeenCalledTimes(2);
      const report = readFileSync(options.config.accountReportPath, "utf8");
      expect(report.indexOf("[bad]")).toBeLessThan(report.indexOf("[clean]"));
      expect(report).toMatch(/Could not be scanned[\s\S]*missing[\s\S]*Skipped[\s\S]*a-fork \(fork\)/);
      expect(existsSync(join(options.config.accountReportsDir, "bad.md"))).toBe(true);

      // As a kill would leave it: not finished. One repo gets a new commit before the restart.
      const statePath = join(options.config.stateDir, "account-scan.json");
      writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, "utf8")), finishedAt: undefined }));
      writeFileSync(join(bad, "a.js"), "JSON.parse(input);\n");
      await commitAll(bad);
      const resumed = await runAccountScan(options);
      expect(clone).toHaveBeenCalledTimes(3);
      expect(resumed).toMatchObject({ restarts: 1, endAt: state.endAt });
      expect(resumed.repos.bad.result?.counts.high).toBe(0);
    } finally {
      clone.mockRestore();
    }
  });

  it("stops at a daily limit, scans the rest without the model, and reviews later", async () => {
    const clone = stubClone();
    const provider = vi.spyOn(agents, "createModelProvider");
    try {
      let blocked = true;
      const respond = vi.fn(() => {
        if (blocked) throw Object.assign(new Error("429 Quota exceeded: requests per day limit"), { status: 429 });
        return JSON.stringify({ findings: [] });
      });
      provider.mockImplementation(() => functionModel({ id: "test:quota", respond }));
      const repos = [{ name: "one", url: await makeRepo({ "a.js": "ok();\n" }) }, { name: "two", url: await makeRepo({ "b.js": "ok();\n" }) }];
      const clock = { now: Date.now() };
      const seen: number[] = [];
      const options = setup(repos, { useModel: true, once: false, endAt: new Date(clock.now + 5_400_000), now: () => new Date(clock.now), sleep: async (ms) => {
        seen.push(respond.mock.calls.length);
        if (seen.length === 1) expect(readFileSync(options.config.accountReportPath, "utf8")).toContain("Model review unfinished");
        if (seen.length === 2) blocked = false;
        clock.now += ms;
      } });
      const state = await runAccountScan(options);
      expect(seen).toEqual([1, 2, 4]); // one refused call per pass, then both reviewed
      expect(state.repos.one.result).toMatchObject({ filesReviewed: 1 });
      expect(state.repos.two.result).toMatchObject({ filesReviewed: 1 });
      expect(state.repos.two.result?.reviewPending).toBeUndefined();
    } finally {
      provider.mockRestore();
      clone.mockRestore();
    }
  });

  it("refuses to start when the daily limit is already used up", async () => {
    const used = functionModel({ id: "test:used", respond: () => { throw Object.assign(new Error("free-models-per-day exceeded"), { status: 429 }); } });
    await expect(agents.preflightModel(used)).rejects.toThrow(/daily request limit/);
  });

  it("keeps checking until the end time", async () => {
    let clock = Date.now();
    const list = vi.fn(async () => ({ repos: [], skipped: [] }));
    const state = await runAccountScan(setup([], { once: false, list, endAt: new Date(clock + 3_600_000), now: () => new Date(clock), sleep: async (ms) => { clock += ms; } }));
    expect(list).toHaveBeenCalledTimes(2);
    expect(state.finishedAt).toBeDefined();
  });

  it("fails at once when the account cannot be listed", async () => {
    await expect(runAccountScan(setup([], { list: async () => { throw new Error("no user"); } }))).rejects.toThrow("no user");
  });

  it("stops calling the model at the call limit and says which files were left", async () => {
    const respond = vi.fn(() => JSON.stringify({ findings: [] }));
    const files = ["a.js", "b.js", "c.js"].map((path) => ({ path, text: "work();\n".repeat(2_000) }));
    const onCall = vi.fn();
    const result = await auditSources({ app: agents.createCrewApp(functionModel({ id: "test:cap", respond })), files, known: [], maxFiles: 9, maxCalls: 1, onCall, at: "t", log: new RunLog(tempDir(), "+05:30") });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(onCall).toHaveBeenCalledTimes(1);
    expect([...result.reviewed, ...result.notReviewed].sort()).toEqual(["a.js", "b.js", "c.js"]);
    expect(result.notReviewed.length).toBeGreaterThan(0);
  });

  it("stops after one call when the provider is out of credits", async () => {
    const respond = vi.fn(() => { throw Object.assign(new Error("This request requires more credits"), { status: 402 }); });
    const files = ["a.js", "b.js", "c.js"].map((path) => ({ path, text: "work();\n".repeat(2_000) }));
    const result = await auditSources({ app: agents.createCrewApp(functionModel({ id: "test:broke", respond })), files, known: [], maxFiles: 9, at: "t", log: new RunLog(tempDir(), "+05:30") });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ reviewed: [] });
    expect(new Set(result.notReviewed)).toEqual(new Set(["a.js", "b.js", "c.js"]));
  });

  it("sends long source to the Auditor and the Fixer whole and unchanged", async () => {
    const source = Array.from({ length: 1_500 }, (_, index) => `${index + 1}| run("{sources1}", {id}, '\\n');`).join("\n");
    let prompt = "";
    const app = agents.createCrewApp(functionModel({ id: "test:long", respond: (request) => {
      if (request.agent.id !== "reviewer") prompt = String(request.messages.findLast((message) => message.role === "user")?.content);
      if (request.agent.id === "auditor") return JSON.stringify({ findings: [] });
      return JSON.stringify(request.agent.id === "fixer" ? { edits: [], summary: "none" } : { decision: "reject", risk: "low", reason: "none" });
    } }));
    expect(source.length).toBeGreaterThan(24_000);
    await auditCode(app, source, []);
    expect(prompt).toContain(source);
    prompt = "";
    await fixAndReview(app, makeItem(), source, async () => ({ ok: true, linesChanged: 0, testOutput: "" }));
    expect(prompt).toContain(source);
  });

  it("reports an empty account plainly", () => {
    expect(buildAccountReport({ user: "x", startedAt: "t", endAt: "t", modelCalls: 0, passes: 0, restarts: 0, repos: {}, skipped: [] }, "t")).toContain("**0 repo(s) scanned:**");
  });
});
