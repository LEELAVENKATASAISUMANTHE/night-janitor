import { resolve } from "node:path";

export interface Config {
  readonly root: string;
  readonly stateDir: string;
  readonly logsDir: string;
  readonly model: string;
  readonly targetRepo: string;
  readonly targetDir: string;
  readonly testCmd: string;
  readonly lintCmd: string;
  readonly endAt: string;
  readonly tzOffset: string;
  readonly scanIntervalMs: number;
  readonly heartbeatMs: number;
  readonly maxIdleBackoffMs: number;
  readonly pushBranches: boolean;
  readonly reportPath: string;
  readonly maxOutputTokens: number;
  readonly maxNewItemsPerScan: number;
  readonly securityReportPath: string;
  readonly maxAuditFiles: number;
  readonly maxAuditCalls: number;
  readonly accountReportPath: string;
  readonly accountReportsDir: string;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Math.floor(Number(value));
  return parsed > 0 ? parsed : fallback;
}

const MINUTE = 60_000;

function minutes(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return (Number.isFinite(parsed) && parsed > 0 ? parsed : fallback) * MINUTE;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, root = process.cwd()): Config {
  const stateDir = resolve(root, ".omega");
  return {
    root,
    stateDir,
    logsDir: resolve(root, "logs"),
    model: env.OMEGA_MODEL?.trim() || "offline:janitor",
    targetRepo: env.TARGET_REPO?.trim() ?? "",
    targetDir: resolve(root, ".night", "target"),
    testCmd: env.TARGET_TEST_CMD?.trim() || "npm test",
    lintCmd: env.TARGET_LINT_CMD?.trim() || "npx eslint . -f json",
    endAt: env.END_AT?.trim() || "07:00",
    tzOffset: env.END_TZ_OFFSET?.trim() || "+05:30",
    scanIntervalMs: minutes(env.SCAN_INTERVAL_MIN, 30),
    heartbeatMs: minutes(env.HEARTBEAT_MIN, 5),
    maxIdleBackoffMs: minutes(env.MAX_IDLE_BACKOFF_MIN, 15),
    pushBranches: env.PUSH_BRANCHES === "true",
    reportPath: resolve(root, "MORNING_REPORT.md"),
    maxOutputTokens: positiveInt(env.OMEGA_MAX_OUTPUT_TOKENS, 4_096),
    maxNewItemsPerScan: positiveInt(env.MAX_NEW_ITEMS_PER_SCAN, 25),
    securityReportPath: resolve(root, "SECURITY_REPORT.md"),
    maxAuditFiles: positiveInt(env.MAX_AUDIT_FILES, 60),
    maxAuditCalls: positiveInt(env.MAX_AUDIT_CALLS_PER_NIGHT, 100),
    accountReportPath: resolve(root, "ACCOUNT_SECURITY_REPORT.md"),
    accountReportsDir: resolve(root, "security-reports")
  };
}

/** Offset like "+05:30" in minutes east of UTC. */
export function offsetMinutes(offset: string): number {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (!match) throw new Error(`Bad time zone offset "${offset}", expected like +05:30`);
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

/** The first moment after `now` whose local wall clock (at `offset`) reads `hhmm`. */
export function nextEndTime(hhmm: string, offset: string, now: Date): Date {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!match) throw new Error(`Bad END_AT "${hhmm}", expected HH:MM`);
  const offMs = offsetMinutes(offset) * MINUTE;
  const local = new Date(now.getTime() + offMs);
  const candidate = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), Number(match[1]), Number(match[2])) - offMs;
  return new Date(candidate > now.getTime() ? candidate : candidate + 24 * 60 * MINUTE);
}

/** ISO-8601 with the configured offset, e.g. 2026-12-23T01:02:03.456+05:30. */
export function localIso(date: Date, offset: string): string {
  const shifted = new Date(date.getTime() + offsetMinutes(offset) * MINUTE);
  return `${shifted.toISOString().slice(0, -1)}${offset}`;
}
