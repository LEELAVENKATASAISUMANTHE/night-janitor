import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface LockResult {
  /** True when an earlier process held the lock and is gone: the night was interrupted. */
  readonly recoveredFromCrash: boolean;
  readonly previousPid?: number;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One night runner at a time. A lock left by a dead process (kill -9, power loss) is taken over and
 * reported, so the caller knows to recover runs that were mid-flight.
 */
export function acquireLock(path: string, pid = process.pid, alive: (pid: number) => boolean = isAlive): LockResult {
  mkdirSync(dirname(path), { recursive: true });
  let previousPid: number | undefined;
  if (existsSync(path)) {
    previousPid = Number(readFileSync(path, "utf8").trim());
    if (Number.isInteger(previousPid) && previousPid !== pid && alive(previousPid)) {
      throw new Error(`Another night run is active (pid ${previousPid}). Stop it first.`);
    }
  }
  writeFileSync(path, String(pid), "utf8");
  return previousPid === undefined ? { recoveredFromCrash: false } : { recoveredFromCrash: true, previousPid };
}

export function releaseLock(path: string): void {
  rmSync(path, { force: true });
}
