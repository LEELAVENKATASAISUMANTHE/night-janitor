import { exec } from "../exec.ts";
import type { RunLog } from "../log.ts";
import { errorMessage } from "../retry.ts";
import type { WorkItem } from "../types.ts";
import { auditLockfile, npmLockfiles } from "./advisories.ts";
import { outdatedItems } from "./deps.ts";
import { readTrackedFiles } from "./files.ts";
import { lintItems, parseEslintJson } from "./lint.ts";
import { findSecrets } from "./secrets.ts";
import { classifyTestRuns, type TestRun } from "./tests.ts";
import { findTodos } from "./todos.ts";
import { findCodeVulnerabilities } from "./vulns.ts";

export interface ScanOptions {
  readonly repo: string;
  readonly testCmd: string;
  readonly lintCmd: string;
  readonly testRuns?: number;
  readonly at: string;
  readonly log: RunLog;
}

type Scanner = (options: ScanOptions) => Promise<WorkItem[]>;

const SCANNERS: Record<string, Scanner> = {
  todos: async ({ repo, at }) => {
    const listed = await exec("git ls-files", repo);
    return findTodos(repo, listed.stdout.split(/\r?\n/).filter(Boolean), at);
  },
  lint: async ({ repo, lintCmd, at }) => lintItems(repo, parseEslintJson((await exec(lintCmd, repo)).stdout), at),
  tests: async ({ repo, testCmd, testRuns = 3, at }) => {
    const runs: TestRun[] = [];
    for (let run = 0; run < testRuns; run++) {
      const result = await exec(testCmd, repo);
      runs.push({ code: result.code, output: `${result.stdout}\n${result.stderr}` });
    }
    return classifyTestRuns(runs, at);
  },
  deps: async ({ repo, at }) => outdatedItems((await exec("npm outdated --json", repo, 120_000)).stdout, at),
  security: async ({ repo, at }) => {
    const { paths, files } = await readTrackedFiles(repo);
    return [...findSecrets(files, paths, at), ...findCodeVulnerabilities(files, at)];
  },
  advisories: async ({ repo, at }) => {
    const items: WorkItem[] = [];
    for (const lockfile of npmLockfiles(repo, (await readTrackedFiles(repo)).paths)) items.push(...(await auditLockfile(repo, lockfile, at)));
    return items;
  }
};

/** Run every scanner; one that breaks is logged and skipped, never fatal. Duplicate ids collapse. */
export async function scanRepo(options: ScanOptions): Promise<WorkItem[]> {
  const found = new Map<string, WorkItem>();
  for (const [name, scanner] of Object.entries(SCANNERS)) {
    try {
      const items = await scanner(options);
      for (const item of items) found.set(item.id, item);
      options.log.write({ agent: "Scout", status: "scanned", message: `${name}: ${items.length} finding(s)` });
    } catch (error) {
      options.log.write({ agent: "Scout", status: "scanner-error", message: `${name}: ${errorMessage(error)}` });
    }
  }
  return [...found.values()];
}
