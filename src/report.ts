import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { JanitorContext } from "./context.ts";
import { writeNarrative } from "./crews.ts";
import type { NightState } from "./night-state.ts";
import { SEVERITY_ORDER } from "./night.ts";
import { errorMessage } from "./retry.ts";
import type { ItemKind, LedgerEntry, Outcome } from "./types.ts";

export interface LogStats {
  readonly files: string[];
  readonly lines: number;
  readonly first?: string;
  readonly last?: string;
  readonly spanMs: number;
  readonly longestGapMs: number;
  readonly heartbeats: number;
  readonly restarts: number;
  readonly retries: number;
  readonly excerpt: string;
}

const TIMESTAMP = /^(\S+) \| /;

/** Read the night's log lines (it can span two dated files) and measure them. */
export function logStats(logsDir: string, sinceIso?: string): LogStats {
  const files = existsSync(logsDir) ? readdirSync(logsDir).filter((file) => /^run-\d{4}-\d{2}-\d{2}\.log$/.test(file)).sort((a, b) => a.localeCompare(b)) : [];
  const since = sinceIso ? Date.parse(sinceIso) - 60_000 : 0;
  const lines = files
    .flatMap((file) => readFileSync(join(logsDir, file), "utf8").split("\n"))
    .filter((line) => {
      const stamp = TIMESTAMP.exec(line)?.[1];
      return stamp !== undefined && Date.parse(stamp) >= since;
    });
  const times = lines.map((line) => Date.parse(TIMESTAMP.exec(line)?.[1] ?? ""));
  let longestGapMs = 0;
  for (let index = 1; index < times.length; index++) longestGapMs = Math.max(longestGapMs, times[index] - times[index - 1]);
  const has = (needle: string) => lines.filter((line) => line.includes(needle)).length;
  return {
    files: files.map((file) => `logs/${file}`),
    lines: lines.length,
    first: TIMESTAMP.exec(lines[0] ?? "")?.[1],
    last: TIMESTAMP.exec(lines.at(-1) ?? "")?.[1],
    spanMs: times.length > 1 ? times.at(-1)! - times[0] : 0,
    longestGapMs,
    heartbeats: has("| heartbeat |"),
    restarts: has("| Night    | item=- | resumed |"),
    retries: has("| retry |"),
    excerpt: lines.filter((line) => !line.includes("| heartbeat |") && !line.includes("| idle |")).slice(-150).join("\n").slice(-7_000)
  };
}

export function duration(ms: number): string {
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${minutes}m`;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

const KIND_LABEL: Record<ItemKind, string> = {
  "failing-test": "Failing tests",
  "flaky-test": "Flaky tests",
  lint: "Lint errors",
  todo: "TODO / FIXME",
  "outdated-dep": "Outdated dependencies"
};

const SEVERITY_BADGE = { high: "🔴 high", medium: "🟠 medium", low: "⚪ low" } as const;

const cell = (text: string | undefined) => (text ?? "").replaceAll("|", "\\|").replaceAll(/\s+/g, " ").trim();
const where = (entry: LedgerEntry) =>
  entry.item.file && !entry.item.title.includes(entry.item.file) ? ` — \`${entry.item.file}${entry.item.line ? `:${entry.item.line}` : ""}\`` : "";
const evidence = (entry: LedgerEntry) => cell(entry.item.detail.split("\n")[0]);
const slashes = (path: string) => path.replaceAll("\\", "/");
const sorted = (entries: LedgerEntry[]) =>
  [...entries].sort((a, b) => SEVERITY_ORDER[a.item.severity] - SEVERITY_ORDER[b.item.severity] || a.item.title.localeCompare(b.item.title));

function byOutcome(entries: readonly LedgerEntry[]): Record<Outcome, LedgerEntry[]> {
  const groups: Record<Outcome, LedgerEntry[]> = { discovered: [], fixed: [], rejected: [], "needs-human": [], failed: [] };
  for (const entry of entries) groups[entry.outcome].push(entry);
  return groups;
}

export function reportStats(entries: readonly LedgerEntry[]): Record<string, number> {
  const groups = byOutcome(entries);
  return {
    found: entries.length,
    fixed: groups.fixed.length,
    needsHuman: groups["needs-human"].length,
    rejected: groups.rejected.length,
    failed: groups.failed.length,
    pending: groups.discovered.length,
    high: entries.filter((entry) => entry.item.severity === "high").length
  };
}

function fixedSection(fixed: LedgerEntry[]): string[] {
  if (fixed.length === 0) return ["## ✅ Fixed — ready for your review", "", "_No patches passed the Reviewer tonight._", ""];
  const rows = sorted(fixed).map((entry) => {
    const branch = entry.branchUrl ? `[\`${entry.branch}\`](${entry.branchUrl})` : `\`${entry.branch}\``;
    return `| ${SEVERITY_BADGE[entry.item.severity]} | ${cell(entry.item.title)} | ${branch} | ${entry.linesChanged ?? "?"} | ${cell(entry.patchSummary)} |`;
  });
  const first = sorted(fixed)[0].branch;
  return [
    "## ✅ Fixed — ready for your review",
    "",
    "Each fix is on its own branch, verified by the test suite and approved by the Reviewer. Nothing was pushed to `main`.",
    "",
    "| Severity | Issue | Branch | Lines | What changed |",
    "| --- | --- | --- | ---: | --- |",
    ...rows,
    "",
    `Review one: \`git diff main...${first}\` · merge it: \`git merge --no-ff ${first}\``,
    ""
  ];
}

function humanSection(entries: LedgerEntry[]): string[] {
  if (entries.length === 0) return [];
  const lines = ["## 🧑‍🔧 Needs a human", ""];
  const kinds = [...new Set(sorted(entries).map((entry) => entry.item.kind))];
  for (const kind of kinds) {
    const group = sorted(entries.filter((entry) => entry.item.kind === kind));
    lines.push(`<details${group.some((entry) => entry.item.severity === "high") ? " open" : ""}><summary><b>${KIND_LABEL[kind]}</b> (${group.length})</summary>`, "");
    for (const entry of group) lines.push(`- ${SEVERITY_BADGE[entry.item.severity]} **${cell(entry.item.title)}**${where(entry)}  \n  ${evidence(entry)}  \n  _${cell(entry.reason)}_`);
    lines.push("", "</details>", "");
  }
  return lines;
}

function listSection(title: string, intro: string, entries: LedgerEntry[]): string[] {
  if (entries.length === 0) return [];
  const why = (entry: LedgerEntry) => (entry.reason ? ` — ${cell(entry.reason)}` : "");
  return [title, "", intro, "", ...sorted(entries).map((entry) => `- ${SEVERITY_BADGE[entry.item.severity]} **${cell(entry.item.title)}**${where(entry)}${why(entry)}`), ""];
}

function readFirst(groups: Record<Outcome, LedgerEntry[]>): string[] {
  const urgent = sorted([...groups["needs-human"], ...groups.rejected, ...groups.failed]).filter((entry) => entry.item.severity === "high").slice(0, 3);
  if (urgent.length === 0) return [];
  return ["## 👀 Look at these first", "", ...urgent.map((entry, index) => `${index + 1}. **${cell(entry.item.title)}**${where(entry)} — ${evidence(entry)}`), ""];
}

export interface ReportInput {
  readonly entries: readonly LedgerEntry[];
  readonly night: NightState;
  readonly stats: LogStats;
  readonly narrative: string;
  readonly generatedAt: string;
  readonly repoLabel: string;
}

/** The morning report as markdown. Built from the ledger, so each item appears exactly once. */
export function buildReport(input: ReportInput): string {
  const { entries, night, stats, narrative } = input;
  const groups = byOutcome(entries);
  const counts = reportStats(entries);
  const unattended = stats.spanMs >= 6 * 3_600_000 ? "✅ 6h+ unattended" : "⏳ under 6h";
  return [
    "# 🌙 Night Janitor — Morning Report",
    "",
    `**Repo:** \`${input.repoLabel}\` · **Night:** ${stats.first ?? night.startedAt} → ${stats.last ?? input.generatedAt} · **Model:** \`${night.model}\``,
    "",
    narrative.trim().split("\n").map((line) => `> ${line}`).join("\n"),
    "",
    "## At a glance",
    "",
    "| | |",
    "| --- | ---: |",
    `| 🔎 Issues found | **${counts.found}** (${counts.high} high) |`,
    `| ✅ Fixed on branches | **${counts.fixed}** |`,
    `| 🧑‍🔧 Needs a human | **${counts.needsHuman}** |`,
    `| 🚫 Rejected by the Reviewer | **${counts.rejected}** |`,
    `| ⚠️ Errored | **${counts.failed}** |`,
    ...(counts.pending > 0 ? [`| ⏸️ Still queued at end of night | **${counts.pending}** |`] : []),
    `| ⏱️ Ran for | **${duration(stats.spanMs)}** ${unattended} |`,
    `| ♻️ Restarts survived | **${stats.restarts}** (resumed from the last checkpoint, no work redone) |`,
    `| 💓 Heartbeats · scans · model retries | ${stats.heartbeats} · ${night.scans} · ${stats.retries} |`,
    "",
    ...readFirst(groups),
    ...fixedSection(groups.fixed),
    ...humanSection(groups["needs-human"]),
    ...listSection("## 🚫 Rejected patches", "The Fixer produced these, but the Reviewer or the safety policy said no. Nothing was committed.", groups.rejected),
    ...listSection("## ⚠️ Errors", "These items hit an error; the night carried on without them.", groups.failed),
    ...listSection("## ⏸️ Not reached", "Queued, but the night ended first. The next run picks them up.", groups.discovered),
    "## 📜 Proof of the night",
    "",
    `- Run log: ${stats.files.map((file) => `\`${file}\``).join(", ") || "_none_"} — ${stats.lines} lines, first \`${stats.first ?? "-"}\`, last \`${stats.last ?? "-"}\``,
    `- Longest silence between log lines: **${duration(stats.longestGapMs)}** (heartbeat every few minutes)`,
    "- Durable state: `.omega/runs.json` (Omega durable runs), `.omega/journal.json` (per-item step journal), `.omega/ledger.json` (results)",
    "",
    "---",
    `<sub>Generated ${input.generatedAt} by the Night Janitor crew — Scout → Fixer → Reviewer → Reporter, on Omega.</sub>`,
    ""
  ].join("\n");
}

/** Write MORNING_REPORT.md now. The Reporter crew writes the opening; if it fails, a plain summary is used. */
export async function writeMorningReport(ctx: JanitorContext, night: NightState): Promise<string> {
  ctx.log.write({ agent: "Reporter", status: "started", message: "writing the morning report" });
  const entries = ctx.ledger.all();
  const stats = logStats(ctx.config.logsDir, night.startedAt);
  const counts = reportStats(entries);
  let narrative: string;
  try {
    narrative = await writeNarrative(ctx.app, { stats: { ...counts, hoursRun: Number((stats.spanMs / 3_600_000).toFixed(2)), restarts: stats.restarts }, logExcerpt: stats.excerpt }, ctx.retry);
  } catch (error) {
    ctx.log.write({ agent: "Reporter", status: "narrative-fallback", message: errorMessage(error) });
    narrative = `The crew found ${counts.found} issue(s): ${counts.fixed} fixed on branches, ${counts.needsHuman} for a human, ${counts.rejected} rejected, ${counts.failed} errored.`;
  }
  const report = buildReport({ entries, night, stats, narrative, generatedAt: ctx.stamp(), repoLabel: slashes(relative(ctx.config.root, ctx.repo) || ctx.repo) });
  writeFileSync(ctx.config.reportPath, report, "utf8");
  ctx.log.write({ agent: "Reporter", status: "done", message: `wrote ${relative(ctx.config.root, ctx.config.reportPath)} (${counts.found} items)` });
  return report;
}
