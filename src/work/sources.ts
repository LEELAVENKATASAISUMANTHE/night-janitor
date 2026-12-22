import { existsSync, readFileSync } from "node:fs";
import { parseTap } from "../scan/tests.ts";
import type { WorkItem } from "../types.ts";
import { safePath } from "./patch.ts";

const MAX_SOURCE_CHARS = 6_000;
const MAX_FILES = 3;
const PATH_IN_TEXT = /([\w./-]+\.(?:[cm]?[jt]sx?|py|go|rb))(?::\d+)?/g;

/** The item's file plus any repo files named in its detail (stack traces), as fenced blocks. */
export function readSources(repo: string, item: WorkItem): string {
  const candidates = new Set<string>();
  if (item.file) candidates.add(item.file);
  for (const match of item.detail.matchAll(PATH_IN_TEXT)) {
    const rel = match[1].replaceAll("\\", "/").replace(/^.*?\/(?=(src|lib|test|tests)\/)/, "");
    candidates.add(rel);
  }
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
