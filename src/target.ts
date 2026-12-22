import { cpSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Config } from "./config.ts";
import { execOk, quote } from "./exec.ts";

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
