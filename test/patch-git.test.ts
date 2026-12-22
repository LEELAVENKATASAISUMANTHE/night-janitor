import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { execOk } from "../src/exec.ts";
import { assertJanitorBranch, branchFor, branchPatchHash, commitToBranch, githubTreeUrl, prepareWorktree, removeWorktree } from "../src/work/git.ts";
import { PatchError, applyEdits, countChangedLines, patchHash, safePath } from "../src/work/patch.ts";
import { checkPolicy } from "../src/work/policy.ts";
import { tempDir } from "./helpers.ts";
import { makeRepo } from "./git-repo.ts";

describe("patch", () => {
  it("applies a unique find/replace and counts changed lines", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.js"), "const a = 1;\nif (a == 1) {}\n");
    expect(applyEdits(dir, [{ file: "a.js", find: "a == 1", replace: "a === 1" }])).toBe(2);
    expect(readFileSync(join(dir, "a.js"), "utf8")).toBe("const a = 1;\nif (a === 1) {}\n");
  });

  it("refuses missing, ambiguous and escaping edits", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.js"), "x x");
    expect(() => applyEdits(dir, [])).toThrow(PatchError);
    expect(() => applyEdits(dir, [{ file: "a.js", find: "y", replace: "z" }])).toThrow(/not found/);
    expect(() => applyEdits(dir, [{ file: "a.js", find: "x", replace: "z" }])).toThrow(/more than once/);
    expect(() => applyEdits(dir, [{ file: "nope.js", find: "x", replace: "z" }])).toThrow(/does not exist/);
    expect(() => safePath(dir, "../outside.js")).toThrow(/outside/);
  });

  it("counts only the differing middle of a change", () => {
    expect(countChangedLines("a\nb\nc", "a\nB\nc")).toBe(2);
    expect(countChangedLines("a", "a\nb")).toBe(1);
    expect(countChangedLines("", "")).toBe(0);
  });

  it("hashes patches stably", () => {
    const edits = [{ file: "a", find: "b", replace: "c" }];
    expect(patchHash(edits)).toBe(patchHash([...edits]));
    expect(patchHash(edits)).not.toBe(patchHash([{ file: "a", find: "b", replace: "d" }]));
  });
});

describe("policy", () => {
  it("accepts a small edit", () => {
    expect(checkPolicy([{ file: "src/a.js", find: "a", replace: "b" }], 2)).toEqual({ ok: true, reasons: [] });
  });

  it("rejects large, sprawling, protected or secret-bearing edits", () => {
    const many = ["a", "b", "c", "d"].map((file) => ({ file, find: "x", replace: "y" }));
    const result = checkPolicy([...many, { file: ".github/workflows/ci.yml", find: "x", replace: "AKIAABCDEFGHIJKLMNOP" }], 99);
    expect(result.ok).toBe(false);
    expect(result.reasons.join("; ")).toMatch(/99 lines.*5 files.*protected path \.github.*secret/);
  });
});

describe("git", () => {
  it("only allows janitor branches", () => {
    expect(branchFor("lint-1")).toBe("night-janitor/lint-1");
    expect(() => assertJanitorBranch("main")).toThrow(/Refusing/);
    expect(() => assertJanitorBranch("night-janitor/../main")).toThrow(/Refusing/);
  });

  it("builds GitHub tree links", () => {
    expect(githubTreeUrl("git@github.com:me/repo.git", "night-janitor/x")).toBe("https://github.com/me/repo/tree/night-janitor/x");
    expect(githubTreeUrl("https://github.com/me/repo", "b")).toBe("https://github.com/me/repo/tree/b");
    expect(githubTreeUrl("https://gitlab.com/me/repo", "b")).toBeUndefined();
  });

  it("commits a patch to its branch once, however often the step re-runs", async () => {
    const repo = await makeRepo({ "a.js": "if (a == 1) {}\n" });
    const worktrees = join(repo, ".wt");
    const edits = [{ file: "a.js", find: "==", replace: "===" }];
    const hash = patchHash(edits);
    const branch = branchFor("lint-1");

    const first = await prepareWorktree(repo, worktrees, "lint-1", "main");
    applyEdits(first, edits);
    const created = await commitToBranch(repo, first, branch, "fix eqeqeq", hash);
    expect(created.created).toBe(true);
    expect(await branchPatchHash(repo, branch)).toBe(hash);

    // A restart redoes the step: a fresh worktree, the same patch, the same branch.
    const second = await prepareWorktree(repo, worktrees, "lint-1", "main");
    applyEdits(second, edits);
    const again = await commitToBranch(repo, second, branch, "fix eqeqeq", hash);
    expect(again).toEqual({ branch, created: false, commit: created.commit });

    expect(await execOk(`git rev-list --count ${branch}`, repo)).toBe("2");
    expect(await execOk("git rev-list --count main", repo)).toBe("1");
    await removeWorktree(repo, second);
    expect(existsSync(second)).toBe(false);
    expect(await branchPatchHash(repo, "night-janitor/none")).toBeUndefined();
  });
});
