import { existsSync, readFileSync } from "node:fs";
import { parseTap } from "../scan/tests.ts";
import type { WorkItem } from "../types.ts";
import { safePath } from "./patch.ts";

const MAX_SOURCE_CHARS = 6_000;
const MAX_FILES = 3;
const SOURCE_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".py", ".go", ".rb"];
const SOURCE_ROOTS = ["src/", "lib/", "test/", "tests/"];
const TOKEN_SEPARATORS = /[\s'"()[\]<>,]+/;

/**
 * Source paths named in free text such as a stack trace, made repo-relative: `C:\repo\src\a.js:5:3`
 * becomes `src/a.js`. Plain string work, no backtracking regexes.
 */
export function pathsInText(text: string): string[] {
  const paths: string[] = [];
  for (const token of text.split(TOKEN_SEPARATORS)) {
    const slashed = token.replaceAll("\\", "/").replace(/^file:\/+/, "");
    const withoutPosition = slashed.replace(/(:\d+)+$/, "");
    if (!SOURCE_EXTENSIONS.some((extension) => withoutPosition.endsWith(extension))) continue;
    const rootAt = Math.min(...SOURCE_ROOTS.map((root) => withoutPosition.indexOf(`/${root}`)).filter((index) => index !== -1));
    paths.push(Number.isFinite(rootAt) ? withoutPosition.slice(rootAt + 1) : withoutPosition);
  }
  return paths;
}

/** The item's file plus any repo files named in its detail (stack traces), as fenced blocks. */
export function readSources(repo: string, item: WorkItem): string {
  const candidates = new Set<string>();
  if (item.file) candidates.add(item.file);
  for (const path of pathsInText(item.detail)) candidates.add(path);
  const blocks: string[] = [];
  for (const file of candidates) {
    if (blocks.length >= MAX_FILES) break;
    try {
      const path = safePath(repo, file);
      if (!existsSync(path)) continue;
      const text = readFileSync(path, "utf8");
      blocks.push(`--- ${file} ---\n${text.length > MAX_SOURCE_CHARS ? `${text.slice(0, MAX_SOURCE_CHARS)}\n…(truncated)` : text}`);
    } catch {
      // A path outside the repo or an unreadable file is just not shown.
    }
  }
  return blocks.length > 0 ? blocks.join("\n\n") : "(no source files could be located for this item)";
}

export interface TestJudgement {
  readonly ok: boolean;
  readonly reason: string;
}

/**
 * Did a patched run pass? With TAP output: no test may fail except ones already known to fail or be
 * flaky, and a failing-test item's own test must now pass. Without TAP: the exit code must be 0.
 */
export function judgeTests(item: WorkItem, code: number, output: string, knownBad: ReadonlySet<string>): TestJudgement {
  const cases = parseTap(output);
  if (cases.length === 0) return code === 0 ? { ok: true, reason: "test command passed" } : { ok: false, reason: `test command exited ${code}` };
  const failing = cases.filter((test) => !test.ok).map((test) => test.name);
  if (item.kind === "failing-test" && item.rule && failing.includes(item.rule)) return { ok: false, reason: `"${item.rule}" still fails` };
  const fresh = failing.filter((name) => !knownBad.has(name) || name === item.rule);
  if (fresh.length > 0) return { ok: false, reason: `newly failing: ${fresh.join(", ")}` };
  return { ok: true, reason: `${cases.length - failing.length}/${cases.length} tests pass; no new failures` };
}
