import { writeFileSync } from "node:fs";
import { posix } from "node:path";
import { auditSources, type AuditResult } from "./auditor.ts";
import type { JanitorContext } from "./context.ts";
import { errorMessage } from "./retry.ts";
import { auditLockfile, npmLockfiles } from "./scan/advisories.ts";
import { readTrackedFiles } from "./scan/files.ts";
import { findSecrets } from "./scan/secrets.ts";
import { findCodeVulnerabilities } from "./scan/vulns.ts";
import { SEVERITY_BADGE, SEVERITY_ORDER, type Severity, type WorkItem } from "./types.ts";

export interface SecurityScan {
  readonly items: WorkItem[];
  readonly filesScanned: number;
  readonly filesReviewed: number;
  /** What this scan did not check. An empty findings list means little without it. */
  readonly gaps: string[];
  /** The model review was cut short by the provider and is worth repeating later. */
  readonly reviewStopped: boolean;
}

const UNSUPPORTED = new Set(["yarn.lock", "pnpm-lock.yaml", "requirements.txt", "poetry.lock", "Pipfile.lock", "go.mod", "Cargo.lock", "Gemfile.lock", "composer.lock", "pom.xml", "build.gradle"]);

function listed(paths: readonly string[], max = 10): string {
  return `${paths.slice(0, max).join(", ")}${paths.length > max ? ` and ${paths.length - max} more` : ""}`;
}

async function auditDependencies(ctx: JanitorContext, paths: readonly string[], gaps: string[]): Promise<WorkItem[]> {
  const items: WorkItem[] = [];
  const lockfiles = npmLockfiles(ctx.repo, paths);
  for (const lockfile of lockfiles) {
    try {
      items.push(...(await auditLockfile(ctx.repo, lockfile, ctx.stamp())));
    } catch (error) {
      gaps.push(`Dependencies in ${lockfile} were not checked: ${errorMessage(error)}`);
    }
  }
  const other = paths.filter((path) => UNSUPPORTED.has(posix.basename(path)));
  if (other.length > 0) gaps.push(`Dependencies were not checked for these files (only npm lockfiles are supported): ${listed(other)}`);
  if (lockfiles.length === 0 && paths.includes("package.json")) gaps.push("npm dependencies were not checked: there is no package-lock.json.");
  return items;
}

/**
 * Scan a repository without running any of its code: committed secrets, dangerous code patterns,
 * dependency advisories and, unless `useModel` is off, a review of the source by the Auditor.
 */
export async function scanSecurity(ctx: JanitorContext, options: { useModel: boolean; maxCalls?: number; onCall?: () => void }): Promise<SecurityScan> {
  const { log } = ctx;
  const gaps: string[] = [];
  log.write({ agent: "Scout", status: "scan-started", message: ctx.repo });
  const { paths, files, tooLarge } = await readTrackedFiles(ctx.repo);
  if (tooLarge.length > 0) gaps.push(`Too large to scan (over 512 KB): ${listed(tooLarge)}`);

  const secrets = findSecrets(files, paths, ctx.stamp());
  log.write({ agent: "Scout", status: "scanned", message: `secrets: ${secrets.length} finding(s)` });
  const code = findCodeVulnerabilities(files, ctx.stamp());
  log.write({ agent: "Scout", status: "scanned", message: `code patterns: ${code.length} finding(s)` });
  const dependencies = await auditDependencies(ctx, paths, gaps);
  log.write({ agent: "Scout", status: "scanned", message: `dependency advisories: ${dependencies.length} finding(s)` });

  let review: AuditResult = { items: [], reviewed: [], notReviewed: [], stopped: false };
  if (options.useModel) {
    review = await auditSources({ app: ctx.app, files, known: [...secrets, ...code], maxFiles: ctx.config.maxAuditFiles, maxCalls: options.maxCalls, onCall: options.onCall, at: ctx.stamp(), log, retry: ctx.retry });
    if (review.notReviewed.length > 0) gaps.push(`${review.notReviewed.length} source file(s) were not reviewed by the model (a review limit was reached or the call failed): ${listed(review.notReviewed)}`);
  } else {
    gaps.push("No model reviewed the code, so logic flaws such as missing authorisation checks were not looked for.");
  }
  const items = [...secrets, ...code, ...dependencies, ...review.items]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.title.localeCompare(b.title));
  log.write({ agent: "Scout", status: "scan-finished", message: `${items.length} finding(s) in ${files.length} file(s)` });
  return { items, filesScanned: files.length, filesReviewed: review.reviewed.length, gaps, reviewStopped: review.stopped };
}

const FOUND_BY = { pattern: "pattern match", advisory: "npm advisory", model: "model review" } as const;

/** Text from the scanned repo or the model, made inert in markdown. */
export const plain = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(/[\\`*_[\]]/g, String.raw`\$&`);
export const code = (text: string) => `\`${text.replaceAll("`", "'")}\``;

function finding(item: WorkItem): string[] {
  const lines = item.detail.split("\n").map((line) => (line.startsWith("Line: ") ? code(line.slice(6)) : plain(line)));
  return [`### ${plain(item.title)}`, "", ...lines.flatMap((line) => [line, ""]), `_Found by ${FOUND_BY[item.foundBy ?? "pattern"]}._`, ""];
}

export interface SecurityReportInput {
  readonly scan: SecurityScan;
  readonly repoLabel: string;
  readonly commit: string;
  readonly model?: string;
  readonly generatedAt: string;
}

export function buildSecurityReport({ scan, repoLabel, commit, model, generatedAt }: SecurityReportInput): string {
  const severities: Severity[] = ["high", "medium", "low"];
  const count = (severity: Severity) => scan.items.filter((item) => item.severity === severity).length;
  return [
    "# 🔒 Security scan",
    "",
    `**Repo:** ${code(repoLabel)} · **Commit:** ${code(commit)} · **Scanned:** ${generatedAt}`,
    "",
    `**${scan.items.length} finding(s):** ${severities.map((severity) => `${count(severity)} ${severity}`).join(", ")}. ${scan.filesScanned} file(s) scanned${model ? `, ${scan.filesReviewed} reviewed by ${code(model)}` : ""}.`,
    "",
    "Pattern matches and model reviews are leads: confirm each one before acting on it.",
    "",
    ...severities.flatMap((severity) => (count(severity) === 0 ? [] : [`## ${SEVERITY_BADGE[severity]}`, "", ...scan.items.filter((item) => item.severity === severity).flatMap(finding)])),
    "## Not checked",
    "",
    ...scan.gaps.map((gap) => `- ${plain(gap)}`),
    "- Git history: only the checked-out files were scanned, so secrets removed in later commits are not listed.",
    ""
  ].join("\n");
}

export function writeSecurityReport(path: string, input: SecurityReportInput): void {
  writeFileSync(path, buildSecurityReport(input), "utf8");
}
