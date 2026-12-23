import type { WorkItem } from "../types.ts";
import type { SourceFile } from "./files.ts";
import { clip, itemId, uniqueIds } from "./fingerprint.ts";

interface SecretRule {
  readonly rule: string;
  readonly name: string;
  readonly pattern: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
  { rule: "aws-access-key", name: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { rule: "github-token", name: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g },
  { rule: "slack-token", name: "Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{16,}/g },
  { rule: "stripe-key", name: "Stripe live key", pattern: /\b[sr]k_live_[A-Za-z0-9]{16,}/g },
  { rule: "llm-api-key", name: "LLM provider API key", pattern: /\bsk-[A-Za-z0-9_-]{24,}/g },
  { rule: "google-api-key", name: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { rule: "npm-token", name: "npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g }
];

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
// The body is only key-like characters, so a stray header cannot hide the code that follows it.
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\w+/=\\\s:,"'-]*/g;
const ASSIGNED = /((?:password|passwd|secret|api_?key|access_?token|auth_?token|private_?key)["']?\s{0,4}[:=]\s{0,4}["'])([^"'\s]{10,})(?=["'])/gi;
const PLACEHOLDER = /example|change_?me|placeholder|your|dummy|xxx|\*\*\*|\$\{|\{\{|^<|process\.env|^(.)\1+$/i;
const ENV_FILE = /(^|\/)\.env(\.[\w-]+)*$/;
const ENV_TEMPLATE = /\.(example|sample|template|dist|defaults?)$/i;

const mask = (secret: string): string => `${secret.slice(0, 4)}…[redacted]`;

/** Hide every recognised secret, keeping line numbers intact. Run on all text before it is logged, reported or sent to a model. */
export function redactSecrets(text: string): string {
  let safe = text.replace(PRIVATE_KEY_BLOCK, (block) => `[redacted private key]${"\n".repeat(block.split("\n").length - 1)}`);
  for (const { pattern } of SECRET_RULES) safe = safe.replace(pattern, mask);
  return safe.replace(ASSIGNED, (whole, prefix: string, value: string) => (PLACEHOLDER.test(value) ? whole : `${prefix}…[redacted]`));
}

/** Credentials committed to the repo. The secret itself never appears in an item. */
export function findSecrets(files: readonly SourceFile[], paths: readonly string[], at: string): WorkItem[] {
  const items: WorkItem[] = paths
    .filter((path) => ENV_FILE.test(path) && !ENV_TEMPLATE.test(path))
    .map((path): WorkItem => ({
      id: itemId("security", path, "committed-env-file"),
      kind: "security",
      title: `Environment file committed: ${path}`,
      detail: "Environment files usually hold credentials.\nFix: remove it from git, add it to .gitignore and rotate anything it contained.",
      file: path,
      rule: "committed-env-file",
      severity: "high",
      fixable: false,
      foundAt: at,
      foundBy: "pattern"
    }));
  for (const { path, text } of files) {
    const safeLines = redactSecrets(text).split("\n");
    text.split("\n").forEach((line, index) => {
      const hits = SECRET_RULES.filter(({ pattern }) => line.search(pattern) !== -1).map(({ rule, name }) => ({ rule, name, severity: "high" as const }));
      if (PRIVATE_KEY.test(line)) hits.push({ rule: "private-key", name: "Private key", severity: "high" });
      const assigned = hits.length === 0 && [...line.matchAll(ASSIGNED)].some((match) => !PLACEHOLDER.test(match[2]));
      for (const hit of assigned ? [{ rule: "hardcoded-credential", name: "Possible hardcoded credential", severity: "medium" as const }] : hits) {
        const shown = clip(safeLines[index].trim(), 200);
        items.push({
          id: itemId("security", path, hit.rule, shown),
          kind: "security",
          title: `${hit.name} in ${path}:${index + 1}`,
          detail: `A credential appears to be committed to the repository.\nLine: ${shown}\nFix: revoke and rotate it, then load it from the environment. Deleting the line leaves it in git history.`,
          file: path,
          line: index + 1,
          rule: hit.rule,
          severity: hit.severity,
          fixable: false,
          foundAt: at,
          foundBy: "pattern"
        });
      }
    });
  }
  return uniqueIds(items);
}
