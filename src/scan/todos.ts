import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { WorkItem } from "../types.ts";
import { itemId } from "./fingerprint.ts";

// Only markers inside a code comment count (//, #, /*, *, <!--, --), not the word in prose or strings.
const MARKER = /(?:\/\/|#|\/\*|^\s*\*|<!--|--) ?\b(TODO|FIXME|HACK|XXX)\b:?(.*)$/;
const COMMENT_END = /(\*\/|-->)$/;
const TEXT_FILE = /\.(c|cc|cpp|cs|css|go|h|html|java|js|jsx|kt|mjs|cjs|php|py|rb|rs|scss|sh|sql|swift|ts|tsx|vue|ya?ml)$/i;
const MAX_FILE_BYTES = 512 * 1024;

/** Find TODO / FIXME / HACK / XXX comments in tracked source files. */
export function findTodos(root: string, files: readonly string[], at: string): WorkItem[] {
  const items: WorkItem[] = [];
  for (const file of files) {
    if (!TEXT_FILE.test(file) || file.includes("node_modules/")) continue;
    const path = join(root, file);
    const size = statSync(path, { throwIfNoEntry: false })?.size;
    if (size === undefined || size > MAX_FILE_BYTES) continue;
    readFileSync(path, "utf8").split(/\r?\n/).forEach((text, index) => {
      const match = MARKER.exec(text);
      if (!match) return;
      const marker = match[1];
      const note = match[2].trim().replace(COMMENT_END, "").replace(/^-\s*/, "").trim();
      items.push({
        id: itemId("todo", file, marker, note),
        kind: "todo",
        title: `${marker} in ${file}:${index + 1}`,
        detail: note || text.trim(),
        file,
        line: index + 1,
        rule: marker,
        severity: marker === "TODO" ? "low" : "medium",
        fixable: false,
        foundAt: at
      });
    });
  }
  return items;
}
