import type { WorkItem } from "../types.ts";
import { itemId } from "./fingerprint.ts";

interface Outdated {
  readonly current?: string;
  readonly wanted?: string;
  readonly latest?: string;
}

const major = (version: string | undefined): number => Number((version ?? "").replace(/^[^\d]*/, "").split(".")[0]);

/** `npm outdated --json` as work items. Bumps touch the lockfile, so they always go to a human. */
export function outdatedItems(stdout: string, at: string): WorkItem[] {
  if (stdout.trim() === "") return [];
  const parsed = JSON.parse(stdout) as Record<string, Outdated>;
  return Object.entries(parsed).map(([name, info]): WorkItem => {
    const behindMajor = major(info.latest) > major(info.current);
    return {
      id: itemId("outdated-dep", name, info.latest ?? ""),
      kind: "outdated-dep",
      title: `${name} ${info.current ?? "(missing)"} → ${info.latest ?? "?"}`,
      detail: `Installed ${info.current ?? "none"}, wanted ${info.wanted ?? "?"}, latest ${info.latest ?? "?"}.` +
        (behindMajor ? " Major version behind: check the changelog for breaking changes." : ` Safe bump: npm install ${name}@${info.wanted ?? info.latest}`),
      rule: behindMajor ? "major" : "minor",
      severity: behindMajor ? "medium" : "low",
      fixable: false,
      foundAt: at
    };
  });
}
