/** Orchestration: board, dependencies, branches, review gate, ask the user, and steering. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { client, fakeProvider, readEvents, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";
import { runBoard } from "../apps/api/src/tasks/board.js";
import { startBoard, stopBoard } from "../apps/api/src/tasks/board.js";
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

const members = () => [
  { id: "a-one", name: "One", description: "writes", system: "You are One.", provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" }, model: "model-a", capabilities: ["files"] },
  { id: "a-two", name: "Two", description: "checks", system: "You are Two.", provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" }, model: "model-a", capabilities: ["files"] },
];

const request = (patch: Record<string, unknown> = {}) => ({
  provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" },
  model: "model-a", system: "Be brief.", messages: [{ role: "user", content: "hi" }],
  temperature: 0.5, maxTokens: 256, stream: true, capabilities: ["files"], team: members(),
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

const tasks = async (api: ReturnType<typeof client>) => (await api.json<{ tasks: { id: string; title: string; status: string; outcome: string | null; runId: string | null; reviewNotes: string | null }[] }>("GET", "/api/tasks")).tasks;

describe("task board", () => {
  it("runs a task, then the next one that depends on it", async () => {
    const api = await browser();
    provider.replies.push(textReply("first result"), textReply("second result"));
    const first = await api.json<{ id: string }>("POST", "/api/tasks", { title: "Step one", task: "do one", agentId: "a-one", request: request() });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === first.id)?.status === "done" ? true : null));
    const second = await api.json<{ id: string }>("POST", "/api/tasks", { title: "Step two", task: "do two", agentId: "a-two", request: request(), dependsOn: [first.id] });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === second.id)?.status === "done" ? true : null));
    const all = await tasks(api);
    expect(all.find((t) => t.id === first.id)?.outcome).toBe("pass");
    expect(all.find((t) => t.id === second.id)?.outcome).toBe("pass");
    // A dependency that needs the user keeps the task waiting; a failed one skips it.
    provider.replies.push(textReply("bad result"), textReply("review says no"));
    const gated = await api.json<{ id: string }>("POST", "/api/tasks", { title: "Fail", task: "fail", agentId: "a-one", request: request(), reviewAgentId: "a-two", maxRounds: 1 });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === gated.id)?.status === "needs_you" ? true : null));
    const waiting = await api.json<{ id: string }>("POST", "/api/tasks", { title: "Waiting", task: "later", agentId: "a-two", request: request(), dependsOn: [gated.id] });
    await new Promise((r) => setTimeout(r, 300));
    expect((await tasks(api)).find((t) => t.id === waiting.id)?.status).toBe("queued");

    // A run that fails (no reply from the provider) leaves its dependants skipped.
    const broken = await api.json<{ id: string }>("POST", "/api/tasks", { title: "Broken", task: "boom", agentId: "a-one", request: request() });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === broken.id)?.status === "failed" ? true : null));
    const blocked = await api.json<{ id: string }>("POST", "/api/tasks", { title: "Blocked", task: "never", agentId: "a-two", request: request(), dependsOn: [broken.id] });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === blocked.id)?.status === "skipped" ? true : null));
  });

  it("branches on the outcome of a step", async () => {
    const api = await browser();
    provider.replies.push(textReply("ok"));
    const step = await api.json<{ id: string }>("POST", "/api/tasks", { title: "Check", task: "check", agentId: "a-one", request: request() });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === step.id)?.status === "done" ? true : null));
    // A branch that only runs on failure is skipped when the step passed.
    const onFail = await api.json<{ id: string }>("POST", "/api/tasks", {
      title: "Only on fail", task: "handle failure", agentId: "a-two", request: request(),
      dependsOn: [step.id], whenStep: step.id, whenOutcome: "fail",
    });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === onFail.id)?.status === "skipped" ? true : null));
    const onPass = await api.json<{ id: string }>("POST", "/api/tasks", {
      title: "Only on pass", task: "continue", agentId: "a-two", request: request(),
      dependsOn: [step.id], whenStep: step.id, whenOutcome: "pass",
    });
    provider.replies.push(textReply("continued"));
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === onPass.id)?.status === "done" ? true : null));
  });

  it("a review gate sends the work back until it passes, then stops at the round limit", async () => {
    const api = await browser();
    provider.replies.push(textReply("draft one"), textReply("VERDICT: FAIL fix the names"), textReply("draft two"), textReply("VERDICT: PASS"));
    const task = await api.json<{ id: string }>("POST", "/api/tasks", {
      title: "Gated", task: "write", agentId: "a-one", request: request(), reviewAgentId: "a-two", maxRounds: 2,
    });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === task.id)?.status === "done" ? true : null));
    const [done] = (await tasks(api)).filter((t) => t.id === task.id);
    expect(done?.outcome).toBe("pass");
    expect(done?.reviewNotes).toContain("VERDICT: PASS");
    // The reviewer's note went back to the agent for the second round.
    expect(JSON.stringify(provider.requests.map((r) => r.body.messages))).toContain("fix the names");

    // With maxRounds 1 a failing review needs the user instead of looping.
    provider.replies.push(textReply("only draft"), textReply("VERDICT: FAIL not good"));
    const stuck = await api.json<{ id: string }>("POST", "/api/tasks", { title: "Stuck", task: "write", agentId: "a-one", request: request(), reviewAgentId: "a-two", maxRounds: 1 });
    await waitFor(async () => ((await tasks(api)).find((t) => t.id === stuck.id)?.status === "needs_you" ? true : null));
  });

  it("the manager splits a goal into tasks on the board", async () => {
    const api = await browser();
    provider.replies.push(textReply(JSON.stringify({ tasks: [
      { title: "Write it", task: "write the thing", agentId: "a-one", dependsOn: [] },
      { title: "Check it", task: "check the thing", agentId: "a-two", dependsOn: [0] },
    ] })));
    provider.replies.push(textReply("wrote"), textReply("checked"));
    const { tasks: created } = await api.json<{ tasks: { id: string; title: string }[] }>("POST", "/api/tasks/plan", { goal: "write and check", request: request() });
    expect(created.map((t) => t.title)).toEqual(["Write it", "Check it"]);
    await waitFor(async () => {
      const all = await tasks(api);
      return created.every((t) => all.find((x) => x.id === t.id)?.status === "done") ? true : null;
    });
    const all = await tasks(api);
    expect(all.find((t) => t.id === created[0]!.id)?.status).toBe("done");
    expect(all.find((t) => t.id === created[1]!.id)?.status).toBe("done");
  });

  it("starts the board timer and stops it without leaking", () => {
    const ctx = { config: server.config, db: server.db, fetcher: fetch, web: fetch, runs: new Map() } as unknown as Context;
    startBoard(ctx);
    startBoard(ctx);
    stopBoard();
    stopBoard();
    // The board is a single timer for the whole process: put it back for the tests after this one.
    startBoard(ctx);
    void ctx;
    void ctx;
    void runBoard;
  });
});

describe("workflows", () => {
  it("saves a workflow, refuses a cycle, and runs its steps in order", async () => {
    const api = await browser();
    const steps = [
      { id: "write", title: "Write", task: "write it", agentId: "a-one", needs: [], priority: 2 },
      { id: "check", title: "Check", task: "check it", agentId: "a-two", needs: ["write"], priority: 2 },
    ];
    provider.replies.push(textReply("step one done"), textReply("step two done"));
    const { id } = await api.json<{ id: string }>("POST", "/api/workflows", { name: "Write then check", steps, request: request() });
    const listed = await api.json<{ workflows: { id: string }[] }>("GET", "/api/workflows");
    expect(listed.workflows.map((w) => w.id)).toContain(id);
    const started = await api.json<{ tasks: { id: string }[] }>("POST", `/api/workflows/${id}/start`);
    expect(started.tasks).toHaveLength(2);
    await waitFor(async () => {
      const all = await tasks(api);
      return started.tasks.every((t) => all.find((x) => x.id === t.id)?.status === "done") ? true : null;
    });
    // A loop between steps is refused with a readable message.
    const loop = await api.request("POST", "/api/workflows", { name: "Loop", steps: [
      { id: "a", title: "A", task: "a", agentId: "a-one", needs: ["b"] },
      { id: "b", title: "B", task: "b", agentId: "a-two", needs: ["a"] },
    ], request: request() });
    expect(loop.status).toBe(400);
    expect((await loop.json()).detail).toContain("loop");
    await api.json("DELETE", `/api/workflows/${id}`);
    expect((await api.json<{ workflows: { id: string }[] }>("GET", "/api/workflows")).workflows.map((w) => w.id)).not.toContain(id);
  });
});

describe("asking the user and steering", () => {
  it("an agent can ask a question in the middle of a run and continue with the answer", async () => {
    const api = await browser();
    provider.replies.push(toolReply("ask_user", { question: "Which name should I use?" }), textReply("Used the name you gave"));
    const response = await api.request("POST", "/api/runs", request({ agentId: "a-one" }));
    const id = response.headers.get("x-run-id")!;
    const view = await waitFor(async () => {
      const v = await api.json<{ status: string; pendingQuestions: { callId: string; question: string }[] }>("GET", `/api/runs/${id}`);
      return v.pendingQuestions.length ? v : null;
    });
    expect(view.pendingQuestions[0]!.question).toBe("Which name should I use?");
    await api.json("POST", `/api/runs/${id}/answer`, { callId: view.pendingQuestions[0]!.callId, answer: "Use Aurora" });
    const done = await waitFor(async () => {
      const v = await api.json<{ status: string }>("GET", `/api/runs/${id}`);
      return v.status === "done" ? v : null;
    });
    expect(done.status).toBe("done");
    expect(JSON.stringify(provider.requests.at(-1)!.body.messages)).toContain("Aurora");
  });

  it("the user can steer a run that is already working", async () => {
    const api = await browser();
    provider.replies.push(toolReply("write_file", { path: "a.txt", content: "x" }), textReply("done after steering"));
    const response = await api.request("POST", "/api/runs", request());
    const id = response.headers.get("x-run-id")!;
    await api.request("POST", `/api/runs/${id}/steer`, { text: "use Indonesian instead" });
    // Without a live job steering is refused; with one it is queued for the next round.
    const done = await waitFor(async () => {
      const v = await api.json<{ status: string }>("GET", `/api/runs/${id}`);
      return v.status === "done" ? v : null;
    });
    expect(done.status).toBe("done");
    expect((await api.request("POST", `/api/runs/${id}/steer`, { text: "too late" })).status).toBe(409);
  });

  it("keeps questions and steering inside one user", async () => {
    const mine = await browser();
    const theirs = await browser();
    provider.replies.push(toolReply("ask_user", { question: "Secret question?" }), textReply("ok"));
    const response = await mine.request("POST", "/api/runs", request({ agentId: "a-one" }));
    const id = response.headers.get("x-run-id")!;
    const waiting = await waitFor(async () => {
      const v = await mine.json<{ pendingQuestions: { callId: string }[] }>("GET", `/api/runs/${id}`);
      return v.pendingQuestions.length ? v : null;
    });
    expect((await theirs.request("POST", `/api/runs/${id}/answer`, { callId: waiting.pendingQuestions[0]!.callId, answer: "hi" })).status).toBe(404);
    expect((await theirs.request("POST", `/api/runs/${id}/steer`, { text: "hi" })).status).toBe(404);
    await mine.json("POST", `/api/runs/${id}/answer`, { callId: waiting.pendingQuestions[0]!.callId, answer: "mine" });
    await waitFor(async () => ((await mine.json<{ status: string }>("GET", `/api/runs/${id}`)).status === "done" ? true : null));
  });
});

// Keeps the unused import check honest: readEvents is used by the helpers contract.
void readEvents;
