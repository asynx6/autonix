/** Runs as jobs: stored, replayed, resumed after a disconnect, stoppable, and private per user. */
import type { ServerResponse } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { client, fakeProvider, readEvents, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";

type Event = { type: string; seq?: number; delta?: string; status?: string; id?: string; callId?: string; runId?: string; message?: string; label?: string };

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

const team = () => [{ id: "a-one", name: "One", description: "", system: "You are One.", provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" }, model: "model-a", capabilities: [] }];

const run = (patch: Record<string, unknown> = {}) => ({
  provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" },
  model: "model-a", system: "Be brief.", messages: [{ role: "user", content: "hi" }],
  temperature: 0.5, maxTokens: 256, stream: true, capabilities: [],
  permissions: { fileRead: "allow", fileWrite: "ask", network: "ask", terminal: "ask" },
  ...patch,
});

/** Starts a run, closes the tab at once, and returns its server id. */
const startAndClose = async (api: ReturnType<typeof client>, body: unknown): Promise<string> => {
  const response = await api.request("POST", "/api/runs", body);
  const id = response.headers.get("x-run-id");
  expect(id).toBeTruthy();
  await response.body?.cancel();
  return id!;
};

const waitFor = async <T>(check: () => Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for the run");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

interface RunView { id: string; status: string; error: string | null; events: Event[]; inputTokens: number; outputTokens: number; pendingApprovals: { callId: string; title: string; description: string }[] }

describe("runs in the background", () => {
  it("keeps going when the viewer closes the tab, then replays and follows", async () => {
    const api = await browser();
    // A reply that says something, then waits a moment before finishing.
    provider.replies.push((res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Working " } }] })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "on it" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
        res.end("data: [DONE]\n\n");
      }, 600);
    });
    const id = await startAndClose(api, run());

    const done = await waitFor(async () => {
      const view = await api.json<RunView>("GET", `/api/runs/${id}`);
      return view.status === "done" ? view : null;
    });
    expect(done.status).toBe("done");
    // Replaying from the start gives the whole story, even though the tab was closed early.
    const text = (await api.json<RunView>("GET", `/api/runs/${id}`)).events.filter((e) => e.type === "text").map((e) => e.delta).join("");
    expect(text).toBe("Working on it");
    expect(done.inputTokens).toBe(5);
    expect(done.outputTokens).toBe(2);

    // Following from a sequence number resumes without repeats.
    const events = await readEvents<Event>(await api.request("GET", `/api/runs/${id}/events?after=0`));
    expect(events.at(-1)?.type).toBe("done");
    const seqs = events.map((e) => e.seq!);
    expect(new Set(seqs).size).toBe(seqs.length);
    const later = await readEvents<Event>(await api.request("GET", `/api/runs/${id}/events?after=${seqs.at(-1)}`));
    expect(later).toEqual([]);
  });

  it("answers a pending approval after the tab is opened again", async () => {
    const api = await browser();
    provider.replies.push(toolReply("run_command", { command: "echo answered > proof.txt" }), textReply("Finished"));
    const id = await startAndClose(api, run({ capabilities: ["terminal"] }));

    // The run waits for an answer, and the question is still there when the page is opened again.
    const waiting = await waitFor(async () => {
      const view = await api.json<RunView>("GET", `/api/runs/${id}`);
      return view.pendingApprovals.length ? view : null;
    });
    const callId = waiting.pendingApprovals[0]!.callId;
    expect(waiting.pendingApprovals[0]!.description).toContain("run the command");

    // Another browser cannot answer for this one.
    const other = await browser();
    expect((await other.request("POST", `/api/runs/${id}/approve`, { callId, approved: true })).status).toBe(404);
    await api.json("POST", `/api/runs/${id}/approve`, { callId, approved: true });

    const done = await waitFor(async () => {
      const current = await api.json<RunView>("GET", `/api/runs/${id}`);
      return current.status === "done" ? current : null;
    });
    expect(done.events.some((e) => e.type === "stepEnd" && e.status === "done")).toBe(true);
    const files = await api.json<{ name: string }[]>("GET", "/api/files");
    expect(files.map((f) => f.name)).toContain("proof.txt");
  });

  it("stops a run and keeps it in the history, and deletes one on request", async () => {
    const api = await browser();
    provider.replies.push((res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Thinking" } }] })}\n\n`);
      // never ends on its own
    });
    const id = await startAndClose(api, run({ agentId: "a-one", team: team() }));
    await waitFor(async () => ((await api.json<RunView>("GET", `/api/runs/${id}`)).status === "running" ? true : null));
    await api.json("POST", `/api/runs/${id}/cancel`);
    const stopped = await waitFor(async () => {
      const view = await api.json<RunView>("GET", `/api/runs/${id}`);
      return view.status === "cancelled" ? view : null;
    });
    expect(stopped.status).toBe("cancelled");
    expect(stopped.events.at(-1)?.type).toBe("done");

    const listed = await api.json<{ runs: { id: string }[] }>("GET", "/api/runs?agentId=a-one");
    expect(listed.runs.map((r) => r.id)).toContain(id);

    await api.json("DELETE", `/api/runs/${id}`);
    expect((await api.request("GET", `/api/runs/${id}`)).status).toBe(404);
    const after = await api.json<{ runs: { id: string }[] }>("GET", "/api/runs?agentId=a-one");
    expect(after.runs.some((r) => r.id === id)).toBe(false);
  });

  it("keeps every run private to its user and encrypted at rest", async () => {
    const mine = await browser();
    const theirs = await browser();
    provider.replies.push(textReply("secret answer"));
    const id = await startAndClose(mine, run({ agentId: "a-one", team: team(), messages: [{ role: "user", content: "my private task zzq" }] }));
    // A run still winding down from an earlier test must not eat this test's reply.
    await waitFor(async () => ((await mine.json<RunView>("GET", `/api/runs/${id}`)).status === "done" ? true : null));
    expect((await theirs.request("GET", `/api/runs/${id}`)).status).toBe(404);
    expect((await theirs.request("DELETE", `/api/runs/${id}`)).status).toBe(404);
    expect((await theirs.request("POST", `/api/runs/${id}/cancel`)).status).toBe(404);
    expect((await theirs.json<{ runs: { id: string }[] }>("GET", "/api/runs?agentId=a-one")).runs.some((r) => r.id === id)).toBe(false);
    const rows = await server.db.query<{ task: string; request: string }>("SELECT task, request FROM agent_runs WHERE id = $1", [id]);
    expect(JSON.stringify(rows)).not.toContain("my private task zzq");
    const events = await server.db.query<{ event: string }>("SELECT event FROM agent_run_events WHERE run_id = $1", [id]);
    expect(JSON.stringify(events)).not.toContain("secret answer");
    // Agent runs are listed in the activity history; chat runs stay out of it.
    const list = await mine.json<{ runs: { id: string; agentId: string }[] }>("GET", "/api/runs");
    expect(list.runs.every((r) => r.agentId)).toBe(true);
  });

  it("marks runs left running by an earlier process as interrupted", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const user = (await server.db.query<{ id: string }>("SELECT id FROM users ORDER BY created_at DESC LIMIT 1"))[0]!.id;
    await server.db.query(
      "INSERT INTO agent_runs (id, user_id, task, request, status) VALUES ($1, $2, 'x', 'x', 'running')", [id, user]);
    const { interruptRunningAgentRuns } = await import("../apps/api/src/runs/store.js");
    const ctx = { config: server.config, db: server.db } as unknown as Parameters<typeof interruptRunningAgentRuns>[0];
    await interruptRunningAgentRuns(ctx);
    const [row] = await server.db.query<{ status: string }>("SELECT status FROM agent_runs WHERE id = $1", [id]);
    expect(row?.status).toBe("interrupted");
  });
});
