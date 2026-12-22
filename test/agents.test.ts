import type { ModelProvider } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import { ModelSetupError, capOutputTokens, createCrewApp, createModelProvider, preflightModel } from "../src/agents.ts";
import { triageItems } from "../src/crews.ts";
import { makeItem } from "./helpers.ts";

const failing = (error: unknown): ModelProvider => functionModel({ id: "test:model", respond: () => { throw error; } });

describe("model setup", () => {
  it("needs no key offline and answers when the model works", async () => {
    expect(await preflightModel(createModelProvider("offline:janitor"))).toMatch(/no key/);
    expect(await preflightModel(functionModel({ id: "test:ok", respond: () => "OK" }))).toMatch(/answered/);
  });

  it("stops before the night on a missing or rejected key", async () => {
    await expect(preflightModel(failing(new Error("No API key for anthropic. Set ANTHROPIC_API_KEY")))).rejects.toBeInstanceOf(ModelSetupError);
    await expect(preflightModel(failing(Object.assign(new Error("unauthorized"), { status: 401 })))).rejects.toBeInstanceOf(ModelSetupError);
  });

  it("stops before the night when credits cannot cover a call", async () => {
    const credits = Object.assign(new Error("This request requires more credits, or fewer max_tokens."), { status: 402 });
    await expect(preflightModel(failing(credits))).rejects.toBeInstanceOf(ModelSetupError);
  });

  it("caps every call's output tokens and passes the rest of the provider through", async () => {
    const seen: (number | undefined)[] = [];
    const inner = functionModel({ id: "test:cap", respond: (request) => { seen.push(request.maxOutputTokens); return "OK"; } });
    const capped = capOutputTokens(inner, 1000);
    const request = { agent: { id: "a", name: "a", instructions: "x", model: "test:cap" }, messages: [{ role: "user" as const, content: "hi" }], tools: [], modalities: ["text" as const] };
    await capped.generate(request);
    await capped.generate({ ...request, maxOutputTokens: 200 });
    await capped.generate({ ...request, maxOutputTokens: 131_072 });
    expect(seen).toEqual([1000, 200, 1000]);
    expect(capped.id).toBe("test:cap");
    expect(capped.supports).toEqual(inner.supports);
  });

  it("only warns on a transient failure", async () => {
    expect(await preflightModel(failing(Object.assign(new Error("overloaded"), { status: 529 })))).toMatch(/transiently/);
  });

  it("rejects an unknown vendor at once", () => {
    expect(() => createModelProvider("nope:model")).toThrow(/Unknown model vendor/);
  });
});

describe("scout triage", () => {
  it("lets the model tighten but never loosen safety, and keeps unknown ids", async () => {
    const items = [
      makeItem({ id: "lint-a", fixable: true }),
      makeItem({ id: "flaky-b", kind: "flaky-test", fixable: false }),
      makeItem({ id: "lint-c", fixable: true })
    ];
    const model = functionModel({
      id: "test:scout",
      respond: () => JSON.stringify({ items: [
        { id: "lint-a", severity: "low", fixable: false, note: "risky" },
        { id: "flaky-b", severity: "high", fixable: true, note: "model wants to fix" }
      ] })
    });
    const triaged = await triageItems(createCrewApp(model), items);
    expect(triaged.map((item) => `${item.id}:${item.severity}:${item.fixable}`)).toEqual(["lint-a:low:false", "flaky-b:high:false", "lint-c:medium:true"]);
    expect(await triageItems(createCrewApp(model), [])).toEqual([]);
  });
});
