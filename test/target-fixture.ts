import { loadConfig, type Config } from "../src/config.ts";
import { createContext, type JanitorContext } from "../src/context.ts";
import { RunLog } from "../src/log.ts";
import type { WorkItem } from "../src/types.ts";
import { makeRepo } from "./git-repo.ts";
import { makeItem, tempDir } from "./helpers.ts";

export const TEST_CMD = "node --test --test-reporter=tap";

/** A tiny target repo with one eqeqeq lint issue and a passing test. */
export async function makeTarget(): Promise<string> {
  return makeRepo({
    "package.json": JSON.stringify({ name: "target", type: "module", scripts: { test: TEST_CMD } }),
    "src/math.js": "export function isOne(a) {\n  return a == 1;\n}\n",
    "test/math.test.js": "import test from 'node:test';\nimport assert from 'node:assert';\nimport { isOne } from '../src/math.js';\ntest('isOne', () => { assert.equal(isOne(1), true); });\n"
  });
}

export const EQEQ_ITEM: WorkItem = makeItem({
  id: "lint-eqeqeq0001",
  title: "eqeqeq in src/math.js:2",
  detail: "Expected '===' and instead saw '=='.\nLine: return a == 1;",
  file: "src/math.js",
  line: 2
});

export interface Harness {
  readonly root: string;
  readonly repo: string;
  readonly config: Config;
  readonly ctx: JanitorContext;
}

export async function makeHarness(): Promise<Harness> {
  const root = tempDir("janitor-root-");
  const repo = await makeTarget();
  const config = loadConfig({ OMEGA_MODEL: "offline:janitor", TARGET_TEST_CMD: TEST_CMD }, root);
  const ctx = createContext(config, repo, { log: new RunLog(config.logsDir, config.tzOffset), stepDelayMs: 0 });
  return { root, repo, config, ctx };
}
