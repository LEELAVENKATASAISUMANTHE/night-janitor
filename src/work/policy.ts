import type { FileEdit } from "../types.ts";

export const POLICY = {
  maxLinesChanged: 20,
  maxFiles: 3
} as const;

const PROTECTED_PATHS = [
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.github\//,
  /(^|\/)\.env/,
  /(^|\/)(package-lock|pnpm-lock|yarn)\.(json|yaml|lock)$/,
  /\.(pem|key|p12|pfx)$/i
];

const SECRET_PATTERNS = [/AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\b(sk|ghp|xox[bp])[-_][A-Za-z0-9_-]{16,}/];

export interface PolicyResult {
  readonly ok: boolean;
  readonly reasons: string[];
}

/** Hard rules no model can talk its way past: small, few files, no protected paths, no secrets. */
export function checkPolicy(edits: readonly FileEdit[], linesChanged: number): PolicyResult {
  const reasons: string[] = [];
  const files = new Set(edits.map((edit) => edit.file.replaceAll("\\", "/")));
  if (linesChanged > POLICY.maxLinesChanged) reasons.push(`changes ${linesChanged} lines (limit ${POLICY.maxLinesChanged})`);
  if (files.size > POLICY.maxFiles) reasons.push(`touches ${files.size} files (limit ${POLICY.maxFiles})`);
  for (const file of files) {
    if (PROTECTED_PATHS.some((pattern) => pattern.test(file))) reasons.push(`edits protected path ${file}`);
  }
  if (edits.some((edit) => SECRET_PATTERNS.some((pattern) => pattern.test(edit.replace)))) reasons.push("adds something that looks like a secret");
  return { ok: reasons.length === 0, reasons };
}
