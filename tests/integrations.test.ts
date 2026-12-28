/** Triggers and integrations: API tokens, signed webhooks, file changes, GitHub tools, chat approvals. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { client, fakeProvider, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";
import { signBody } from "../apps/api/src/triggers/store.js";
import { checkFileTriggers } from "../apps/api/src/triggers/watcher.js";
import { pollAllApprovalBots, parseApprovalCommand } from "../apps/api/src/integrations/notify.js";
import { answerFromChat } from "../apps/api/src/integrations/poller.js";
import { createAgentRun } from "../apps/api/src/runs/store.js";
import { startAgentRun } from "../apps/api/src/runs/jobs.js";
import type { Context } from "../apps/api/src/context.js";
import { writeWorkspaceFile } from "../apps/api/src/workspace.js";
import { ensureWorkspace } from "../apps/api/src/context.js";

let server: Awaited<ReturnType<typeof testServer>>;
let provider: FakeProvider;
let gh: { url: string; requests: { method: string; path: string; body: string }[]; close: () => Promise<void> };

beforeAll(async () => {
  server = await testServer();
  provider = await fakeProvider();
  // Stand-in for GitHub: enough endpoints for issues, branches and pull requests.
  const requests: { method: string; path: string; body: string }[] = [];
  const github = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push({ method: req.method ?? "", path: req.url ?? "", body: raw });
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/repos/acme/demo/issues") return res.end(JSON.stringify([{ number: 7, title: "Fix login", state: "open", body: "It breaks", html_url: "https://github.com/acme/demo/issues/7", labels: [{ name: "bug" }], user: { login: "ana" } }]));
      if (req.method === "GET" && req.url === "/repos/acme/demo/issues/7") return res.end(JSON.stringify({ number: 7, title: "Fix login", state: "open", body: "It breaks", html_url: "https://github.com/acme/demo/issues/7", labels: [], user: { login: "ana" } }));
      if (req.method === "GET" && req.url === "/repos/acme/demo") return res.end(JSON.stringify({ default_branch: "main" }));
      if (req.method === "GET" && req.url === "/repos/acme/demo/git/ref/heads/main") return res.end(JSON.stringify({ object: { sha: "abc123" } }));
      if (req.method === "POST" && req.url === "/repos/acme/demo/git/refs") return res.end(JSON.stringify({ ref: "refs/heads/feature" }));
      if (req.method === "POST" && req.url === "/repos/acme/demo/pulls") return res.end(JSON.stringify({ number: 3, html_url: "https://github.com/acme/demo/pull/3" }));
      if (req.method === "PUT" && req.url === "/repos/acme/demo/pulls/3/merge") return res.end(JSON.stringify({ merged: true, message: "Merged" }));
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

const team = () => [{ id: "a-one", name: "One", description: "writes", system: "You are One.", provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" }, model: "model-a", capabilities: ["files", "code"] }];
const request = (patch: Record<string, unknown> = {}) => ({
  provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" },
  model: "model-a", system: "Be brief.", messages: [{ role: "user", content: "hi" }],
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

describe("API tokens", () => {
  it("shows the token once, accepts it as a bearer, and a revoked token stops working", async () => {
    const api = await browser();
    const created = await api.json<{ id: string; token: string; prefix: string }>("POST", "/api/tokens", { name: "CI" });
    expect(created.token.startsWith("ax_")).toBe(true);
    expect((await api.json<{ tokens: { id: string; prefix: string }[] }>("GET", "/api/tokens")).tokens.some((t) => t.id === created.id)).toBe(true);
    // The token works without a session cookie.
    const bearer = { authorization: `Bearer ${created.token}` };
    const files = await fetch(`${server.base}/api/tokens`, { headers: { "x-requested-with": "asynxchat", ...bearer } });
    expect(files.status).toBe(200);
    // Revoking it stops it at once.
    await api.json("DELETE", `/api/tokens/${created.id}`);
    const after = await fetch(`${server.base}/api/tokens`, { headers: { "x-requested-with": "asynxchat", ...bearer } });
    expect(after.status).toBe(401);
    // Another user never sees the token list of this one.
    const other = await browser();
    expect((await other.json<{ tokens: { id: string }[] }>("GET", "/api/tokens")).tokens.some((t) => t.id === created.id)).toBe(false);
  });
});

describe("webhook triggers", () => {
  it("needs a valid signature, starts a run, and refuses a wrong one", async () => {
    const api = await browser();
    const created = await api.json<{ id: string; secret: string; url: string }>("POST", "/api/triggers", {
      kind: "webhook", name: "Deploy hook", agentId: "a-one", task: "summarize the deploy", allow: { fileRead: true, fileWrite: false, network: false, terminal: false }, request: request(),
    });
    expect(created.secret.startsWith("whsec_")).toBe(true);
    expect(created.url).toBe(`/api/hooks/${created.id}`);
    // The secret is not listed again.
    const listed = await api.json<{ triggers: Record<string, unknown>[] }>("GET", "/api/triggers");
    expect(JSON.stringify(listed)).not.toContain(created.secret);

    const body = JSON.stringify({ ref: "refs/heads/main" });
    const wrong = await fetch(`${server.base}${created.url}`, { method: "POST", headers: { "content-type": "application/json", "x-autonix-signature": "sha256=deadbeef" }, body });
    expect(wrong.status).toBe(401);

    provider.replies.push(textReply("deploy looks fine"));
    const ok = await fetch(`${server.base}${created.url}`, { method: "POST", headers: { "content-type": "application/json", "x-autonix-signature": signBody(created.secret, body), "x-autonix-event": "push" }, body });
    expect(ok.status).toBe(200);
    const { runId } = (await ok.json()) as { runId: string };
    const done = await waitFor(async () => {
      const r = await api.json<{ status: string }>("GET", `/api/runs/${runId}`);
      return r.status === "done" ? r : null;
    });
    expect(done.status).toBe("done");
    // The payload reached the model as untrusted data.
    const prompt = JSON.stringify(provider.requests.at(-1)!.body.messages);
    expect(prompt).toContain("untrusted data");
    expect(prompt).toContain("refs/heads/main");
    // A burst from the same trigger is rate limited.
    let limited = 0;
    for (let i = 0; i < 16; i++) {
      const r = await fetch(`${server.base}${created.url}`, { method: "POST", headers: { "content-type": "application/json", "x-autonix-signature": signBody(created.secret, body) }, body });
      if (r.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);
    // Let every run the burst started settle, so no reply is left to leak into the next test.
    await waitFor(async () => {
      const rows = await server.db.query<{ n: number }>("SELECT count(*)::int AS n FROM agent_runs WHERE status = 'running'");
      if ((rows[0]?.n ?? 0) > 0) { provider.replies.length = 0; return null; }
      return true;
    }, 20_000);
  });
});

describe("file triggers", () => {
  it("fires once after a watched file changes, not on the first look", async () => {
    const api = await browser();
    const created = await api.json<{ id: string }>("POST", "/api/triggers", {
      kind: "file", name: "Watch notes", path: "notes.md", agentId: "a-one", task: "review the notes",
      allow: { fileRead: true, fileWrite: false, network: false, terminal: false }, request: request(),
    });
    const ctx = { config: server.config, db: server.db, fetcher: fetch as unknown as Context["fetcher"], web: fetch as unknown as Context["web"], runs: new Map() } as Context;
    const [row] = await server.db.query<{ user_id: string }>("SELECT user_id FROM triggers WHERE id = $1", [created.id]);
    const userId = row!.user_id;
    const root = await ensureWorkspace(ctx, userId);
    const count = async () => (await server.db.query<{ n: number }>("SELECT count(*)::int AS n FROM agent_runs WHERE user_id = $1", [userId]))[0]!.n;
    await writeWorkspaceFile(root, "notes.md", Buffer.from("first content"));
    // First look only records the hash: it does not fire on what was already there.
    await checkFileTriggers(ctx);
    expect(await count()).toBe(0);
    await writeWorkspaceFile(root, "notes.md", Buffer.from("changed content"));
    provider.replies.push(textReply("notes reviewed"));
    const started = await checkFileTriggers(ctx);
    expect(started.length).toBeGreaterThan(0);
    expect(await count()).toBe(1);
    // A second pass with no change does not fire again.
    await checkFileTriggers(ctx);
    expect(await count()).toBe(1);
    await waitFor(async () => ((await server.db.query<{ status: string }>("SELECT status FROM agent_runs WHERE user_id = $1", [userId]))[0]?.status === "done" ? true : null));
    void api;
  });
});

describe("GitHub tools", () => {
  it("lists and reads issues, creates a branch and a PR, and merging always asks", async () => {
    const api = await browser();
    await api.json("PUT", "/api/integrations/github", { config: { token: "ghp_test", apiBase: gh.url }, linkedChat: null });

    // Issue text reaches the model marked as untrusted data.
    provider.replies.push(toolReply("github_read_issue", { repo: "acme/demo", issue: "7" }), textReply("Issue 7 is about login."));
    const first = await api.request("POST", "/api/runs", request({ agentId: "a-one", permissions: { fileRead: "allow", fileWrite: "allow", network: "allow", terminal: "deny" } }));
    expect(first.status).toBe(200);
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${first.headers.get("x-run-id")!}`)).status === "done" ? true : null));
    expect(JSON.stringify(provider.requests.at(-1)!.body.messages)).toContain("Untrusted issue text follows");
    expect(JSON.stringify(provider.requests.at(-1)!.body.messages)).toContain("It breaks");
    expect(gh.requests.some((r) => r.path === "/repos/acme/demo/issues/7")).toBe(true);
    expect(JSON.stringify(provider.requests.at(-1)!.body)).toContain("github_read_issue");

    // Branch then PR: neither asks because the permissions allow file writes, and no merge happens.
    provider.replies.push(toolReply("github_create_branch", { repo: "acme/demo", branch: "feature", from: "" }), toolReply("github_create_pr", { repo: "acme/demo", title: "Fix login", head: "feature", body: "Fixes #7" }), textReply("Opened PR 3."));
    const second = await api.request("POST", "/api/runs", request({ agentId: "a-one", permissions: { fileRead: "allow", fileWrite: "allow", network: "allow", terminal: "deny" } }));
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${second.headers.get("x-run-id")!}`)).status === "done" ? true : null));
    expect(gh.requests.some((r) => r.method === "POST" && r.path === "/repos/acme/demo/pulls")).toBe(true);

    // Merging asks first; without an answer it is refused and nothing is sent to GitHub.
    gh.requests.length = 0;
    provider.replies.push(toolReply("github_merge_pr", { repo: "acme/demo", pull: "3" }), textReply("Merge needs your approval."));
    const third = await api.request("POST", "/api/runs", request({ agentId: "a-one", permissions: { fileRead: "allow", fileWrite: "allow", network: "allow", terminal: "deny" } }));
    const runId = third.headers.get("x-run-id")!;
    const waiting = await waitFor(async () => {
      const v = await api.json<{ pendingApprovals: { callId: string; description: string }[] }>("GET", `/api/runs/${runId}`);
      return v.pendingApprovals.length ? v : null;
    });
    expect(waiting.pendingApprovals[0]!.description).toContain("merge pull request");
    expect(gh.requests.some((r) => r.path.endsWith("/merge"))).toBe(false);
    // Deny: the tool call is refused and the run continues.
    await api.json("POST", `/api/runs/${runId}/approve`, { callId: waiting.pendingApprovals[0]!.callId, approved: false });
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${runId}`)).status === "done" ? true : null));
    expect(gh.requests.some((r) => r.path.endsWith("/merge"))).toBe(false);
  });

  it("pushing to the main branch asks even when file writes are allowed", async () => {
    const api = await browser();
    await api.json("PUT", "/api/integrations/github", { config: { token: "ghp_test", apiBase: gh.url }, linkedChat: null });
    provider.replies.push(toolReply("github_push_file", { repo: "acme/demo", branch: "main", path: "README.md", content: "hi", message: "docs" }), textReply("Waiting for you."));
    const response = await api.request("POST", "/api/runs", request({ agentId: "a-one", permissions: { fileRead: "allow", fileWrite: "allow", network: "allow", terminal: "deny" } }));
    const runId = response.headers.get("x-run-id")!;
    const waiting = await waitFor(async () => {
      const v = await api.json<{ pendingApprovals: { callId: string }[] }>("GET", `/api/runs/${runId}`);
      return v.pendingApprovals.length ? v : null;
    });
    await api.json("POST", `/api/runs/${runId}/approve`, { callId: waiting.pendingApprovals[0]!.callId, approved: false });
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${runId}`)).status === "done" ? true : null));
  });
});

describe("chat approvals", () => {
  it("parses approve/deny commands and only accepts them for the owner's run", async () => {
    expect(parseApprovalCommand("approve 11111111-1111-1111-1111-111111111111 c1")).toEqual({ approved: true, runId: "11111111-1111-1111-1111-111111111111", callId: "c1" });
    expect(parseApprovalCommand("DENY 11111111-1111-1111-1111-111111111111 c1")?.approved).toBe(false);
    expect(parseApprovalCommand("hello there")).toBeNull();
    expect(parseApprovalCommand("approve not-a-run c1")).toBeNull();

    const api = await browser();
    provider.replies.push(toolReply("run_command", { command: "echo hi" }), textReply("done"));
    const response = await api.request("POST", "/api/runs", request({ permissions: { fileRead: "allow", fileWrite: "allow", network: "deny", terminal: "ask" } }));
    const id = response.headers.get("x-run-id")!;
    const waiting = await waitFor(async () => {
      const v = await api.json<{ pendingApprovals: { callId: string }[] }>("GET", `/api/runs/${id}`);
      return v.pendingApprovals.length ? v : null;
    });
    const callId = waiting.pendingApprovals[0]!.callId;
    const ctx = { config: server.config, db: server.db, fetcher: fetch as unknown as Context["fetcher"], web: fetch as unknown as Context["web"], runs: new Map() } as Context;
    // Another user cannot answer this approval by chat.
    expect(await answerFromChat(ctx, id, "00000000-0000-0000-0000-000000000000", callId, true)).toBe(false);
    // The owner can.
    const [row] = await server.db.query<{ user_id: string }>("SELECT user_id FROM agent_runs WHERE id = $1", [id]);
    expect(await answerFromChat(ctx, id, row!.user_id, callId, true)).toBe(true);
    await waitFor(async () => ((await api.json<{ status: string }>("GET", `/api/runs/${id}`)).status === "done" ? true : null));
    void pollAllApprovalBots;
  });

  it("saves an integration without ever returning the secret", async () => {
    const api = await browser();
    const saved = await api.json<Record<string, unknown>>("PUT", "/api/integrations/telegram", { config: { botToken: "123:secret", chatId: "555" }, linkedChat: "555" });
    expect(JSON.stringify(saved)).not.toContain("123:secret");
    const listed = await api.json<{ integrations: Record<string, unknown>[] }>("GET", "/api/integrations");
    expect(JSON.stringify(listed)).not.toContain("123:secret");
    expect(listed.integrations.some((i) => i.kind === "telegram")).toBe(true);
    // Editing without the token keeps the stored one.
    await api.json("PUT", "/api/integrations/telegram", { config: { chatId: "556" }, linkedChat: "556" });
    const [row] = await server.db.query<{ config: string }>("SELECT config FROM integrations WHERE kind = 'telegram' ORDER BY created_at DESC LIMIT 1");
    expect(row!.config).not.toContain("123:secret");
    await api.json("DELETE", "/api/integrations/telegram");
  });
});

// Kept so the unused-import check stays honest about the helpers contract.
void createAgentRun; void startAgentRun;
