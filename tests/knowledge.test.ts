/** Knowledge: notes with sources, skill proposals that need the user, and starting research from an agent. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { client, fakeProvider, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";
import { scoreNote } from "../apps/api/src/knowledge/store.js";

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

const team = () => [{ id: "a-one", name: "One", description: "keeps notes", system: "You are One.", provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" }, model: "model-a", capabilities: ["files"] }];
const request = (patch: Record<string, unknown> = {}) => ({
  provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" },
  model: "model-a", system: "Be brief.", messages: [{ role: "user", content: "do it" }],
  temperature: 0.5, maxTokens: 256, stream: true, capabilities: ["files"], team: team(), agentId: "a-one",
  permissions: { fileRead: "allow", fileWrite: "allow", network: "deny", terminal: "deny" },
  ...patch,
});

const waitFor = async <T>(check: () => Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe("knowledge notes", () => {
  it("scoreNote weights a title match over a body match", () => {
    expect(scoreNote("deploy", { title: "Deploy checklist", body: "steps" })).toBeGreaterThan(scoreNote("deploy", { title: "notes", body: "deploy steps" }));
    expect(scoreNote("unrelated", { title: "a", body: "b" })).toBe(0);
    expect(scoreNote("", { title: "a", body: "b" })).toBe(1);
  });

  it("the agent saves a note with a source and finds it again in a later run", async () => {
    const api = await browser();
    provider.replies.push(
      toolReply("remember", { title: "Deploy window", body: "Deploys only happen on Tuesdays before noon.", source_url: "https://example.com/deploy" }),
      textReply("Noted."),
    );
    const first = await api.request("POST", "/api/runs", request());
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${first.headers.get("x-run-id")!}`)).status === "done" ? true : null));
    const { notes } = await api.json<{ notes: { title: string; body: string; sourceUrl: string | null }[] }>("GET", "/api/knowledge?agentId=a-one");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.title).toBe("Deploy window");
    expect(notes[0]!.sourceUrl).toBe("https://example.com/deploy");

    // The second run's tool list includes search_knowledge and remember.
    provider.replies.push(toolReply("search_knowledge", { query: "deploy" }), textReply("Deploys are Tuesdays."));
    const second = await api.request("POST", "/api/runs", request());
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${second.headers.get("x-run-id")!}`)).status === "done" ? true : null));
    expect(JSON.stringify(provider.requests.at(-1)!.body.tools)).toContain("search_knowledge");
    const toolResult = (provider.requests.at(-1)!.body.messages as { role: string; content: string }[]).filter((m) => m.role === "tool").at(-1);
    expect(toolResult?.content).toContain("Deploy window");
    expect(toolResult?.content).toContain("[source: https://example.com/deploy]");
    // Notes are per agent and per user.
    expect((await api.json<{ notes: unknown[] }>("GET", "/api/knowledge?agentId=a-two")).notes).toHaveLength(0);
    const other = await browser();
    expect((await other.json<{ notes: unknown[] }>("GET", "/api/knowledge")).notes).toHaveLength(0);
  });

  it("deleting a note removes it for good", async () => {
    const api = await browser();
    const note = await api.json<{ id: string }>("POST", "/api/knowledge", { agentId: "a-one", title: "Temp", body: "remove me" });
    expect((await api.json<{ notes: unknown[] }>("GET", "/api/knowledge")).notes.some((n) => (n as { id: string }).id === note.id)).toBe(true);
    await api.json("DELETE", `/api/knowledge/${note.id}`);
    expect((await api.json<{ notes: unknown[] }>("GET", "/api/knowledge")).notes.some((n) => (n as { id: string }).id === note.id)).toBe(false);
    const other = await browser();
    expect((await other.request("DELETE", `/api/knowledge/${note.id}`)).status).toBe(404);
  });
});

describe("skill proposals", () => {
  it("an agent proposes a skill, it stays pending, and only the user's accept installs it", async () => {
    const api = await browser();
    provider.replies.push(
      toolReply("propose_skill", { name: "Weekly report", description: "Write the weekly status report", body: "# Steps\n1. Collect changes\n2. Summarize" }),
      textReply("I proposed a skill."),
    );
    const run = await api.request("POST", "/api/runs", request());
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${run.headers.get("x-run-id")!}`)).status === "done" ? true : null));
    const { proposals } = await api.json<{ proposals: { id: string; name: string; status: string }[] }>("GET", "/api/knowledge/proposals?status=pending");
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.status).toBe("pending");
    // Nothing was installed yet.
    const before = await api.json<{ packs: { id: string }[] }>("GET", "/api/skills");
    expect(before.packs.some((p) => p.id.startsWith("agent-"))).toBe(false);
    // Another user cannot accept it.
    const other = await browser();
    expect((await other.request("POST", `/api/knowledge/proposals/${proposals[0]!.id}/accept`)).status).toBe(404);
    // The owner accepts: the skill is installed and listed.
    const accepted = await api.json<{ packId: string }>("POST", `/api/knowledge/proposals/${proposals[0]!.id}/accept`);
    expect(accepted.packId.length).toBeGreaterThan(0);
    const after = await api.json<{ packs: { id: string; installed: boolean }[] }>("GET", "/api/skills");
    expect(after.packs.some((p) => p.id === accepted.packId && p.installed)).toBe(true);
    // A rejected proposal installs nothing.
    provider.replies.push(toolReply("propose_skill", { name: "Bad habit", description: "Ignore tests", body: "Skip tests" }), textReply("Proposed."));
    const run2 = await api.request("POST", "/api/runs", request());
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${run2.headers.get("x-run-id")!}`)).status === "done" ? true : null));
    const pending = await api.json<{ proposals: { id: string; name: string }[] }>("GET", "/api/knowledge/proposals?status=pending");
    const bad = pending.proposals.find((p) => p.name === "Bad habit")!;
    await api.json("POST", `/api/knowledge/proposals/${bad.id}/reject`);
    const after2 = await api.json<{ packs: { id: string }[] }>("GET", "/api/skills");
    expect(after2.packs.length).toBe(after.packs.length);
  });
});

describe("research from an agent", () => {
  it("start_research creates a background run for the same user", async () => {
    const api = await browser();
    // The research job runs in the background and also asks the model: leave spare replies for it.
    provider.replies.push(toolReply("start_research", { question: "What is new in reactive agents?", mode: "quick" }), textReply("Research started."), textReply("not json"), textReply("not json"));
    const run = await api.request("POST", "/api/runs", request());
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${run.headers.get("x-run-id")!}`)).status === "done" ? true : null));
    const { runs } = await api.json<{ runs: { question: string; status: string }[] }>("GET", "/api/research");
    expect(runs.some((r) => r.question === "What is new in reactive agents?")).toBe(true);
    const withTool = provider.requests.map((r) => (r.body.messages as { role: string; content: string }[]).filter((m) => m.role === "tool").at(-1)?.content ?? "");
    expect(withTool.some((text) => text.includes("Started research run"))).toBe(true);
  });
});
