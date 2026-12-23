import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

const MAX_OUTPUT = 2_000_000;

/** Run a shell command without blocking the event loop (heartbeats keep ticking). Never throws on exit code. */
export function exec(command: string, cwd: string, timeoutMs = 10 * 60_000): Promise<ExecResult> {
  return collect(spawn(command, { cwd, shell: true, env: { ...process.env, CI: "1", FORCE_COLOR: "0" } }), timeoutMs, MAX_OUTPUT);
}

/** Run a program directly, with no shell, so arguments from outside cannot be read as shell syntax. Throws when it fails. */
export async function execFileOk(file: string, args: readonly string[], cwd: string, options: { timeoutMs?: number; maxOutput?: number } = {}): Promise<string> {
  const child = spawn(file, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const result = await collect(child, options.timeoutMs ?? 10 * 60_000, options.maxOutput ?? MAX_OUTPUT);
  if (result.code !== 0) throw new Error(`${file} exited ${result.code}${result.timedOut ? " (timed out)" : ""}: ${(result.stderr || result.stdout).trim().slice(0, 2_000)}`);
  return result.stdout;
}

function collect(child: ChildProcessWithoutNullStreams, timeoutMs: number, maxOutput: number): Promise<ExecResult> {
  return new Promise((resolveExec) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < maxOutput) stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < maxOutput) stderr += chunk.toString(); });
    child.on("error", (error) => { stderr += error.message; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveExec({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

/** Like exec, but throws with the command's output when it fails. */
export async function execOk(command: string, cwd: string, timeoutMs?: number): Promise<string> {
  const result = await exec(command, cwd, timeoutMs);
  if (result.code !== 0) throw new Error(`\`${command}\` exited ${result.code}: ${(result.stderr || result.stdout).slice(0, 2_000)}`);
  return result.stdout.trim();
}

/** Quote one argument for the shell on any platform (double quotes, inner quotes escaped). */
export function quote(value: string): string {
  return `"${value.replaceAll('"', String.raw`\"`)}"`;
}
