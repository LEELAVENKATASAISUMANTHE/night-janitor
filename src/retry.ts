import { randomInt } from "node:crypto";

export interface RetryOptions {
  readonly attempts?: number;
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onRetry?: (error: unknown, attempt: number, waitMs: number) => void;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "UND_ERR_SOCKET"]);

function field(error: unknown, key: string): unknown {
  return typeof error === "object" && error !== null ? (error as Record<string, unknown>)[key] : undefined;
}

/** A used-up daily allowance: it will not come back within any retry. */
export function isDailyLimit(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current !== undefined && depth < 6; current = field(current, "cause"), depth++) {
    const message = field(current, "message");
    if (typeof message === "string" && /per[\s_-]?day/i.test(message)) return true;
  }
  return false;
}

/** Rate limits, provider overload / 5xx, refused requests and network drops are worth another try. */
export function isRetryable(error: unknown): boolean {
  if (isDailyLimit(error)) return false;
  for (let current: unknown = error, depth = 0; current !== undefined && depth < 5; current = field(current, "cause"), depth++) {
    const status = field(current, "status");
    if (status === 429 || (typeof status === "number" && status >= 500)) return true;
    if (field(current, "refused") === true) return true;
    const code = field(current, "code");
    if (typeof code === "string" && RETRYABLE_CODES.has(code)) return true;
    if (field(current, "name") === "Retryable") return true;
  }
  return false;
}

function retryAfter(error: unknown): number | undefined {
  const value = field(error, "retryAfterMs") ?? field(field(error, "cause"), "retryAfterMs");
  return typeof value === "number" && value > 0 ? value : undefined;
}

/** Exponential backoff with jitter; honours a provider's Retry-After. Non-retryable errors throw at once. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 5;
  const baseMs = options.baseMs ?? 2_000;
  const maxMs = options.maxMs ?? 120_000;
  const wait = options.sleep ?? sleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= attempts || !isRetryable(error)) throw error;
      const backoff = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
      const waitMs = Math.min(maxMs, retryAfter(error) ?? backoff + randomInt(Math.max(1, baseMs)));
      options.onRetry?.(error, attempt, waitMs);
      await wait(waitMs);
    }
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause === undefined ? "" : ` (cause: ${errorMessage(error.cause)})`;
    return `${error.message}${cause}`;
  }
  return typeof error === "object" && error !== null ? JSON.stringify(error) : String(error);
}
