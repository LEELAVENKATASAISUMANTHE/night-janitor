import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, localIso, nextEndTime } from "../src/config.ts";
import { RunLog, formatLogLine } from "../src/log.ts";
import { acquireLock, releaseLock } from "../src/lock.ts";
import { errorMessage, isRetryable, withRetry } from "../src/retry.ts";
import { Ledger } from "../src/work/ledger.ts";
import { makeItem, tempDir } from "./helpers.ts";

describe("config", () => {
  it("ends the night at the next 07:00 IST", () => {
    const end = nextEndTime("07:00", "+05:30", new Date("2026-12-22T17:00:00Z")); // 22:30 IST
    expect(end.toISOString()).toBe("2026-12-23T01:30:00.000Z");
  });

  it("rolls to tomorrow when the end time already passed today", () => {
    const end = nextEndTime("07:00", "+05:30", new Date("2026-12-23T02:00:00Z")); // 07:30 IST
    expect(end.toISOString()).toBe("2026-12-24T01:30:00.000Z");
  });

  it("formats local timestamps with the offset", () => {
    expect(localIso(new Date("2026-12-22T17:00:00Z"), "+05:30")).toBe("2026-12-22T22:30:00.000+05:30");
  });

  it("defaults to the keyless model and reads minutes", () => {
    const config = loadConfig({ SCAN_INTERVAL_MIN: "10" }, "/tmp/x");
    expect(config.model).toBe("offline:janitor");
    expect(config.scanIntervalMs).toBe(600_000);
    expect(config.heartbeatMs).toBe(300_000);
  });

  it("rejects malformed times", () => {
    expect(() => nextEndTime("7am", "+05:30", new Date())).toThrow(/END_AT/);
    expect(() => nextEndTime("07:00", "IST", new Date())).toThrow(/offset/);
  });
});

describe("run log", () => {
  it("writes timestamped, dated lines with agent, item and status", () => {
    const dir = tempDir();
    const log = new RunLog(dir, "+05:30", { now: () => new Date("2026-12-22T20:00:00Z") });
    log.write({ agent: "Fixer", item: "lint-abc", status: "started", message: "making\na patch" });
    const [file] = readdirSync(dir);
    expect(file).toBe("run-2026-12-23.log");
    expect(readFileSync(join(dir, file), "utf8")).toBe("2026-12-23T01:30:00.000+05:30 | Fixer    | item=lint-abc | started | making a patch\n");
  });

  it("uses a dash when there is no item", () => {
    expect(formatLogLine("T", { agent: "Night", status: "heartbeat" })).toBe("T | Night    | item=- | heartbeat | ");
  });
});

describe("retry", () => {
  it("retries rate limits and then succeeds", async () => {
    const sleep = vi.fn(async () => {});
    let calls = 0;
    const result = await withRetry(async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error("slow down"), { status: 429, retryAfterMs: 50 });
      return "ok";
    }, { sleep });
    expect(result).toBe("ok");
    expect(sleep).toHaveBeenCalledWith(50);
    expect(calls).toBe(3);
  });

  it("does not retry a plain error", async () => {
    const fn = vi.fn(async () => { throw new Error("bad request"); });
    await expect(withRetry(fn, { sleep: async () => {} })).rejects.toThrow("bad request");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("gives up after the attempt limit", async () => {
    const fn = vi.fn(async () => { throw Object.assign(new Error("down"), { status: 503 }); });
    await expect(withRetry(fn, { attempts: 2, baseMs: 1, sleep: async () => {} })).rejects.toThrow("down");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("classifies errors through the cause chain", () => {
    expect(isRetryable(new Error("x", { cause: { code: "ECONNRESET" } }))).toBe(true);
    expect(isRetryable({ refused: true })).toBe(true);
    expect(isRetryable(new Error("nope"))).toBe(false);
    expect(errorMessage(new Error("a", { cause: new Error("b") }))).toBe("a (cause: b)");
    expect(errorMessage("plain")).toBe("plain");
  });
});

describe("ledger", () => {
  it("discovers an item once and upserts outcomes without duplicates", () => {
    const ledger = new Ledger(tempDir());
    const item = makeItem();
    expect(ledger.discover(item, "t1")).toBe(true);
    expect(ledger.discover(item, "t2")).toBe(false);
    expect(ledger.isFinished(item.id)).toBe(false);
    ledger.record(item, "fixed", { branch: "night-janitor/x" }, "t3");
    ledger.record(item, "fixed", { branch: "night-janitor/x" }, "t4");
    expect(ledger.all()).toHaveLength(1);
    expect(ledger.get(item.id)).toMatchObject({ outcome: "fixed", branch: "night-janitor/x", updatedAt: "t4" });
    expect(ledger.isFinished(item.id)).toBe(true);
  });

  it("survives a reload from disk", () => {
    const dir = tempDir();
    new Ledger(dir).discover(makeItem(), "t1");
    expect(new Ledger(dir).all()).toHaveLength(1);
  });
});

describe("lock", () => {
  it("takes over a lock left by a dead process and reports the crash", () => {
    const path = join(tempDir(), "night.lock");
    writeFileSync(path, "999999");
    expect(acquireLock(path, 1, () => false)).toEqual({ recoveredFromCrash: true, previousPid: 999999 });
    releaseLock(path);
    expect(existsSync(path)).toBe(false);
    expect(acquireLock(path, 1)).toEqual({ recoveredFromCrash: false });
  });

  it("refuses while another live process holds it", () => {
    const path = join(tempDir(), "night.lock");
    writeFileSync(path, "4242");
    expect(() => acquireLock(path, 1, () => true)).toThrow(/pid 4242/);
  });
});
