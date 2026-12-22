import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkItem } from "../src/types.ts";

export const tempDir = (prefix = "janitor-"): string => mkdtempSync(join(tmpdir(), prefix));

export function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "lint-0000000001",
    kind: "lint",
    title: "eqeqeq in src/math.js:3",
    detail: "Expected '===' and instead saw '=='.",
    file: "src/math.js",
    line: 3,
    rule: "eqeqeq",
    severity: "medium",
    fixable: true,
    foundAt: "2026-12-22T22:00:00.000+05:30",
    ...overrides
  };
}
