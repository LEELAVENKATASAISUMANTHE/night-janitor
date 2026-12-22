import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseTap } from "../scan/tests.ts";
import type { WorkItem } from "../types.ts";
import { safePath } from "./patch.ts";

const MAX_SOURCE_CHARS = 6_000;
const MAX_FILES = 4;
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
    const slashed = token.replaceAll("\\", "/").replace(/^file:\/+/, "").replaceAll(/\/{2,}/g, "/");
    const withoutPosition = slashed.replace(/(:\d+)+$/, "");
    if (!SOURCE_EXTENSIONS.some((extension) => withoutPosition.endsWith(extension))) continue;
    const rootAt = Math.min(...SOURCE_ROOTS.map((root) => withoutPosition.indexOf(`/${root}`)).filter((index) => index !== -1));
    paths.push(Number.isFinite(rootAt) ? withoutPosition.slice(rootAt + 1) : withoutPosition);
  }
  return paths;
}

const RELATIVE_IMPORT = /(?:\bfrom|\brequire\(|\bimport\()\s*["'](\.{1,2}\/[^"'\n]+)["']/g;

/** Repo-relative files that `file` imports with a relative specifier (`../src/math.js`). */
export function relativeImports(repo: string, file: string, text: string): string[] {
  const dir = posix.dirname(file.replaceAll("\\", "/"));
  const found: string[] = [];
  for (const match of text.matchAll(RELATIVE_IMPORT)) {
    const base = posix.normalize(posix.join(dir, match[1]));
    const options = [base, ...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`), ...SOURCE_EXTENSIONS.map((extension) => `${base}/index${extension}`)];
    const hit = options.find((option) => !option.startsWith("..") && existsSync(join(repo, option)) && SOURCE_EXTENSIONS.some((extension) => option.endsWith(extension)));
    if (hit) found.push(hit);
  }
  return found;
}

function readRepoFile(repo: string, file: string): string | undefined {
  try {
    const path = safePath(repo, file);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined; // outside the repo or unreadable: just not shown
  }
}

/**
 * What the Fixer gets to see: the item's file, files named in its detail (stack traces), and the
 * files those import, so a failing test comes with the code under test.
 */
export function readSources(repo: string, item: WorkItem): string {
  const direct = [...(item.file ? [item.file] : []), ...pathsInText(item.detail)];
  const contents = new Map<string, string>();
  for (const file of direct) {
    const text = readRepoFile(repo, file);
    if (text !== undefined) contents.set(file, text);
  }
  for (const [file, text] of [...contents]) {
    for (const imported of relativeImports(repo, file, text)) {
      const importedText = contents.has(imported) ? undefined : readRepoFile(repo, imported);
      if (importedText !== undefined) contents.set(imported, importedText);
    }
  }
  const blocks = [...contents].slice(0, MAX_FILES).map(([file, text]) =>
    `--- ${file} ---\n${text.length > MAX_SOURCE_CHARS ? `${text.slice(0, MAX_SOURCE_CHARS)}\n…(truncated)` : text}`);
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
