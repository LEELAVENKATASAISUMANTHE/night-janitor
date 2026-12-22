import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// A deliberately flaky test for the demo: it shares state across runs (a counter in the temp
// directory), so it passes on one run and fails on the next — the classic leaked-state flake.
const counterFile = join(tmpdir(), "tiny-utils-cache-test.counter");

test("cache warms up before the first read", () => {
  const runs = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : 0;
  writeFileSync(counterFile, String(runs + 1));
  assert.equal(runs % 2, 0, "cache was cold: depends on leftover state from a previous run");
});
