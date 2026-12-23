import type { Severity, WorkItem } from "../types.ts";
import type { SourceFile } from "./files.ts";
import { clip, itemId, uniqueIds } from "./fingerprint.ts";
import { redactSecrets } from "./secrets.ts";

interface CodeRule {
  readonly rule: string;
  readonly name: string;
  readonly cwe: string;
  readonly files: RegExp;
  readonly pattern: RegExp;
  readonly severity: Severity;
  readonly fix: string;
}

const JS = /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte)$/i;
const PY = /\.py$/i;
const CODE = /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts|py|rb|php|java|kt|go|cs)$/i;

const CODE_RULES: readonly CodeRule[] = [
  { rule: "js-eval", name: "Dynamic code execution", cwe: "CWE-95", files: JS, severity: "high",
    pattern: /(?<![.\w])eval\s*\(|\bnew\s+Function\s*\(/, fix: "avoid eval; parse data with JSON.parse or use an explicit lookup." },
  { rule: "js-command-injection", name: "Shell command built from variables", cwe: "CWE-78", files: JS, severity: "high",
    pattern: /(?<![.\w])(?:(?:child_process|cp)\.)?exec(?:Sync)?\s*\(\s*(?:`[^`]*\$\{|"[^"]*"\s*\+|'[^']*'\s*\+)/, fix: "use execFile/spawn with an argument array and no shell." },
  { rule: "js-html-injection", name: "Unescaped HTML written to the page", cwe: "CWE-79", files: JS, severity: "medium",
    pattern: /\.(?:innerHTML|outerHTML)\s*\+?=(?!=)|\bdangerouslySetInnerHTML\b|\bdocument\.write\s*\(/, fix: "use textContent, or sanitise the HTML first." },
  { rule: "py-eval", name: "Dynamic code execution", cwe: "CWE-95", files: PY, severity: "high",
    pattern: /(?<![.\w])(?:eval|exec)\s*\(/, fix: "use ast.literal_eval or an explicit parser." },
  { rule: "py-shell", name: "Command run through a shell", cwe: "CWE-78", files: PY, severity: "medium",
    pattern: /\bshell\s*=\s*True\b|\bos\.(?:system|popen)\s*\(/, fix: "pass subprocess an argument list with shell=False." },
  { rule: "py-unsafe-deserialization", name: "Unsafe deserialization", cwe: "CWE-502", files: PY, severity: "medium",
    pattern: /\bpickle\.loads?\s*\(|\byaml\.load\s*\((?!.*Safe)/, fix: "use JSON or yaml.safe_load for data you do not control." },
  { rule: "sql-injection", name: "SQL built from variables", cwe: "CWE-89", files: CODE, severity: "high",
    pattern: /["'`](?:SELECT\s.+\sFROM|INSERT\s+INTO|UPDATE\s.+\sSET|DELETE\s+FROM)\s.*(?:\$\{|["']\s*[+%]\s*[\w(])|\bf["']{1,3}(?:SELECT|INSERT|UPDATE|DELETE)\s.*\{/i, fix: "use a parameterised query." },
  { rule: "sql-dynamic-order", name: "Sort order put into SQL as text", cwe: "CWE-89", files: CODE, severity: "medium",
    pattern: /\bORDER\s+BY\s[^`$]*\$\{(?!safe)/i, fix: "accept only column names and directions from a fixed list." },
  { rule: "tls-verification-disabled", name: "TLS certificate checks disabled", cwe: "CWE-295", files: CODE, severity: "high",
    pattern: /\brejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\W+0|\bverify\s*=\s*False\b|\bInsecureSkipVerify\s*:\s*true/, fix: "keep verification on; trust a private CA explicitly if you need one." },
  { rule: "weak-hash", name: "Weak hash algorithm", cwe: "CWE-328", files: CODE, severity: "low",
    pattern: /\bcreateHash\s*\(\s*["'](?:md5|sha1)["']|\bhashlib\.(?:md5|sha1)\s*\(/i, fix: "use SHA-256, or a password hash such as argon2 for passwords. Harmless for non-security checksums." },
  { rule: "workflow-injection", name: "Untrusted text in a GitHub workflow", cwe: "CWE-94", files: /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/, severity: "medium",
    pattern: /\$\{\{\s*github\.(?:head_ref|event\.[\w.]+\.(?:title|body|message|ref|label))\s*\}\}/, fix: "pass the value through env: and quote the variable in the script." }
];

const COMMENT = /^\s*(?:\/\/|\/?\*|#)/;
/** Longer lines are generated code; skipping them also bounds regex work on hostile input. */
const MAX_LINE = 1_000;

/** Known-dangerous code patterns. These are leads, not proof: a match may be safe in context. */
export function findCodeVulnerabilities(files: readonly SourceFile[], at: string): WorkItem[] {
  const items: WorkItem[] = [];
  for (const { path, text } of files) {
    const rules = CODE_RULES.filter((rule) => rule.files.test(path));
    if (rules.length === 0) continue;
    const safeLines = redactSecrets(text).split("\n");
    text.split("\n").forEach((line, index) => {
      if (line.length > MAX_LINE || COMMENT.test(line)) return;
      for (const rule of rules) {
        if (!rule.pattern.test(line)) continue;
        const shown = clip(safeLines[index].trim(), 200);
        items.push({
          id: itemId("security", path, rule.rule, shown),
          kind: "security",
          title: `${rule.name} in ${path}:${index + 1}`,
          detail: `${rule.cwe}: matches a known-dangerous pattern; check whether untrusted input can reach it.\nLine: ${shown}\nFix: ${rule.fix}`,
          file: path,
          line: index + 1,
          rule: rule.rule,
          severity: rule.severity,
          fixable: false,
          foundAt: at,
          foundBy: "pattern"
        });
      }
    });
  }
  return uniqueIds(items);
}
