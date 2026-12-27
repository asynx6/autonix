/** Quality: instruction versions with diff and restore, scored test runs, fallback model, import/export. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { client, fakeProvider, readEvents, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";
import { diffTexts } from "../apps/api/src/quality/versions.js";
import { parseVerdict } from "../apps/api/src/quality/evals.js";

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

const model = () => ({ name: "Test", baseUrl: provider.url, apiKey: "test-key" });
const snapshot = (patch: Record<string, unknown> = {}) => ({
  name: "Writer", description: "Writes things", instructions: "Line one\nLine two", tools: ["files"], model: "p1::model-a", fallbackModel: "", ...patch,
});

describe("versions", () => {
  it("keeps a numbered version per save, diffs two of them, and restores an old snapshot", async () => {
    const api = await browser();
    await api.json("POST", "/api/agents/v-test/versions", snapshot());
    await api.json("POST", "/api/agents/v-test/versions", snapshot({ instructions: "Line one\nLine two changed\nLine three" }));
    const { versions } = await api.json<{ versions: { version: number; instructions: string }[] }>("GET", "/api/agents/v-test/versions");
    expect(versions.map((v) => v.version)).toEqual([2, 1]);
    expect(versions[0]!.instructions).toContain("changed");

    const diff = await api.json<{ from: number; to: number; lines: { kind: string; text: string }[] }>("GET", "/api/agents/v-test/versions/diff");
    expect(diff.from).toBe(1);
    expect(diff.to).toBe(2);
    expect(diff.lines.some((l) => l.kind === "added" && l.text === "Line two changed")).toBe(true);
    expect(diff.lines.some((l) => l.kind === "removed" && l.text === "Line two")).toBe(true);
    expect(diff.lines.some((l) => l.kind === "same" && l.text === "Line one")).toBe(true);

    const restored = await api.json<{ restore: { instructions: string; tools: string[] } }>("POST", "/api/agents/v-test/versions/1/restore");
    expect(restored.restore.instructions).toBe("Line one\nLine two");

    const old = await api.json<{ instructions: string }>("GET", "/api/agents/v-test/versions/1");
    expect(old.instructions).toBe("Line one\nLine two");
    const missing = await api.request("GET", "/api/agents/v-test/versions/99");
    expect(missing.status).toBe(404);
  });

  it("diffTexts marks added, removed and same lines in order", () => {
    const lines = diffTexts("a\nb\nc", "a\nc\nd");
    expect(lines).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "same", text: "c" },
      { kind: "added", text: "d" },
    ]);
    expect(diffTexts("", "x")).toEqual([{ kind: "added", text: "x" }]);
    expect(diffTexts("x", "x")).toEqual([{ kind: "same", text: "x" }]);
  });

  it("versions and diffs of one account are invisible to another", async () => {
    const api = await browser();
    await api.json("POST", "/api/agents/mine/versions", snapshot());
    const other = await browser();
    const { versions } = await other.json<{ versions: unknown[] }>("GET", "/api/agents/mine/versions");
    expect(versions).toHaveLength(0);
  });
});

describe("scored test runs", () => {
  it("runs the agent and scores its answer with the judge reply, storing the result", async () => {
    const api = await browser();
    await api.json("POST", "/api/agents/e-test/versions", snapshot({ instructions: "You write haiku." }));
    provider.replies.push(textReply("Silent server hums\nlogs scroll past the midnight lamp\nthe deploy is green"), textReply("{\"score\": 87, \"notes\": \"Good haiku, on topic.\"}"));
    const result = await api.json<{ score: number; notes: string; answer: string; version: number; inputTokens: number; outputTokens: number }>("POST", "/api/agents/e-test/evals", {
      provider: model(), model: "model-a", task: "Write a haiku about deploys", rubric: "Mentions deploy and is 5-7-5",
    });
    expect(result.score).toBe(87);
    expect(result.notes).toContain("Good haiku");
    expect(result.answer).toContain("deploy is green");
    expect(result.version).toBe(1);
    expect(result.inputTokens + result.outputTokens).toBeGreaterThan(0);

    // The judge saw the rubric and the answer; the agent saw its own instructions.
    const calls = provider.requests.map((r) => (r.body.messages as { role: string; content: string }[]).map((m) => m.content).join("\n"));
    expect(calls.some((c) => c.includes("You write haiku."))).toBe(true);
    expect(calls.some((c) => c.includes("5-7-5") && c.includes("deploy is green"))).toBe(true);

    const { evals } = await api.json<{ evals: { score: number }[] }>("GET", "/api/agents/e-test/evals");
    expect(evals).toHaveLength(1);
    expect(evals[0]!.score).toBe(87);
    const removed = await api.request("DELETE", `/api/agents/e-test/evals/${(await api.json<{ evals: { id: string }[] }>("GET", "/api/agents/e-test/evals")).evals[0]!.id}`);
    expect(removed.status).toBe(200);
  });

  it("scores an unreadable judge reply as 0 with a note, and can compare a chosen older version", async () => {
    const api = await browser();
    await api.json("POST", "/api/agents/e-two/versions", snapshot({ instructions: "v1" }));
    await api.json("POST", "/api/agents/e-two/versions", snapshot({ instructions: "v2" }));
    provider.replies.push(textReply("answer one"), textReply("no json here"));
    const low = await api.json<{ score: number; notes: string; version: number }>("POST", "/api/agents/e-two/evals", { provider: model(), model: "model-a", task: "t", version: 1 });
    expect(low.score).toBe(0);
    expect(low.notes).toContain("no json here");
    expect(low.version).toBe(1);
    provider.replies.push(textReply("answer two"), textReply("```json\n{\"score\": 150, \"notes\": \"capped\"}\n```"));
    const high = await api.json<{ score: number }>("POST", "/api/agents/e-two/evals", { provider: model(), model: "model-a", task: "t", version: 2 });
    expect(high.score).toBe(100);
  });

  it("parseVerdict handles fences, clamps and rejects garbage", () => {
    expect(parseVerdict("{\"score\": 60, \"notes\": \"ok\"}")).toEqual({ score: 60, notes: "ok" });
    expect(parseVerdict("prefix {\"score\": -5} suffix")).toEqual({ score: 0, notes: "" });
    expect(parseVerdict("not json")).toBeNull();
  });
});

describe("fallback model", () => {
  it("uses the fallback once when the main model fails before writing anything", async () => {
    const api = await browser();
    // The provider retries a 500 once, so the main model needs two failures before the fallback is tried.
    provider.replies.push((res) => res.writeHead(500).end(), (res) => res.writeHead(500).end(), textReply("answered by the fallback"));
    const events = await readEvents<{ type: string; label?: string }>(await api.request("POST", "/api/runs", {
      provider: model(), model: "model-a", fallbackModel: "model-b", system: "Be brief.",
      messages: [{ role: "user", content: "hi" }], temperature: 0.5, maxTokens: 128, stream: true,
      capabilities: ["files"], permissions: { fileRead: "allow", fileWrite: "deny", network: "deny", terminal: "deny" },
    }));
    expect(events.some((e) => e.type === "step" && String(e.label).includes("Falling back"))).toBe(true);
    expect(events.some((e) => e.type === "done")).toBe(true);
    const models = provider.requests.map((r) => r.body.model);
    expect(models).toContain("model-b");
  });

  it("does not retry the fallback when both fail", async () => {
    const api = await browser();
    provider.replies.push((res) => res.writeHead(500).end(), (res) => res.writeHead(500).end());
    const events = await readEvents<{ type: string }>(await api.request("POST", "/api/runs", {
      provider: model(), model: "model-a", fallbackModel: "model-b", system: "Be brief.",
      messages: [{ role: "user", content: "hi" }], temperature: 0.5, maxTokens: 128, stream: true,
      capabilities: ["files"], permissions: { fileRead: "allow", fileWrite: "deny", network: "deny", terminal: "deny" },
    }));
    expect(events.some((e) => e.type === "done")).toBe(true);
    // The fallback is tried once (the provider itself retries a 500), never in a loop.
    expect(provider.requests.filter((r) => r.body.model === "model-b").length).toBeLessThanOrEqual(4);
    expect(events.filter((e) => e.type === "step" && String((e as { label?: string }).label).includes("Falling back")).length).toBeLessThanOrEqual(1);
  });
});

describe("import and export", () => {
  it("exports without secrets and imports as new agents", async () => {
    const api = await browser();
    await api.json("POST", "/api/agents/exp-one/versions", snapshot({ instructions: "Keep it short." }));
    const exported = await api.json<{ format: string; agents: { name: string; instructions: string }[] }>("GET", "/api/agents/export?ids=exp-one");
    expect(exported.format).toBe("autonix-agent");
    expect(exported.agents[0]!.name).toBe("Writer");
    const text = JSON.stringify(exported);
    expect(text).not.toContain("apiKey");
    expect(text).not.toContain("test-key");
    expect(text).not.toContain(provider.url);

    const imported = await api.json<{ imported: { id: string; name: string }[]; count: number }>("POST", "/api/agents/import", exported);
    expect(imported.count).toBe(1);
    expect(imported.imported[0]!.id).not.toBe("exp-one");
    expect(imported.imported[0]!.name).toBe("Writer");
    const { versions } = await api.json<{ versions: { instructions: string }[] }>("GET", `/api/agents/${imported.imported[0]!.id}/versions`);
    expect(versions[0]!.instructions).toBe("Keep it short.");
  });

  it("rejects a file that is not an agent export", async () => {
    const api = await browser();
    const bad = await api.request("POST", "/api/agents/import", { format: "something-else", agents: [] });
    expect(bad.status).toBe(400);
  });
});

describe("agent runs still work with the new fields", () => {
  it("a normal run keeps its behavior", async () => {
    const api = await browser();
    provider.replies.push(toolReply("list_files", {}), textReply("all done"));
    const events = await readEvents<{ type: string }>(await api.request("POST", "/api/runs", {
      provider: model(), model: "model-a", system: "Be brief.",
      messages: [{ role: "user", content: "list" }], temperature: 0.5, maxTokens: 128, stream: true,
      capabilities: ["files"], permissions: { fileRead: "allow", fileWrite: "deny", network: "deny", terminal: "deny" },
    }));
    expect(events.some((e) => e.type === "done")).toBe(true);
  });
});
