import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execOk } from "../src/exec.ts";
import { tempDir } from "./helpers.ts";

/** A throwaway git repo with one commit on `main`. */
export async function makeRepo(files: Record<string, string>): Promise<string> {
  const repo = tempDir("janitor-repo-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  await execOk("git init -q -b main", repo);
  await execOk("git add -A", repo);
  await execOk('git -c user.name=t -c user.email=t@t commit -q -m init', repo);
  return repo;
}
