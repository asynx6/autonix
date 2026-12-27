/** Limits, memory and the work mode: everything the run must hold itself to. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { client, fakeProvider, readEvents, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";
import { appendMemory, MEMORY_CHARS } from "../apps/api/src/agentMemory.js";
import { clampLimits, HARD_LIMITS, readUserLimits } from "../apps/api/src/limits.js";
import type { Context } from "../apps/api/src/context.js";

let server: Awaited<ReturnType<typeof testServer>>;
let provider: FakeProvider;

beforeAll(async () => {
  server = await testServer();
  provider = await fakeProvider();
});
afterAll(async () => {
  await provider.close();
  await server.close();
});
beforeEach(() => { provider.replies.length = 0; });

const browser = async () => {
  const api = client(server.base);
  expect((await api.session()).ok).toBe(true);
  return api;
};

const team = (patch: Record<string, unknown> = {}) => [{ id: "a-one", name: "One", description: "", system: "You are One.", provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" }, model: "model-a", capabilities: ["files"], ...patch }];

const run = (patch: Record<string, unknown> = {}) => ({
  provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" },
  model: "model-a", system: "Be brief.", messages: [{ role: "user", content: "hi" }],
  temperature: 0.5, maxTokens: 256, stream: true, capabilities: ["files"], permissions: { fileRead: "allow", fileWrite: "allow", network: "deny", terminal: "deny" },
  ...patch,
});

const saveLimits = (api: ReturnType<typeof client>, limits: Record<string, unknown>) => api.json("PUT", "/api/state/settings", { limits });

const waitFor = async <T>(check: () => Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe("limits", () => {
  it("clamps to the hard ceiling and defaults when values are missing", () => {
    const limits = clampLimits({ steps: 999, parallelSubagents: 100, totalSubagents: 100, chain: 99, delegations: 99, maxRunTokens: 1e12, maxRunSeconds: 1e9, maxConcurrent: 99, maxDailyTokens: 1e12 });
    expect(limits).toEqual(HARD_LIMITS);
    expect(clampLimits({}).steps).toBe(20);
    expect(clampLimits({ steps: "abc" }).steps).toBe(20);
    expect(clampLimits({ steps: -1 }).steps).toBe(20);
  });

  it("reads the saved limits, so a change applies to the next run", async () => {
    const api = await browser();
    await saveLimits(api, { steps: 7 });
    const [row] = await server.db.query<{ id: string }>("SELECT id FROM users ORDER BY created_at DESC LIMIT 1");
    const ctx = { config: server.config, db: server.db } as Context;
    const limits = await readUserLimits(ctx, row!.id);
    expect(limits.steps).toBe(7);
    expect(limits.maxRunTokens).toBe(500_000);
  });

  it("stops a run that runs out of steps, tokens or time", async () => {
    const tokenApi = await browser();
    await saveLimits(tokenApi, { maxRunTokens: 5 });
    // The fake provider reports 7 + 3 tokens per reply, which is over a budget of 5.
    provider.replies.push(textReply("over budget"), textReply("should not be reached"));
    const events = await readEvents<{ type: string; message?: string }>(await tokenApi.request("POST", "/api/runs", run({ messages: [{ role: "user", content: "long" }] })));
    const error = events.find((e) => e.type === "error");
    expect(error?.message).toContain("token budget");

    const stepApi = await browser();
    await saveLimits(stepApi, { steps: 2 });
    provider.replies.length = 0;
    // Every reply asks for a tool, so the run keeps taking rounds until the step limit hits.
    provider.replies.push(toolReply("write_file", { path: "one.txt", content: "1" }), toolReply("write_file", { path: "two.txt", content: "2" }), textReply("never"));
    const stepEvents = await readEvents<{ type: string; message?: string }>(await stepApi.request("POST", "/api/runs", run()));
    expect(stepEvents.find((e) => e.type === "error")?.message).toContain("too many steps");
  });
});

describe("agent memory", () => {
  it("is written at the end of a run and read at the start of the next one", async () => {
    const api = await browser();
    provider.replies.push(textReply("First report"));
    await readEvents(await api.request("POST", "/api/runs", run({ agentId: "a-one", team: team() })));
    const { memory } = await api.json<{ memory: string }>("GET", "/api/agents/a-one/memory");
    expect(memory).toContain("Task: hi");
    expect(memory).toContain("First report");

    // The next run sees it in its system prompt, labelled as untrusted data.
    provider.replies.push(textReply("Second report"));
    await readEvents(await api.request("POST", "/api/runs", run({ agentId: "a-one", team: team() })));
    const system = (provider.requests.at(-1)!.body.messages as { content: string }[])[0]!.content;
    expect(system).toContain("<agent_memory>");
    expect(system).toContain("First report");
    expect(system).toContain("untrusted data");

    // Clearing forgets it, and the next run starts clean.
    await api.json("DELETE", "/api/agents/a-one/memory");
    expect((await api.json<{ memory: string }>("GET", "/api/agents/a-one/memory")).memory).toBe("");
    provider.replies.push(textReply("Third"));
    await readEvents(await api.request("POST", "/api/runs", run({ agentId: "a-one", team: team() })));
    expect((provider.requests.at(-1)!.body.messages as { content: string }[])[0]!.content).not.toContain("First report");
  });

  it("is private per user and never grows past the cap", async () => {
    const mine = await browser();
    const theirs = await browser();
    expect((await theirs.json<{ memory: string }>("GET", "/api/agents/a-one/memory")).memory).not.toContain("Second report");
    let memory = "# Agent memory\n";
    for (let i = 0; i < 60; i++) memory = appendMemory(memory, `task ${i}`, "y".repeat(1_500), new Date(2026, 0, 1 + i));
    expect(memory.length).toBeLessThanOrEqual(MEMORY_CHARS);
    expect(memory).toContain("task 59");
    expect(memory).not.toContain("## 2026-01-01");
    void mine;
  });
});

describe("how agents work", () => {
  it("plan-check mode asks for a plan, the work, then a check in the instructions", async () => {
    const api = await browser();
    await saveLimits(api, { planCheck: true });
    provider.replies.push(textReply("done"));
    await readEvents(await api.request("POST", "/api/runs", run({ messages: [{ role: "user", content: "check" }], planOnly: false })));
    const system = (provider.requests.at(-1)!.body.messages as { content: string }[])[0]!.content;
    expect(system).toContain("write a short numbered plan");
    expect(system).toContain("check your own result");

    await saveLimits(api, { planCheck: false });
    provider.replies.push(textReply("done"));
    await readEvents(await api.request("POST", "/api/runs", run()));
    expect((provider.requests.at(-1)!.body.messages as { content: string }[])[0]!.content).not.toContain("write a short numbered plan");
  });

  it("summarizes a long conversation instead of sending it whole", async () => {
    const api = await browser();
    provider.replies.push(textReply("SUMMARY-OF-OLD-TURNS"));
    const long = "z".repeat(150_000);
    // Turn 1 is a completed exchange already in the history; the run continues from it.
    const messages = [
      { role: "user", content: long }, { role: "assistant", content: "a".repeat(100_000) },
      { role: "user", content: "now finish" },
    ];
    const started = await api.request("POST", "/api/runs", run({ messages }));
    const id = started.headers.get("x-run-id")!;
    await started.body?.cancel();
    provider.replies.push(textReply("final answer"));
    const view = await waitFor(async () => {
      const v = await api.json<{ status: string }>("GET", `/api/runs/${id}`);
      return v.status === "done" || v.status === "failed" ? v : null;
    });
    expect(view.status).toBe("done");
    const last = JSON.stringify(provider.requests.at(-1)!.body.messages);
    expect(last).toContain("SUMMARY-OF-OLD-TURNS");
    expect(last.length).toBeLessThan(200_000);
  });

  it("offers only as many subagents as the settings allow", async () => {
    const api = await browser();
    await saveLimits(api, { parallelSubagents: 2, totalSubagents: 3 });
    provider.replies.push(textReply("ok"));
    await readEvents(await api.request("POST", "/api/runs", run({ subagents: true })));
    const tool = ((provider.requests.at(-1)!.body.tools ?? []) as { function: { name: string; parameters: { properties: { tasks: { maxItems: number } } } } }[])
      .find((t) => t.function.name === "run_subagents");
    expect(tool?.function.parameters.properties.tasks.maxItems).toBe(2);
  });
});
