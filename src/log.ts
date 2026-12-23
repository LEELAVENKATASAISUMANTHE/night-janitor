import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { localIso } from "./config.ts";

export type AgentName = "Night" | "Scout" | "Fixer" | "Reviewer" | "Reporter" | "Worker" | "Auditor";

export interface LogEntry {
  readonly agent: AgentName;
  readonly status: string;
  readonly item?: string;
  readonly message?: string;
}

/**
 * Append-only, human-readable run log: one line per step, written synchronously so a line that was
 * logged survives a kill. Format: `<local ISO time> | <agent> | item=<id> | <status> | <message>`.
 */
export class RunLog {
  private readonly dir: string;
  private readonly offset: string;
  private readonly now: () => Date;
  private readonly echo: boolean;

  constructor(dir: string, offset: string, options: { now?: () => Date; echo?: boolean } = {}) {
    this.dir = dir;
    this.offset = offset;
    this.now = options.now ?? (() => new Date());
    this.echo = options.echo ?? false;
    mkdirSync(dir, { recursive: true });
  }

  /** logs/run-YYYY-MM-DD.log, dated in the configured time zone. */
  fileFor(date: Date): string {
    return join(this.dir, `run-${localIso(date, this.offset).slice(0, 10)}.log`);
  }

  write(entry: LogEntry): string {
    const at = this.now();
    const line = formatLogLine(localIso(at, this.offset), entry);
    appendFileSync(this.fileFor(at), `${line}\n`, "utf8");
    if (this.echo) console.log(line);
    return line;
  }
}

export function formatLogLine(timestamp: string, entry: LogEntry): string {
  const message = (entry.message ?? "").replaceAll(/\s+/g, " ").trim();
  return [timestamp, entry.agent.padEnd(8), `item=${entry.item ?? "-"}`, entry.status, message].join(" | ");
}
