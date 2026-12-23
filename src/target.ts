import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Config } from "./config.ts";
import { execFileOk, execOk, quote } from "./exec.ts";

export const isGitUrl = (value: string): boolean => /^(https?:\/\/|git@|ssh:\/\/)/.test(value);

export function demoTargetDir(config: Config): string {
  return join(config.root, ".night", "sample-target");
}

async function installIfNeeded(repo: string): Promise<void> {
  if (existsSync(join(repo, "package.json")) && !existsSync(join(repo, "node_modules"))) {
    await execOk("npm install --no-audit --no-fund --loglevel=error", repo, 15 * 60_000);
  }
}

/**
 * Where the crew works. A git URL is cloned once into .night/target (the crew owns that clone and
 * may pull it); a local path is used as is; with neither, the demo target made by `setup-demo`.
 */
export async function resolveTarget(config: Config): Promise<{ repo: string; ownsClone: boolean }> {
  if (isGitUrl(config.targetRepo)) {
    if (!existsSync(config.targetDir)) await execOk(`git clone -q ${quote(config.targetRepo)} ${quote(config.targetDir)}`, config.root, 15 * 60_000);
    await installIfNeeded(config.targetDir);
    return { repo: config.targetDir, ownsClone: true };
  }
  const repo = config.targetRepo ? resolve(config.root, config.targetRepo) : demoTargetDir(config);
  if (!existsSync(join(repo, ".git"))) {
    throw new Error(config.targetRepo ? `TARGET_REPO ${repo} is not a git repository.` : "No TARGET_REPO set. Run `npm run demo:setup` for the sample repo, or set TARGET_REPO in .env.");
  }
  return { repo, ownsClone: false };
}

/** A repo URL without any `user:token@`, safe to log and report. */
export const withoutCredentials = (url: string): string => url.replace(/^(\w+:\/\/)[^/@]*@/, "$1");

/**
 * The repo for a security scan: a local path as is, or a fresh shallow clone of a git URL in its own
 * folder. Unlike resolveTarget it never installs dependencies: that would run the repo's scripts.
 */
export async function resolveScanTarget(config: Config, source: string): Promise<{ repo: string; label: string }> {
  if (isGitUrl(source)) {
    const label = withoutCredentials(source);
    const parent = join(config.root, ".night", "scans");
    const repo = join(parent, createHash("sha256").update(label).digest("hex").slice(0, 12));
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    mkdirSync(parent, { recursive: true });
    await execFileOk("git", ["clone", "-q", "--depth", "1", "-c", "core.symlinks=false", "--", source, repo], config.root, { timeoutMs: 15 * 60_000 });
    return { repo, label };
  }
  const repo = resolve(config.root, source);
  if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${repo} is not a folder. Give a local git repository or a git URL (https://, ssh:// or git@).`);
  await execFileOk("git", ["rev-parse", "--is-inside-work-tree"], repo).catch(() => { throw new Error(`${repo} is not a git repository.`); });
  return { repo, label: repo };
}

/** Copy the bundled sample repo (with its planted issues) into .night/sample-target as a fresh git repo. */
export async function setupDemoTarget(config: Config): Promise<string> {
  const dir = demoTargetDir(config);
  rmSync(dir, { recursive: true, force: true });
  cpSync(join(config.root, "examples", "sample-target"), dir, { recursive: true });
  await execOk("git init -q -b main", dir);
  await execOk("git add -A", dir);
  await execOk('git -c user.name="Sample Dev" -c user.email="dev@example.com" commit -q -m "Initial commit"', dir);
  await installIfNeeded(dir);
  return dir;
}
