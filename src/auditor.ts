import type { OmegaApp } from "@future-agi/omega-core";
import { auditCode, type AuditFinding } from "./crews.ts";
import type { RunLog } from "./log.ts";
import { errorMessage, isDailyLimit, type RetryOptions } from "./retry.ts";
import type { SourceFile } from "./scan/files.ts";
import { clip, itemId, uniqueIds } from "./scan/fingerprint.ts";
import { redactSecrets } from "./scan/secrets.ts";
import type { WorkItem } from "./types.ts";

const AUDITABLE = /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte|py|rb|php|java|kt|go|rs|c|cc|cpp|h|cs|swift|sh|sql)$/i;
const TEST_FILE = /(?:(?:^|\/)(?:tests?|__tests__|spec|fixtures|examples?)\/)|(?:[._-](?:test|spec)\.\w+$)/i;
/** File names in the order their files are reviewed: access control first, then request and data handling. */
const PRIORITY = [/auth|login|session|token|jwt|passw|crypt|user|admin|permission|role/i, /api|app\.|route|controller|handler|server|upload|download|file|query|sql|db|exec|config/i];
const BATCH_CHARS = 24_000;

export interface AuditResult {
  readonly items: WorkItem[];
  readonly reviewed: string[];
  /** Source files left out by the file or call limit, or whose review failed. */
  readonly notReviewed: string[];
  /** The provider refused further calls (daily limit, credits, key), so the review is unfinished. */
  readonly stopped: boolean;
}

/** Files to review, likeliest trouble first: those with pattern hits, then by name. Tests are left out. */
export function selectForAudit(files: readonly SourceFile[], known: readonly WorkItem[]): SourceFile[] {
  const flagged = new Set(known.map((item) => item.file));
  const rank = (path: string) => {
    const tier = PRIORITY.findIndex((pattern) => pattern.test(path));
    return flagged.has(path) ? -1 : tier === -1 ? PRIORITY.length : tier;
  };
  return files
    .filter(({ path, text }) => AUDITABLE.test(path) && !TEST_FILE.test(path) && text.trim() !== "")
    .sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
}

interface Chunk {
  readonly path: string;
  readonly body: string;
}

/** Number every line and split long files, so nothing is silently cut off. */
export function chunkFile(file: SourceFile, maxChars = BATCH_CHARS): Chunk[] {
  const chunks: Chunk[] = [];
  let body = "";
  redactSecrets(file.text).split("\n").forEach((line, index) => {
    const numbered = `${index + 1}| ${clip(line, 2_000)}\n`;
    if (body !== "" && body.length + numbered.length > maxChars) {
      chunks.push({ path: file.path, body });
      body = "";
    }
    body += numbered;
  });
  chunks.push({ path: file.path, body });
  return chunks;
}

function batches(chunks: readonly Chunk[]): Chunk[][] {
  const result: Chunk[][] = [];
  let size = Infinity;
  for (const chunk of chunks) {
    if (size + chunk.body.length > BATCH_CHARS) {
      result.push([]);
      size = 0;
    }
    result.at(-1)!.push(chunk);
    size += chunk.body.length;
  }
  return result;
}

const squash = (text: string): string => text.replaceAll(/\s+/g, " ").trim();

/** Keep a finding only if the code it quotes is really in the file; the line number comes from the file, not the model. */
export function groundFinding(finding: AuditFinding, files: ReadonlyMap<string, SourceFile>, at: string): WorkItem | undefined {
  const file = files.get(finding.file);
  const quote = squash(finding.quote.split("\n").find((line) => line.trim() !== "") ?? "").replace(/^\d+\| /, "");
  if (!file || quote.length < 4) return undefined;
  const lines = redactSecrets(file.text).split("\n");
  const matches = lines.flatMap((line, index) => (squash(line).includes(quote) ? [index + 1] : []));
  if (matches.length === 0) return undefined;
  const line = matches.reduce((best, candidate) => (Math.abs(candidate - finding.line) < Math.abs(best - finding.line) ? candidate : best), matches[0]);
  return {
    id: itemId("security", file.path, "model-review", finding.cwe, quote),
    kind: "security",
    title: `${clip(squash(redactSecrets(finding.title)), 120)} in ${file.path}:${line}`,
    detail: `${squash(redactSecrets(`${finding.cwe}: ${finding.explanation}`))}\nLine: ${clip(lines[line - 1].trim(), 200)}\nFix: ${squash(redactSecrets(finding.fix))}`,
    file: file.path,
    line,
    rule: finding.cwe,
    severity: finding.severity,
    fixable: false,
    foundAt: at,
    foundBy: "model"
  };
}

/** No credits, a rejected key or a used-up daily limit: every further call would fail the same way. */
function isAccountError(error: unknown): boolean {
  if (isDailyLimit(error)) return true;
  for (let current = error, depth = 0; current instanceof Error && depth < 6; current = current.cause, depth++) {
    if ([401, 402, 403].includes((current as { status?: number }).status ?? 0) || / failed: 40[123]\b/.test(current.message)) return true;
  }
  return false;
}

export interface AuditOptions {
  readonly app: OmegaApp;
  readonly files: readonly SourceFile[];
  readonly known: readonly WorkItem[];
  readonly maxFiles: number;
  /** Most batches to send; files in later batches count as not reviewed. */
  readonly maxCalls?: number;
  /** Called before each batch is sent. */
  readonly onCall?: () => void;
  readonly at: string;
  readonly log: RunLog;
  readonly retry?: RetryOptions;
}

/** The Auditor reads source in batches, looking for what patterns miss. A failed batch is reported as not reviewed. */
export async function auditSources(options: AuditOptions): Promise<AuditResult> {
  const { app, log, known } = options;
  const candidates = selectForAudit(options.files, known);
  const chosen = candidates.slice(0, options.maxFiles);
  const byPath = new Map(chosen.map((file) => [file.path, file]));
  const failed = new Set<string>();
  const items: WorkItem[] = [];
  const work = batches(chosen.flatMap((file) => chunkFile(file)));
  const maxCalls = options.maxCalls ?? Infinity;
  if (work.length > maxCalls) log.write({ agent: "Auditor", status: "capped", message: `${maxCalls} of ${work.length} batch(es) fit in the call limit` });
  let stopped = false;
  for (const [index, batch] of work.entries()) {
    const paths = new Set(batch.map((chunk) => chunk.path));
    if (stopped || index >= maxCalls) {
      for (const path of paths) failed.add(path);
      continue;
    }
    options.onCall?.();
    const label = `batch ${index + 1}/${work.length}, ${paths.size} file(s)`;
    try {
      const reported = known.filter((item) => item.file && paths.has(item.file)).map((item) => item.title);
      const findings = await auditCode(app, batch.map(({ path, body }) => `--- ${path} ---\n${body}`).join("\n"), reported, options.retry);
      const grounded = findings.filter((finding) => paths.has(finding.file)).flatMap((finding) => groundFinding(finding, byPath, options.at) ?? []);
      items.push(...grounded);
      const dropped = findings.length - grounded.length;
      log.write({ agent: "Auditor", status: "reviewed", message: `${label}: ${grounded.length} finding(s)${dropped > 0 ? `, ${dropped} dropped (quoted code not in the file)` : ""}` });
    } catch (error) {
      for (const path of paths) failed.add(path);
      log.write({ agent: "Auditor", status: "review-error", message: `${label}: ${errorMessage(error)}` });
      if (isAccountError(error)) {
        stopped = true;
        log.write({ agent: "Auditor", status: "review-stopped", message: "the provider refuses further calls (daily limit, credits or key); skipping the remaining batches" });
      }
    }
  }
  return {
    items: uniqueIds(items),
    reviewed: chosen.map((file) => file.path).filter((path) => !failed.has(path)),
    notReviewed: [...failed, ...candidates.slice(options.maxFiles).map((file) => file.path)],
    stopped
  };
}
