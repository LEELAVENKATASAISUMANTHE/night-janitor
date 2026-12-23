import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileOk } from "../exec.ts";

export interface SourceFile {
  readonly path: string;
  readonly text: string;
}

export interface TrackedFiles {
  /** Every tracked path, including ones that were not read. */
  readonly paths: string[];
  readonly files: SourceFile[];
  /** Text we could not look at because the file is over the size limit. */
  readonly tooLarge: string[];
}

const MAX_FILE_BYTES = 512 * 1024;
const MAX_LISTING = 100_000_000;
const SKIP = /(^|\/)(node_modules|vendor|third_party)\/|\.min\.(js|css)$|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const BINARY = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tgz|bz2|xz|7z|jar|war|class|exe|dll|so|dylib|wasm|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|wav|ogg|psd|sqlite|db)$/i;

/**
 * Read the repo's tracked text files. Nothing in the repo is executed. Symlinks are skipped: in an
 * untrusted repo one could point at a private file elsewhere on this machine.
 */
export async function readTrackedFiles(repo: string): Promise<TrackedFiles> {
  const listed = await execFileOk("git", ["-c", "core.fsmonitor=false", "ls-files", "-z"], repo, { maxOutput: MAX_LISTING });
  const paths = [...new Set(listed.split("\0").filter(Boolean))];
  const files: SourceFile[] = [];
  const tooLarge: string[] = [];
  for (const path of paths) {
    if (SKIP.test(path) || BINARY.test(path)) continue;
    const full = join(repo, path);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    if (stat.size > MAX_FILE_BYTES) {
      tooLarge.push(path);
      continue;
    }
    const text = readFileSync(full, "utf8");
    if (!text.includes("\0")) files.push({ path, text });
  }
  return { paths, files, tooLarge };
}
