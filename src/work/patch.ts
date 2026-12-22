import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { FileEdit } from "../types.ts";

export class PatchError extends Error {
  override readonly name = "PatchError";
}

/** Resolve a repo-relative path, refusing anything that escapes the repo. */
export function safePath(root: string, file: string): string {
  const full = resolve(root, file);
  const rel = relative(root, full);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new PatchError(`Path "${file}" is outside the repository.`);
  return full;
}

const lines = (text: string): string[] => (text === "" ? [] : text.split(/\r?\n/));

/** Lines removed plus lines added, ignoring a shared prefix and suffix. */
export function countChangedLines(before: string, after: string): number {
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return endA - start + (endB - start);
}

/** Apply find/replace edits; each `find` must appear exactly once. Returns the number of lines changed. */
export function applyEdits(root: string, edits: readonly FileEdit[]): number {
  if (edits.length === 0) throw new PatchError("The patch has no edits.");
  let changed = 0;
  for (const edit of edits) {
    const path = safePath(root, edit.file);
    if (!existsSync(path)) throw new PatchError(`File "${edit.file}" does not exist.`);
    const content = readFileSync(path, "utf8");
    const first = content.indexOf(edit.find);
    if (edit.find === "" || first === -1) throw new PatchError(`Text to replace was not found in ${edit.file}.`);
    if (content.indexOf(edit.find, first + 1) !== -1) throw new PatchError(`Text to replace appears more than once in ${edit.file}; include more context.`);
    writeFileSync(path, content.slice(0, first) + edit.replace + content.slice(first + edit.find.length), "utf8");
    changed += countChangedLines(edit.find, edit.replace);
  }
  return changed;
}

/** A stable short hash of a patch, used to recognise a branch that already carries it. */
export function patchHash(edits: readonly FileEdit[]): string {
  return createHash("sha256").update(JSON.stringify(edits)).digest("hex").slice(0, 12);
}
