import { existsSync, lstatSync, mkdirSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { exec, execOk, quote } from "../exec.ts";

export const BRANCH_PREFIX = "night-janitor/";

export function branchFor(itemId: string): string {
  return `${BRANCH_PREFIX}${itemId}`;
}

/** The crew may only ever write its own branches: never main or anything else. */
export function assertJanitorBranch(branch: string): void {
  if (!branch.startsWith(BRANCH_PREFIX) || /\.\.|\s/.test(branch)) throw new Error(`Refusing to write branch "${branch}".`);
}

export const git = (repo: string, args: string): Promise<string> => execOk(`git ${args}`, repo);

export async function headCommit(repo: string, ref = "HEAD"): Promise<string> {
  return git(repo, `rev-parse ${quote(ref)}`);
}

/** The patch hash stamped on a branch's tip commit, or undefined when the branch does not exist. */
export async function branchPatchHash(repo: string, branch: string): Promise<string | undefined> {
  const found = await exec(`git log -1 --format=%B ${quote(`refs/heads/${branch}`)}`, repo);
  if (found.code !== 0) return undefined;
  return /Patch-Hash: (\w+)/.exec(found.stdout)?.[1] ?? "";
}

/**
 * A clean, detached worktree of `baseRef` for one item, replacing any half-finished one from a
 * killed run. The target's node_modules is linked in so tests run without a reinstall.
 */
export async function prepareWorktree(repo: string, worktreesDir: string, itemId: string, baseRef: string): Promise<string> {
  const path = join(worktreesDir, itemId);
  await removeWorktree(repo, path);
  if (existsSync(path)) rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  mkdirSync(worktreesDir, { recursive: true });
  await git(repo, `worktree add --detach ${quote(path)} ${quote(baseRef)}`);
  const modules = join(repo, "node_modules");
  if (existsSync(modules) && !existsSync(join(path, "node_modules"))) symlinkSync(modules, join(path, "node_modules"), "junction");
  return path;
}

/**
 * Best-effort cleanup: never throws. On Windows a just-exited test process can hold files for a
 * moment, so deletion is retried; a leftover folder is replaced by the next prepareWorktree anyway.
 */
export async function removeWorktree(repo: string, path: string): Promise<void> {
  if (existsSync(path)) {
    unlinkLink(join(path, "node_modules"));
    await exec(`git worktree remove --force ${quote(path)}`, repo);
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Left for the next prepareWorktree / prune.
    }
  }
  await exec("git worktree prune", repo);
}

/** Remove a symlink/junction itself, never what it points to. */
function unlinkLink(path: string): void {
  try {
    if (!lstatSync(path).isSymbolicLink()) return;
  } catch {
    return;
  }
  try {
    unlinkSync(path);
  } catch {
    rmdirSync(path);
  }
}

export interface CommitResult {
  readonly branch: string;
  readonly created: boolean;
  readonly commit: string;
}

/**
 * Commit the worktree's changes onto `night-janitor/<item>`. Idempotent: when the branch already
 * carries this patch hash (a re-run after a crash), nothing new is created.
 */
export async function commitToBranch(repo: string, worktree: string, branch: string, message: string, hash: string): Promise<CommitResult> {
  assertJanitorBranch(branch);
  if ((await branchPatchHash(repo, branch)) === hash) return { branch, created: false, commit: await headCommit(repo, `refs/heads/${branch}`) };
  await git(worktree, "add -A");
  const messageFile = join(dirname(worktree), `.commit-msg-${hash}.txt`);
  writeFileSync(messageFile, `${message}\n\nPatch-Hash: ${hash}\n`, "utf8");
  await git(worktree, `-c user.name="Night Janitor" -c user.email="night-janitor@users.noreply.github.com" commit -q -F ${quote(messageFile)}`);
  rmSync(messageFile, { force: true });
  await git(repo, `branch -f ${quote(branch)} ${quote(await headCommit(worktree))}`);
  return { branch, created: true, commit: await headCommit(repo, `refs/heads/${branch}`) };
}

/** Push a janitor branch (never main) to origin. Returns a browsable URL for GitHub remotes. */
export async function pushBranch(repo: string, branch: string): Promise<string | undefined> {
  assertJanitorBranch(branch);
  await git(repo, `push --force-with-lease origin ${quote(`refs/heads/${branch}:refs/heads/${branch}`)}`);
  return githubTreeUrl(await git(repo, "remote get-url origin"), branch);
}

export function githubTreeUrl(remote: string, branch: string): string | undefined {
  const trimmed = remote.trim();
  const bare = trimmed.endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
  const match = /github\.com[:/]([^/]+)\/([^/]+)$/.exec(bare);
  return match ? `https://github.com/${match[1]}/${match[2]}/tree/${branch}` : undefined;
}
