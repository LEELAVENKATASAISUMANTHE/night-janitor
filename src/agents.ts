import { agent, createOmega, createProviderFromModel, type ModelProvider, type OmegaApp } from "@future-agi/omega-core";
import { offlineModel } from "./offline.ts";

export const AGENT_IDS = { scout: "scout", fixer: "fixer", reviewer: "reviewer", reporter: "reporter" } as const;

const SCOUT = `You are the Scout of an overnight maintenance crew. Automated scanners found issues in a repository.
Triage each one: severity (high = broken build/tests or likely bug, medium = real but contained, low = cosmetic or housekeeping),
and fixable = true only when a small (at most 20 changed lines), local, behaviour-preserving patch is very likely.
Keep every id exactly as given. Never invent, merge or drop items. Add a one-line note per item.`;

const FIXER = `You are the Fixer. You get exactly one issue and the relevant source. Produce the smallest patch that fixes it.
Rules: each edit is a find/replace where "find" is text copied exactly from the file and appears exactly once in it (include
enough surrounding text to be unique); keep changes under 20 lines; do not weaken or delete tests to make them pass unless the
test itself is wrong; never touch lockfiles, CI config, environment files or secrets. If you cannot fix it safely, return an
empty "edits" array and say why in "summary". If you receive feedback from a failed attempt, use it.`;

const REVIEWER = `You are the Reviewer, the last check before a patch lands on a branch for humans. Be strict.
Reject when: there are no edits, tests did not pass, the change does more than the issue needs, it hides a failure (skips or
weakens a test), changes public behaviour, or looks risky. Approve only small, obviously correct, behaviour-preserving fixes.
Give the risk level and a one-sentence reason a maintainer can read in the morning.`;

const REPORTER = `You are the Reporter. You write for a developer reading over morning coffee: plain, specific, no hype.
Use only the facts you are given. Never invent numbers, branches or issues.`;

/** OMEGA_MODEL as "vendor:model"; the key comes from the vendor's env var. "offline:*" needs no key. */
export function createModelProvider(spec: string): ModelProvider {
  if (spec.startsWith("offline:")) return offlineModel(spec);
  return createProviderFromModel(spec);
}

/** Thrown when the model can never work tonight (no key, bad key): stop before the night starts. */
export class ModelSetupError extends Error {
  override readonly name = "ModelSetupError";
}

/**
 * One tiny call before the night begins, so a missing or wrong API key fails now, in front of you,
 * not at 2 AM. A transient error (network, overload) is reported but does not block the start.
 */
export async function preflightModel(provider: ModelProvider): Promise<string> {
  if (provider.id.startsWith("offline:")) return "offline model: no key needed";
  try {
    await provider.generate({
      agent: { id: "preflight", name: "Preflight", instructions: "Reply with OK.", model: provider.id },
      messages: [{ role: "user", content: "Reply with OK." }],
      tools: [],
      modalities: ["text"],
      maxOutputTokens: 16
    });
    return `model ${provider.id} answered`;
  } catch (error) {
    const status = (error as { status?: number }).status;
    const message = error instanceof Error ? error.message : String(error);
    if (/no api key/i.test(message) || status === 401 || status === 403 || status === 404) throw new ModelSetupError(message);
    return `model ${provider.id} preflight failed transiently (${message.slice(0, 120)}); the night will retry`;
  }
}

export function createCrewApp(provider: ModelProvider): OmegaApp {
  const model = provider.id;
  return createOmega({
    providers: [provider],
    agents: [
      agent({ id: AGENT_IDS.scout, name: "Scout", instructions: SCOUT, model }),
      agent({ id: AGENT_IDS.fixer, name: "Fixer", instructions: FIXER, model }),
      agent({ id: AGENT_IDS.reviewer, name: "Reviewer", instructions: REVIEWER, model }),
      agent({ id: AGENT_IDS.reporter, name: "Reporter", instructions: REPORTER, model })
    ]
  });
}
