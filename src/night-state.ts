import { join } from "node:path";
import { readJson, writeJsonAtomic } from "./json-file.ts";

/** The night's own checkpoint: when it started, when it must end, how far the loop got. */
export interface NightState {
  readonly nightId: string;
  readonly startedAt: string;
  readonly endAt: string;
  readonly repo: string;
  readonly model: string;
  scans: number;
  lastScanAt?: string;
  restarts: number;
  finishedAt?: string;
}

export class NightStateStore {
  readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, "night.json");
  }

  load(): NightState | undefined {
    return readJson<NightState | undefined>(this.path, undefined);
  }

  save(state: NightState): NightState {
    writeJsonAtomic(this.path, state);
    return state;
  }

  update(patch: Partial<NightState>): NightState {
    const current = this.load();
    if (!current) throw new Error("No night has been started.");
    return this.save({ ...current, ...patch });
  }
}
