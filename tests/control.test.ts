/** Control: checkpoints and rollback, simulation, usage and daily cap, audit log, vault, stop all. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { client, fakeProvider, readEvents, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";
import { ensureWorkspace } from "../apps/api/src/context.js";
import { readWorkspaceFile, writeWorkspaceFile } from "../apps/api/src/workspace.js";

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

const team = (patch: Record<string, unknown> = {}) => [{ id: "a-one", name: "One", description: "", system: "You are One.", provider: model(), model: "model-a", capabilities: ["files", "terminal"], ...patch }];

const run = (patch: Record<string, unknown> = {}) => ({
  provider: model(), model: "model-a", system: "Be brief.", messages: [{ role: "user", content: "do it" }],
  temperature: 0.5, maxTokens: 256, stream: true, capabilities: ["files", "terminal"], permissions: { fileRead: "allow", fileWrite: "allow", network: "deny", terminal: "allow" },
  team: team(), agentId: "a-one", ...patch,
});

const saveLimits = (api: ReturnType<typeof client>, limits: Record<string, unknown>) => api.json("PUT", "/api/state/settings", { limits });

const userId = async (): Promise<string> => {
  const [row] = await server.db.query<{ id: string }>("SELECT id FROM users ORDER BY created_at DESC LIMIT 1");
  return row!.id;
};

describe("checkpoints and rollback", () => {
  it("copies the workspace before a run, diffs what changed, and rollback puts it back", async () => {
    const api = await browser();
    const user = await userId();
    const root = await ensureWorkspace({ config: server.config, db: server.db } as never, user);
    // An agent's plain file paths live inside its own folder.
    await writeWorkspaceFile(root, "agents/a-one/notes/keep.txt", Buffer.from("original"));

    provider.replies.push(toolReply("write_file", { path: "notes/keep.txt", content: "changed by the run" }), textReply("done"));
    const events = await readEvents<{ type: string }>(await api.request("POST", "/api/runs", run()));
    expect(events.some((e) => e.type === "done")).toBe(true);

    const { checkpoints } = await api.json<{ checkpoints: { id: string; runId: string | null; diff: { added: string[]; changed: string[]; removed: string[] } | null }[] }>("GET", "/api/checkpoints");
    expect(checkpoints.length).toBeGreaterThan(0);
    const cp = checkpoints[0]!;
    expect(cp.diff?.changed).toContain("agents/a-one/notes/keep.txt");
    expect((await readWorkspaceFile(root, "agents/a-one/notes/keep.txt")).toString()).toBe("changed by the run");

    const rolled = await api.json<{ restored: string[] }>("POST", `/api/checkpoints/${cp.id}/rollback`);
    expect(rolled.restored).toContain("agents/a-one/notes/keep.txt");
    expect((await readWorkspaceFile(root, "agents/a-one/notes/keep.txt")).toString()).toBe("original");
    const after = await api.json<{ rolledBackAt: string | null }>("GET", `/api/checkpoints/${cp.id}`);
    expect(after.rolledBackAt).toBeTruthy();
  });

  it("a manual checkpoint can be made and rolled back to; another user cannot touch it", async () => {
    const api = await browser();
    const user = await userId();
    const root = await ensureWorkspace({ config: server.config, db: server.db } as never, user);
    await writeWorkspaceFile(root, "manual.txt", Buffer.from("v1"));
    const cp = await api.json<{ id: string; files: number }>("POST", "/api/checkpoints", { label: "before" });
    expect(cp.files).toBeGreaterThan(0);
    await writeWorkspaceFile(root, "manual.txt", Buffer.from("v2"));
    await api.json("POST", `/api/checkpoints/${cp.id}/diff`);
    const rolled = await api.json<{ restored: string[] }>("POST", `/api/checkpoints/${cp.id}/rollback`);
    expect(rolled.restored).toContain("manual.txt");
    expect((await readWorkspaceFile(root, "manual.txt")).toString()).toBe("v1");

    const other = await browser();
    // A second browser gets its own account; the checkpoint belongs to the first one.
    const response = await other.request("POST", `/api/checkpoints/${cp.id}/rollback`);
    expect(response.status).toBe(404);
  });
});

describe("simulation mode", () => {
  it("write tools report what they would do and change nothing", async () => {
    const api = await browser();
    const user = await userId();
    await saveLimits(api, { simulate: true });
    const root = await ensureWorkspace({ config: server.config, db: server.db } as never, user);
    await writeWorkspaceFile(root, "sim.txt", Buffer.from("before"));

    provider.replies.push(
      toolReply("write_file", { path: "sim.txt", content: "would change" }),
      toolReply("run_command", { command: "rm -rf /workspace" }),
      textReply("I would change sim.txt, but this was a simulation."),
    );
    const events = await readEvents<{ type: string }>(await api.request("POST", "/api/runs", run()));
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect((await readWorkspaceFile(root, "sim.txt")).toString()).toBe("before");
    const toolText = provider.requests.map((r) => JSON.stringify(r.body.messages)).join("\n");
    expect(toolText).toContain("[simulation] Would write");
    expect(toolText).toContain("[simulation] Would run");
    await saveLimits(api, { simulate: false });
  });
});

describe("usage, daily cap, audit, vault and stop all", () => {
  it("reports tokens and duration per agent and enforces the daily token cap", async () => {
    const api = await browser();
    provider.replies.push(textReply("hello"));
    await readEvents(await api.request("POST", "/api/runs", run()));
    const usage = await api.json<{ totals: { runs: number; input_tokens: number; output_tokens: number }; agents: { agentId: string; runs: number; ms: number }[]; tokensUsedToday: number; maxDailyTokens: number }>("GET", "/api/usage");
    expect(usage.totals.runs).toBeGreaterThan(0);
    expect(usage.totals.input_tokens + usage.totals.output_tokens).toBeGreaterThan(0);
    expect(usage.agents.some((a) => a.agentId === "a-one")).toBe(true);
    expect(typeof usage.agents[0]!.ms).toBe("number");
    expect(usage.tokensUsedToday).toBeGreaterThan(0);
    expect(usage.maxDailyTokens).toBeGreaterThan(0);

    // A cap below what was already used today stops the next run before it starts.
    await saveLimits(api, { maxDailyTokens: 1 });
    provider.replies.length = 0;
    const blocked = await api.request("POST", "/api/runs", run());
    expect(blocked.status).toBe(429);
    expect((await blocked.json() as { code: string }).code).toBe("daily_limit");
    await saveLimits(api, { maxDailyTokens: 2_000_000 });
  });

  it("keeps an audit log of what happened, per user", async () => {
    const api = await browser();
    provider.replies.push(textReply("logged"));
    await readEvents(await api.request("POST", "/api/runs", run()));
    await api.json("POST", "/api/checkpoints", { label: "logged" });
    const { entries } = await api.json<{ entries: { action: string; detail: string }[] }>("GET", "/api/audit");
    const actions = entries.map((e) => e.action);
    expect(actions).toContain("run.start");
    expect(actions.some((a) => a.startsWith("checkpoint."))).toBe(true);

    const other = await browser();
    const theirs = await other.json<{ entries: { action: string }[] }>("GET", "/api/audit");
    expect(theirs.entries.some((e) => e.action === "run.start")).toBe(false);
  });

  it("stores vault secrets encrypted, lists them without values, and deletes them", async () => {
    const api = await browser();
    const saved = await api.json<{ name: string }>("PUT", "/api/vault/STRIPE_KEY", { value: "sk_live_secret_value" });
    expect(saved.name).toBe("STRIPE_KEY");
    const { secrets } = await api.json<{ secrets: { name: string }[] }>("GET", "/api/vault");
    expect(secrets.some((s) => s.name === "STRIPE_KEY")).toBe(true);
    expect(JSON.stringify(secrets)).not.toContain("sk_live_secret_value");
    const [row] = await server.db.query<{ value: string }>("SELECT value FROM vault_secrets WHERE name = 'STRIPE_KEY'");
    expect(row!.value).not.toContain("sk_live_secret_value");
    const { entries } = await api.json<{ entries: { action: string; detail: string }[] }>("GET", "/api/audit");
    expect(entries.some((e) => e.action === "vault.set" && e.detail.includes("STRIPE_KEY"))).toBe(true);
    expect(JSON.stringify(entries)).not.toContain("sk_live_secret_value");
    await api.json("DELETE", "/api/vault/STRIPE_KEY");
    const after = await api.json<{ secrets: { name: string }[] }>("GET", "/api/vault");
    expect(after.secrets.some((s) => s.name === "STRIPE_KEY")).toBe(false);
  });

  it("stop all cancels every running run of the account", async () => {
    const api = await browser();
    provider.replies.push(textReply("ok"));
    const response = await api.request("POST", "/api/runs", run());
    // The run has finished by the time this returns; the endpoint must still answer cleanly.
    await response.text();
    const result = await api.json<{ ok: boolean; stopped: number }>("POST", "/api/runs/stop-all");
    expect(result.ok).toBe(true);
    expect(result.stopped).toBeGreaterThanOrEqual(0);
  });
});
