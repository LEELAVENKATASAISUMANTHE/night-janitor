import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { exec } from "../exec.ts";
import type { Severity, WorkItem } from "../types.ts";
import { itemId } from "./fingerprint.ts";

interface Advisory {
  readonly title?: string;
  readonly url?: string;
}

interface AuditEntry {
  readonly name: string;
  readonly severity: string;
  readonly range?: string;
  readonly via: readonly (string | Advisory)[];
  readonly fixAvailable?: boolean | { readonly name: string; readonly version: string; readonly isSemVerMajor?: boolean };
}

const SEVERITY: Record<string, Severity> = { critical: "high", high: "high", moderate: "medium" };

function fixHint(fix: AuditEntry["fixAvailable"]): string {
  if (!fix) return "no fixed version is available yet; look for an alternative or a workaround.";
  if (fix === true) return "run `npm audit fix`.";
  return `upgrade ${fix.name} to ${fix.version}${fix.isSemVerMajor ? " (major version: check for breaking changes)" : ""}.`;
}

/** `npm audit --json` as work items: one per package that has its own advisory. Throws when the audit itself failed. */
export function advisoryItems(stdout: string, lockfile: string, at: string): WorkItem[] {
  const parsed = JSON.parse(stdout) as { vulnerabilities?: Record<string, AuditEntry>; message?: string; error?: { summary?: string } };
  if (!parsed.vulnerabilities) throw new Error(`npm audit failed: ${parsed.error?.summary || parsed.message || "no result"}`);
  return Object.values(parsed.vulnerabilities).flatMap((entry): WorkItem[] => {
    // A plain string means "vulnerable through that other package", which has its own entry.
    const advisories = entry.via.filter((via): via is Advisory => typeof via !== "string");
    if (advisories.length === 0) return [];
    const known = advisories.map(({ title, url }) => `${title ?? "Advisory"}${url ? ` (${url})` : ""}`);
    return [{
      id: itemId("vulnerable-dep", lockfile, entry.name, ...advisories.map(({ url, title }) => url ?? title ?? "").sort((a, b) => a.localeCompare(b))),
      kind: "vulnerable-dep",
      title: `Vulnerable dependency: ${entry.name} ${entry.range ?? ""} (${entry.severity})`,
      detail: `${known.join("; ")}\nFix: ${fixHint(entry.fixAvailable)}`,
      file: lockfile,
      rule: entry.name,
      severity: SEVERITY[entry.severity] ?? "low",
      fixable: false,
      foundAt: at,
      foundBy: "advisory"
    }];
  });
}

export function npmLockfiles(repo: string, paths: readonly string[]): string[] {
  const tracked = paths.filter((path) => posix.basename(path) === "package-lock.json" && !path.includes("node_modules/"));
  if (!tracked.includes("package-lock.json") && existsSync(join(repo, "package-lock.json"))) tracked.push("package-lock.json");
  return tracked.filter((path) => lstatSync(join(repo, path), { throwIfNoEntry: false })?.isFile());
}

/**
 * Check one lockfile against the npm advisory database. Only the manifest and lockfile are copied
 * to a temp folder: the repo's own .npmrc could otherwise send credentials to a registry it picks.
 */
export async function auditLockfile(repo: string, lockfile: string, at: string): Promise<WorkItem[]> {
  const temp = mkdtempSync(join(tmpdir(), "janitor-audit-"));
  try {
    const manifest = join(repo, posix.dirname(lockfile), "package.json");
    if (lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) copyFileSync(manifest, join(temp, "package.json"));
    copyFileSync(join(repo, lockfile), join(temp, "package-lock.json"));
    const result = await exec("npm audit --json --package-lock-only --ignore-scripts", temp, 120_000);
    if (result.stdout.trim() === "") throw new Error(`npm audit printed nothing (exit ${result.code})${result.timedOut ? ", timed out" : ""}`);
    return advisoryItems(result.stdout, lockfile, at);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
