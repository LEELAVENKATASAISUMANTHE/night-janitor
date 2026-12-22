import type { WorkItem } from "../types.ts";
import { clip, itemId } from "./fingerprint.ts";

export interface TestCase {
  readonly name: string;
  readonly ok: boolean;
  readonly output: string;
}

const DIRECTIVE = / # (skip|todo)\b/i;
const DIGITS = /^\d+/;

interface ResultLine {
  readonly indent: number;
  readonly ok: boolean;
  readonly name: string;
  readonly skipped: boolean;
}

/** One TAP result line, e.g. `    not ok 2 - subtracts # SKIP`. */
function parseResultLine(line: string): ResultLine | undefined {
  const body = line.trimStart();
  const lower = body.toLowerCase();
  const prefix = ["not ok ", "ok "].find((candidate) => lower.startsWith(candidate));
  if (prefix === undefined) return undefined;
  const afterPrefix = body.slice(prefix.length);
  const number = DIGITS.exec(afterPrefix);
  if (!number) return undefined;
  const rest = afterPrefix.slice(number[0].length);
  const directive = rest.search(DIRECTIVE);
  const name = (directive === -1 ? rest : rest.slice(0, directive)).trim().replace(/^- /, "");
  return { indent: line.length - body.length, ok: prefix === "ok ", name: name.trim(), skipped: directive !== -1 };
}

interface RawCase extends TestCase {
  readonly indent: number;
  readonly parent: boolean;
}

function bodyAfter(lines: readonly string[], index: number, indent: number): string {
  const body: string[] = [];
  for (let next = index + 1; next < lines.length; next++) {
    const result = parseResultLine(lines[next]);
    if (result && result.indent <= indent) break;
    if (lines[next].trimStart().startsWith("# Subtest:")) break;
    body.push(lines[next]);
  }
  return body.join("\n");
}

/** Parse TAP output (node --test, tap, mocha -R tap, …) into leaf test results. */
export function parseTap(output: string): TestCase[] {
  const lines = output.split(/\r?\n/);
  const cases: RawCase[] = [];
  lines.forEach((line, index) => {
    const result = parseResultLine(line);
    if (!result || result.skipped) return;
    // A suite reports after its children: deeper results since the last sibling mean this is a parent.
    let parent = false;
    for (let back = cases.length - 1; back >= 0 && cases[back].indent > result.indent; back--) parent = true;
    cases.push({ name: result.name, ok: result.ok, output: bodyAfter(lines, index, result.indent), indent: result.indent, parent });
  });
  return cases.filter((test) => !test.parent).map(({ name, ok, output: body }) => ({ name, ok, output: body }));
}

const QUOTES = new Set(["'", '"']);

const indentOf = (line: string): number => line.length - line.trimStart().length;
const BLOCK_MARKERS = new Set(["", "|", "|-", ">", ">-"]);

/**
 * The value of a `key: value` entry in a TAP YAML block, unquoted, with its continuation lines
 * (block scalars and multi-line quoted strings, as node --test writes assertion errors) joined.
 */
function yamlField(body: string, key: string): string | undefined {
  const lines = body.split("\n");
  const start = lines.findIndex((text) => text.trimStart().startsWith(`${key}:`));
  if (start === -1) return undefined;
  const parts = [lines[start].trimStart().slice(key.length + 1).trim()];
  const continues = (line: string) => line.trim() === "" || indentOf(line) > indentOf(lines[start]);
  for (let next = start + 1; next < lines.length && continues(lines[next]); next++) parts.push(lines[next].trim());
  const first = BLOCK_MARKERS.has(parts[0]) ? parts.slice(1) : parts;
  let value = first.filter(Boolean).join(" ").trim();
  if (value.length >= 2 && QUOTES.has(value[0]) && value.at(-1) === value[0]) value = value.slice(1, -1);
  return value === "" ? undefined : value;
}

/** The one line a human wants from a TAP failure body: the error message, and where it happened. */
export function failureSummary(body: string): string {
  const message = yamlField(body, "error") ?? body.split("\n").map((line) => line.trim()).find((line) => line && line !== "---") ?? "failed";
  const location = yamlField(body, "location");
  if (!location) return message;
  const parts = location.replaceAll("\\", "/").split("/").filter(Boolean);
  return `${message} (at ${parts.slice(-2).join("/")})`;
}

export interface TestRun {
  readonly code: number;
  readonly output: string;
}

/**
 * Compare several runs of the same suite: a test that fails every time is failing, one that both
 * passes and fails is flaky. A suite that fails without TAP results becomes one "suite fails" item.
 */
export function classifyTestRuns(runs: readonly TestRun[], at: string): WorkItem[] {
  const byName = new Map<string, TestCase[]>();
  for (const run of runs) {
    for (const test of parseTap(run.output)) byName.set(test.name, [...(byName.get(test.name) ?? []), test]);
  }
  const items: WorkItem[] = [];
  for (const [name, results] of byName) {
    const failures = results.filter((test) => !test.ok);
    if (failures.length === 0) continue;
    const flaky = failures.length < results.length;
    items.push({
      id: itemId(flaky ? "flaky-test" : "failing-test", name),
      kind: flaky ? "flaky-test" : "failing-test",
      title: `${flaky ? "Flaky" : "Failing"} test: ${name}`,
      detail: `${flaky ? `Failed ${failures.length} of ${results.length} runs. ` : ""}${failureSummary(failures[0].output)}\n${clip(failures[0].output)}`,
      rule: name,
      severity: flaky ? "medium" : "high",
      fixable: !flaky,
      foundAt: at
    });
  }
  if (items.length === 0 && byName.size === 0 && runs.some((run) => run.code !== 0)) {
    const failed = runs.find((run) => run.code !== 0);
    items.push({
      id: itemId("failing-test", "test suite"),
      kind: "failing-test",
      title: "Test suite fails",
      detail: clip(failed?.output.slice(-3_000) ?? ""),
      severity: "high",
      fixable: true,
      foundAt: at
    });
  }
  return items;
}
