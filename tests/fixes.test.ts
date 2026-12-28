/** Security and correctness fixes: checkpoint manifest, GitHub permissions, vault, webhook replay, token scope. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { client, fakeProvider, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";
import { ensureWorkspace } from "../apps/api/src/context.js";
import { readWorkspaceFile, writeWorkspaceFile, listFiles } from "../apps/api/src/workspace.js";
import { createCheckpoint, rollbackCheckpoint, finishCheckpoint } from "../apps/api/src/control/checkpoints.js";
import { setSecret } from "../apps/api/src/control/audit.js";
import { signBody } from "../apps/api/src/triggers/store.js";
import type { Context } from "../apps/api/src/context.js";

let server: Awaited<ReturnType<typeof testServer>>;
let provider: FakeProvider;
let gh: { url: string; requests: { method: string; path: string; body: string }[]; close: () => Promise<void> };

beforeAll(async () => {
  server = await testServer();
  provider = await fakeProvider();
  const requests: { method: string; path: string; body: string }[] = [];
  const github = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push({ method: req.method ?? "", path: req.url ?? "", body: raw });
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/repos/acme/demo/issues") return res.end(JSON.stringify([{ number: 7, title: "Fix login", state: "open", body: "x", html_url: "https://github.com/acme/demo/issues/7", labels: [], user: { login: "ana" } }]));
      if (req.method === "GET" && req.url === "/repos/acme/demo") return res.end(JSON.stringify({ default_branch: "main" }));
      if (req.method === "GET" && req.url === "/repos/acme/demo/git/ref/heads/main") return res.end(JSON.stringify({ object: { sha: "abc123" } }));
      if (req.method === "POST" && req.url === "/repos/acme/demo/git/refs") return res.end(JSON.stringify({ ref: "refs/heads/feature" }));
      if (req.method === "PUT" && req.url === "/repos/acme/demo/contents/README.md") return res.end(JSON.stringify({ content: { sha: "1" }, commit: { sha: "2" } }));
      res.statusCode = 404;
      res.end(JSON.stringify({ message: "Not Found" }));
    });
  });
  await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
  gh = { url: `http://127.0.0.1:${(github.address() as AddressInfo).port}`, requests, close: () => new Promise<void>((resolve) => { github.closeAllConnections(); github.close(() => resolve()); }) };
});
afterAll(async () => {
  await provider.close();
  await gh.close();
  await server.close();
});
beforeEach(() => { provider.replies.length = 0; gh.requests.length = 0; });

const browser = async () => {
  const api = client(server.base);
  expect((await api.session()).ok).toBe(true);
  return api;
};

const model = () => ({ name: "Test", baseUrl: provider.url, apiKey: "***" });
const team = () => [{ id: "a-one", name: "One", description: "", system: "You are One.", provider: model(), model: "model-a", capabilities: ["files", "code"] }];
const request = (patch: Record<string, unknown> = {}) => ({
  provider: model(), model: "model-a", system: "Be brief.", messages: [{ role: "user", content: "hi" }],
  temperature: 0.5, maxTokens: 256, stream: true, capabilities: ["files", "code"], team: team(),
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

const userId = async (): Promise<string> => {
  const [row] = await server.db.query<{ id: string }>("SELECT id FROM users ORDER BY created_at DESC LIMIT 1");
  return row!.id;
};
const ctx = () => ({ config: server.config, db: server.db } as unknown as Context);

describe("checkpoint manifest stays out of the copied files", () => {
  it("does not show up in the manifest, the diff or the rollback", async () => {
    await browser(); // makes the one test account the helpers read back
    const user = await userId();
    const root = await ensureWorkspace(ctx(), user);
    await writeWorkspaceFile(root, "agents/a-one/notes/keep.txt", Buffer.from("original"));
    const cp = await createCheckpoint(ctx(), user, null, "test");
    expect(cp).not.toBeNull();
    await writeWorkspaceFile(root, "agents/a-one/notes/keep.txt", Buffer.from("changed"));
    const diff = await finishCheckpoint(ctx(), user, cp!.id);
    // manifest.json is checkpoint bookkeeping, never part of the diff.
    expect(diff!.changed).not.toContain("manifest.json");
    expect([...diff!.added, ...diff!.removed]).not.toContain("manifest.json");
    // The stored copy lists only the user's files, not its own manifest.
    const copied = await readFile(path.join(server.config.dataDir, "checkpoints", user, cp!.id, "manifest.json"), "utf8");
    expect(Object.keys(JSON.parse(copied) as Record<string, string>)).toEqual(["agents/a-one/notes/keep.txt"]);
    const back = await rollbackCheckpoint(ctx(), user, cp!.id);
    const restored = await readWorkspaceFile(root, "agents/a-one/notes/keep.txt");
    expect(restored?.toString("utf8")).toBe("original");
    expect(back?.restored).toContain("agents/a-one/notes/keep.txt");
  });
});

describe("GitHub tools respect permissions and approval", () => {
  it("refuses GitHub tools when the network permission is denied", async () => {
    const api = await browser();
    await api.json("PUT", "/api/integrations/github", { config: { token: "ghp_test", apiBase: gh.url }, linkedChat: null });
    provider.replies.push(toolReply("github_list_issues", { repo: "acme/demo" }), textReply("No GitHub access."));
    const response = await api.request("POST", "/api/runs", request({ agentId: "a-one", permissions: { fileRead: "allow", fileWrite: "allow", network: "deny", terminal: "deny" } }));
    expect(response.status).toBe(200);
    const runId = response.headers.get("x-run-id")!;
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${runId}`)).status === "done" ? true : null));
    // The tool was not offered at all, and GitHub was never called.
    const offered = JSON.stringify((provider.requests.at(-1)!.body as { tools?: unknown[] }).tools ?? []);
    expect(offered).not.toContain("github_list_issues");
    expect(JSON.stringify(provider.requests.at(-1)!.body.messages)).toContain("is not available");
    expect(gh.requests.length).toBe(0);
  });

  it("asks before a GitHub write even when file writes are allowed", async () => {
    const api = await browser();
    await api.json("PUT", "/api/integrations/github", { config: { token: "ghp_test", apiBase: gh.url }, linkedChat: null });
    // Pushing a file is a GitHub write: it asks even though file writes are allowed, and a
    // denial sends nothing to GitHub.
    provider.replies.push(toolReply("github_push_file", { repo: "acme/demo", branch: "feature", path: "docs/a.md", content: "hi", message: "docs" }), textReply("Waiting."));
    const response = await api.request("POST", "/api/runs", request({ agentId: "a-one", permissions: { fileRead: "allow", fileWrite: "allow", network: "allow", terminal: "deny" } }));
    const runId = response.headers.get("x-run-id")!;
    const waiting = await waitFor(async () => {
      const v = await api.json<{ pendingApprovals: { callId: string }[] }>("GET", `/api/runs/${runId}`);
      return v.pendingApprovals.length ? v : null;
    });
    expect(waiting.pendingApprovals[0]!.callId).toBeTruthy();
    await api.json("POST", `/api/runs/${runId}/approve`, { callId: waiting.pendingApprovals[0]!.callId, approved: false });
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${runId}`)).status === "done" ? true : null));
    expect(gh.requests.some((r) => r.path === "/repos/acme/demo/git/refs")).toBe(false);
  });
});

describe("webhook replay protection", () => {
  it("accepts the same delivery id once and refuses the repeat", async () => {
    const api = await browser();
    const created = await api.json<{ id: string; secret: string; url: string }>("POST", "/api/triggers", {
      kind: "webhook", name: "Deploy hook", agentId: "a-one", task: "summarize the deploy",
      allow: { fileRead: true, fileWrite: false, network: false, terminal: false }, request: request(),
    });
    const body = JSON.stringify({ ref: "refs/heads/main" });
    const headers = (id: string) => ({ "content-type": "application/json", "x-autonix-signature": signBody(created.secret, body), "x-autonix-delivery": id });
    provider.replies.push(textReply("first"), textReply("second"));
    const first = await fetch(`${server.base}${created.url}`, { method: "POST", headers: headers("delivery-1"), body });
    expect(first.status).toBe(200);
    const second = await fetch(`${server.base}${created.url}`, { method: "POST", headers: headers("delivery-1"), body });
    expect(second.status).toBe(409);
    // A fresh delivery id still works.
    provider.replies.push(textReply("third"));
    const third = await fetch(`${server.base}${created.url}`, { method: "POST", headers: headers("delivery-2"), body });
    expect(third.status).toBe(200);
    await waitFor(async () => {
      const rows = await server.db.query<{ n: number }>("SELECT count(*)::int AS n FROM agent_runs WHERE status = 'running'");
      if ((rows[0]?.n ?? 0) > 0) { provider.replies.length = 0; return null; }
      return true;
    }, 20_000);
  });
});

describe("API token scope", () => {
  it("a token without the admin scope cannot use the terminal", async () => {
    const api = await browser();
    const created = await api.json<{ id: string; token: string }>("POST", "/api/tokens", { name: "CI", scope: "run" });
    const headers = { authorization: `Bearer ${created.token}`, "x-requested-with": "asynxchat" };
    const terminal = await fetch(`${server.base}/api/terminal`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ command: "pwd" }) });
    // The scope check runs in the auth hook: a run-scoped token is never authenticated for
    // the terminal, so the shell call is refused (401) and nothing executes.
    expect(terminal.status).toBe(401);
    expect(await terminal.json()).toEqual({ code: "unauthorized" });
  });
});

describe("vault is not readable through a tool", () => {
  it("no tool can return a stored secret", async () => {
    const api = await browser();
    const user = await userId();
    await setSecret(ctx(), user, "OPENAI_KEY", "sk-live-123");
    provider.replies.push(textReply("I cannot see secrets."));
    const response = await api.request("POST", "/api/runs", request({ agentId: "a-one", messages: [{ role: "user", content: "read my vault secret OPENAI_KEY" }] }));
    const runId = response.headers.get("x-run-id")!;
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${runId}`)).status === "done" ? true : null));
    const sent = JSON.stringify(provider.requests.at(-1)!.body.messages);
    expect(sent).not.toContain("sk-live-123");
    const listed = await api.json<{ files: { path: string }[] }>("GET", "/api/files");
    expect(JSON.stringify(listed)).not.toContain("sk-live-123");
    void listFiles;
  });
});
