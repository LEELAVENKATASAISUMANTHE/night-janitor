import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunLog } from "../src/log.ts";
import { outdatedItems } from "../src/scan/deps.ts";
import { itemId } from "../src/scan/fingerprint.ts";
import { scanRepo } from "../src/scan/index.ts";
import { lintItems, parseEslintJson } from "../src/scan/lint.ts";
import { classifyTestRuns, parseTap } from "../src/scan/tests.ts";
import { findTodos } from "../src/scan/todos.ts";
import { pathsInText, readSources } from "../src/work/sources.ts";
import { makeItem, tempDir } from "./helpers.ts";
import { makeRepo } from "./git-repo.ts";

const AT = "2026-12-22T22:00:00.000+05:30";

const TAP = (subtractOk: boolean) => `TAP version 13
# Subtest: math
    # Subtest: adds
    ok 1 - adds
      ---
      duration_ms: 0.5
      ...
    # Subtest: subtracts
    ${subtractOk ? "ok" : "not ok"} 2 - subtracts
      ---
      error: 'Expected values to be strictly equal: 2 !== 3'
      ...
    1..2
${subtractOk ? "ok" : "not ok"} 1 - math
  ---
  ...
ok 2 - skipped one # SKIP
1..2`;

describe("fingerprint", () => {
  it("is stable across whitespace and path separators", () => {
    expect(itemId("lint", "src\\a.js", "eqeqeq", "if (a  ==  b)")).toBe(itemId("lint", "src/a.js", "eqeqeq", "if (a == b)"));
    expect(itemId("lint", "a")).toMatch(/^lint-[0-9a-f]{10}$/);
  });
});

describe("tests scanner", () => {
  it("parses leaf results from nested node --test TAP", () => {
    const cases = parseTap(TAP(false));
    expect(cases.map((test) => `${test.name}:${test.ok}`)).toEqual(["adds:true", "subtracts:false"]);
    expect(cases[1].output).toContain("strictly equal");
  });

  it("tells failing from flaky across runs", () => {
    const failing = classifyTestRuns([{ code: 1, output: TAP(false) }, { code: 1, output: TAP(false) }], AT);
    expect(failing).toMatchObject([{ kind: "failing-test", severity: "high", fixable: true, title: "Failing test: subtracts" }]);
    const flaky = classifyTestRuns([{ code: 1, output: TAP(false) }, { code: 0, output: TAP(true) }], AT);
    expect(flaky).toMatchObject([{ kind: "flaky-test", fixable: false }]);
    expect(flaky[0].detail).toContain("Failed 1 of 2 runs");
  });

  it("summarises a failure to its error and location", () => {
    const body = "  ---\n  location: 'C:\\\\repo\\\\test\\\\math.test.js:5:3'\n  error: 'Expected values to be strictly equal'\n  ...";
    const [item] = classifyTestRuns([{ code: 1, output: `not ok 1 - adds\n${body}\n1..1` }], AT);
    expect(item.detail.split("\n")[0]).toBe("Expected values to be strictly equal (at test/math.test.js:5:3)");
    expect(item.rule).toBe("adds");
  });

  it("joins node's multi-line assertion messages", () => {
    const body = "  ---\n  error: |-\n    Expected values to be strictly equal:\n\n    6 !== 4\n\n  code: 'ERR_ASSERTION'\n  ...";
    const [item] = classifyTestRuns([{ code: 1, output: `not ok 1 - average\n${body}` }], AT);
    expect(item.detail.split("\n")[0]).toBe("Expected values to be strictly equal: 6 !== 4");
  });

  it("reports a crashing suite that prints no TAP", () => {
    expect(classifyTestRuns([{ code: 1, output: "SyntaxError: boom" }], AT)).toMatchObject([{ title: "Test suite fails" }]);
    expect(classifyTestRuns([{ code: 0, output: "" }], AT)).toEqual([]);
  });
});

describe("source paths in failure text", () => {
  it("finds repo-relative source paths in stack traces", () => {
    const text = "at isOne (C:\\repo\\src\\math.js:5:3)\n at file:///home/u/repo/test/math.test.js:9 'lib/x.ts' notes.txt plain.js";
    expect(pathsInText(text)).toEqual(["src/math.js", "test/math.test.js", "lib/x.ts", "plain.js"]);
  });

  it("includes the item's file and files from its detail", () => {
    const repo = tempDir();
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
    const sources = readSources(repo, makeItem({ file: undefined, detail: "boom at /ci/build/src/a.js:1:1 and ../../etc/passwd.js" }));
    expect(sources).toContain("--- src/a.js ---\nexport const a = 1;");
    expect(readSources(repo, makeItem({ file: "missing.js", detail: "" }))).toMatch(/no source files/);
  });

  it("brings the code under test along with a failing test", () => {
    const repo = tempDir();
    mkdirSync(join(repo, "src"));
    mkdirSync(join(repo, "test"));
    writeFileSync(join(repo, "src", "math.js"), "export const average = (v) => 0;\n");
    writeFileSync(join(repo, "src", "index.js"), "export * from './math.js';\n");
    writeFileSync(join(repo, "test", "math.test.js"), "import { average } from '../src/math.js';\nimport all from '../src';\nimport x from 'node:test';\n");
    const item = makeItem({ kind: "failing-test", file: undefined, detail: "location: 'C:\\\\ci\\\\test\\\\math.test.js:5:1'" });
    const sources = readSources(repo, item);
    expect(sources).toContain("--- test/math.test.js ---");
    expect(sources).toContain("--- src/math.js ---\nexport const average");
    expect(sources).toContain("--- src/index.js ---");
  });
});

describe("lint scanner", () => {
  it("parses ESLint JSON surrounded by noise and keys ids on source text", () => {
    const dir = tempDir();
    const file = join(dir, "a.js");
    writeFileSync(file, "const a = 1;\nif (a == 1) {}\n");
    const json = JSON.stringify([{ filePath: file, messages: [{ ruleId: "eqeqeq", severity: 2, message: "Use ===", line: 2 }, { ruleId: null, severity: 2, message: "Parse error" }] }]);
    const items = lintItems(dir, parseEslintJson(`npm notice\n${json}\n`), AT);
    expect(items[0]).toMatchObject({ file: "a.js", rule: "eqeqeq", severity: "medium", fixable: true, line: 2 });
    expect(items[0].detail).toContain("Line: if (a == 1) {}");
    expect(items[1]).toMatchObject({ rule: "parse-error", fixable: false });
    expect(parseEslintJson("no json here")).toEqual([]);
  });
});

describe("todo scanner", () => {
  it("finds markers in source files only", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.js"), "// TODO: handle empty input\nconst x = 1; // FIXME broken on leap years\n");
    writeFileSync(join(dir, "image.png"), "TODO");
    const items = findTodos(dir, ["a.js", "image.png", "missing.js"], AT);
    expect(items.map((item) => `${item.rule}:${item.line}:${item.severity}`)).toEqual(["TODO:1:low", "FIXME:2:medium"]);
    expect(items[0].detail).toBe("handle empty input");
  });
});

describe("deps scanner", () => {
  it("flags major bumps as medium and never auto-fixes", () => {
    const items = outdatedItems(JSON.stringify({ left: { current: "1.0.0", wanted: "1.2.0", latest: "1.2.0" }, big: { current: "2.1.0", wanted: "2.1.0", latest: "4.0.0" } }), AT);
    expect(items.map((item) => `${item.title}:${item.severity}:${item.fixable}`)).toEqual(["left 1.0.0 → 1.2.0:low:false", "big 2.1.0 → 4.0.0:medium:false"]);
    expect(outdatedItems("  ", AT)).toEqual([]);
  });
});

describe("scanRepo", () => {
  it("runs every scanner and survives one that breaks", async () => {
    const repo = await makeRepo({ "a.js": "// TODO: tidy\n", "package.json": "{}" });
    const logDir = tempDir();
    const items = await scanRepo({ repo, testCmd: "node -e \"process.exit(0)\"", lintCmd: "node -e \"console.log('[oops')\"", testRuns: 1, at: AT, log: new RunLog(logDir, "+05:30") });
    expect(items.map((item) => item.kind)).toEqual(["todo"]);
  });
});
