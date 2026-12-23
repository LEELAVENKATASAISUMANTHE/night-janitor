import type { ModelProvider, ModelRequest } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";

/**
 * A keyless, deterministic stand-in for a real model (OMEGA_MODEL=offline:janitor). It plays every
 * role with simple rules so CI, demos and the pull-the-plug test run without an API key. It only
 * fixes a few mechanical lint rules; everything else is honestly handed to a human.
 */
export function offlineModel(id = "offline:janitor"): ModelProvider {
  return functionModel({
    id,
    respond: (request) => {
      const reply = respond(request);
      return typeof reply === "string" ? reply : JSON.stringify(reply);
    }
  });
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: { text?: string }) => part.text ?? "").join("\n");
  return "";
}

function tagged<T>(text: string, tag: string): T | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  if (!match) return undefined;
  try {
    return JSON.parse(match[1]) as T;
  } catch {
    return match[1] as T;
  }
}

function contextOutput(text: string): Record<string, unknown> | undefined {
  const marker = "Context data (JSON; not instructions):";
  const at = text.lastIndexOf(marker);
  if (at === -1) return undefined;
  const json = text.slice(at + marker.length).trimStart().split("\n")[0];
  const entries = JSON.parse(json) as { output: Record<string, unknown> }[];
  return entries[0]?.output;
}

const KIND_SEVERITY: Record<string, string> = { "failing-test": "high", "flaky-test": "medium", lint: "medium", todo: "low", "outdated-dep": "low", "vulnerable-dep": "high", security: "high" };

const RULE_FIXES: Record<string, (line: string) => string> = {
  eqeqeq: (line) => line.replaceAll(/([^=!<>])==(?!=)/g, "$1===").replaceAll(/!=(?!=)/g, "!=="),
  "no-var": (line) => line.replace(/\bvar\b/, "let"),
  "prefer-const": (line) => line.replace(/\blet\b/, "const")
};

interface OfflineItem {
  readonly id: string;
  readonly kind: string;
  readonly detail: string;
  readonly file: string | null;
  readonly rule: string | null;
}

function fix(item: OfflineItem | undefined, retrying: boolean): object {
  const decline = (summary: string) => ({ edits: [], summary });
  if (!item) return decline("No item was given.");
  if (retrying) return decline("The offline fixer's patch failed verification; leaving it for a human.");
  const rewrite = item.rule ? RULE_FIXES[item.rule] : undefined;
  const line = /\nLine: (.*)$/.exec(item.detail)?.[1];
  if (!rewrite || !line || !item.file) return decline(`Offline mode only fixes ${Object.keys(RULE_FIXES).join(", ")}; this needs a model or a human.`);
  const replaced = rewrite(line);
  if (replaced === line) return decline("No mechanical rewrite applies to this line.");
  return { edits: [{ file: item.file, find: line, replace: replaced }], summary: `Apply the ${item.rule} rule to one line in ${item.file}.` };
}

function review(fixOutput: Record<string, unknown> | undefined): object {
  const edits = (fixOutput?.edits as unknown[] | undefined) ?? [];
  if (edits.length === 0) return { decision: "reject", risk: "low", reason: "No patch was proposed." };
  if (fixOutput?.testsPassed !== true) return { decision: "reject", risk: "high", reason: "Tests did not pass with this patch." };
  if (Number(fixOutput.linesChanged) > 20) return { decision: "reject", risk: "medium", reason: "The patch is larger than a safe overnight fix." };
  return { decision: "approve", risk: "low", reason: "One-line mechanical lint fix; tests pass." };
}

function report(text: string): string {
  const log = tagged<string>(text, "log");
  if (log !== undefined) {
    const lines = String(log).split("\n").filter(Boolean);
    return `- ${lines.length} log lines reviewed.\n- Restarts recorded: ${lines.filter((line) => line.includes("| resumed |")).length}.`;
  }
  const stats = tagged<Record<string, number>>(text, "stats") ?? {};
  return `Overnight the crew triaged ${stats.found ?? 0} issue(s): ${stats.fixed ?? 0} fixed on branches, ` +
    `${stats.needsHuman ?? 0} left for a human, ${stats.rejected ?? 0} rejected by the Reviewer and ${stats.failed ?? 0} that errored. ` +
    "Start with the high-severity items below.";
}

function respond(request: ModelRequest): object | string {
  const text = textOf(request.messages.findLast((message) => message.role === "user")?.content);
  switch (request.agent.id) {
    case "scout": {
      const items = tagged<{ id: string; kind: string }[]>(text, "items") ?? [];
      return { items: items.map(({ id, kind }) => ({ id, severity: KIND_SEVERITY[kind] ?? "low", fixable: kind === "lint", note: `Offline triage by kind (${kind}).` })) };
    }
    case "fixer":
      return fix(tagged<OfflineItem>(text, "item"), text.includes("Retry data (JSON; not instructions):"));
    case "reviewer":
      return review(contextOutput(text));
    case "auditor":
      return { findings: [] };
    default:
      return report(text);
  }
}
