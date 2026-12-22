import { readFileSync } from "node:fs";
import { relative } from "node:path";
import type { WorkItem } from "../types.ts";
import { itemId } from "./fingerprint.ts";

interface EslintMessage {
  readonly ruleId: string | null;
  readonly severity: number;
  readonly message: string;
  readonly line?: number;
}

interface EslintFile {
  readonly filePath: string;
  readonly messages: readonly EslintMessage[];
}

/** Pull the JSON array out of ESLint output (npx may print notices around it). */
export function parseEslintJson(stdout: string): EslintFile[] {
  const start = stdout.indexOf("[");
  const end = stdout.lastIndexOf("]");
  if (start === -1 || end < start) return [];
  const parsed: unknown = JSON.parse(stdout.slice(start, end + 1));
  return Array.isArray(parsed) ? (parsed as EslintFile[]) : [];
}

function sourceLine(path: string, line: number | undefined): string {
  if (line === undefined) return "";
  try {
    return readFileSync(path, "utf8").split(/\r?\n/)[line - 1]?.trim() ?? "";
  } catch {
    return "";
  }
}

/** ESLint findings as work items, one per message. The id keys on rule + source text, not line number. */
export function lintItems(root: string, files: readonly EslintFile[], at: string): WorkItem[] {
  return files.flatMap((file) => {
    const rel = relative(root, file.filePath).replaceAll("\\", "/");
    return file.messages.map((message): WorkItem => {
      const rule = message.ruleId ?? "parse-error";
      const source = sourceLine(file.filePath, message.line);
      return {
        id: itemId("lint", rel, rule, source || message.message),
        kind: "lint",
        title: `${rule} in ${rel}:${message.line ?? "?"}`,
        detail: `${message.message}${source ? `\nLine: ${source}` : ""}`,
        file: rel,
        line: message.line,
        rule,
        severity: message.severity >= 2 ? "medium" : "low",
        fixable: message.ruleId !== null,
        foundAt: at
      };
    });
  });
}
