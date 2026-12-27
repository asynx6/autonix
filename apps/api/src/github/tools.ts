/** GitHub tools for agents: read issues, create branches and pull requests. Merging always asks the user. */
import type { Context } from "../context.js";
import { getIntegration } from "../integrations/store.js";
import { AppError } from "../errors.js";

const API = "https://api.github.com";

/** Where the API lives: the public one, or the integration's apiBase (self-hosted, tests). */
async function apiBase(ctx: Context, userId: string): Promise<string> {
  const integration = await getIntegration(ctx, userId, "github");
  return (integration?.fields.apiBase?.trim() || API).replace(/\/+$/, "");
}

/** Only owner/name, no paths or dots that could point elsewhere. */
export function parseRepo(value: string): { owner: string; repo: string } {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(value.trim());
  if (!m || m[2] === "." || m[2] === "..") throw new AppError(400, "github_failed", "Repository must look like owner/name.");
  return { owner: m[1]!, repo: m[2]! };
}

/** Branch and path names: no "..", no leading slash, no control characters. */
export function safeRef(value: string, what: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what must be refused here
  if (!value || value.length > 200 || /[\u0000-\u001f~^:?*[\\]/.test(value) || value.includes("..") || value.startsWith("/") || value.endsWith("/")) {
    throw new AppError(400, "github_failed", `${what} is not a valid name.`);
  }
  return value;
}

async function call(ctx: Context, userId: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const integration = await getIntegration(ctx, userId, "github");
  const token = integration?.secret.token;
  if (!token) throw new AppError(400, "github_not_connected", "Connect GitHub in Settings > Integrations first.");
  const response = await ctx.fetcher(`${await apiBase(ctx, userId)}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json", "user-agent": "autonix" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let data: unknown;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const message = (data as { message?: string } | null)?.message ?? `status ${response.status}`;
    throw new AppError(502, "github_failed", `GitHub refused the request: ${message.slice(0, 200)}`);
  }
  return data;
}

export interface IssueInfo { number: number; title: string; state: string; body: string; url: string; labels: string[]; author: string }

/** Issue text is written by strangers: the caller marks it untrusted before showing it to a model. */
export async function readIssue(ctx: Context, userId: string, repo: string, issue: number): Promise<IssueInfo> {
  const { owner, repo: name } = parseRepo(repo);
  const data = (await call(ctx, userId, "GET", `/repos/${owner}/${name}/issues/${issue}`)) as {
    number: number; title?: string; state?: string; body?: string | null; html_url?: string; labels?: { name?: string }[]; user?: { login?: string };
  };
  return {
    number: data.number, title: data.title ?? "", state: data.state ?? "", body: (data.body ?? "").slice(0, 20_000),
    url: data.html_url ?? "", labels: (data.labels ?? []).map((l) => l.name ?? "").filter(Boolean), author: data.user?.login ?? "",
  };
}

export async function listIssues(ctx: Context, userId: string, repo: string, state: "open" | "closed" | "all" = "open"): Promise<IssueInfo[]> {
  const { owner, repo: name } = parseRepo(repo);
  const data = (await call(ctx, userId, "GET", `/repos/${owner}/${name}/issues?state=${state}&per_page=20`)) as {
    number: number; title?: string; state?: string; body?: string | null; html_url?: string; labels?: { name?: string }[]; user?: { login?: string }; pull_request?: unknown;
  }[];
  return (Array.isArray(data) ? data : []).filter((i) => !i.pull_request).map((i) => ({
    number: i.number, title: i.title ?? "", state: i.state ?? "", body: (i.body ?? "").slice(0, 4_000),
    url: i.html_url ?? "", labels: (i.labels ?? []).map((l) => l.name ?? "").filter(Boolean), author: i.user?.login ?? "",
  }));
}

/** Creates a branch from a base branch (defaults to the repository default branch). */
export async function createBranch(ctx: Context, userId: string, repo: string, branch: string, from?: string): Promise<{ ref: string; sha: string }> {
  const { owner, repo: name } = parseRepo(repo);
  const branchName = safeRef(branch, "Branch");
  let baseRef = from;
  if (!baseRef) {
    const info = (await call(ctx, userId, "GET", `/repos/${owner}/${name}`)) as { default_branch?: string };
    baseRef = info.default_branch ?? "main";
  }
  const base = (await call(ctx, userId, "GET", `/repos/${owner}/${name}/git/ref/heads/${encodeURIComponent(safeRef(baseRef, "Base branch"))}`)) as { object?: { sha?: string } };
  const sha = base.object?.sha;
  if (!sha) throw new AppError(502, "github_failed", "GitHub did not return the base branch head.");
  const created = (await call(ctx, userId, "POST", `/repos/${owner}/${name}/git/refs`, { ref: `refs/heads/${branchName}`, sha })) as { ref?: string };
  return { ref: created.ref ?? `refs/heads/${branchName}`, sha };
}

export async function createPullRequest(ctx: Context, userId: string, repo: string, input: { title: string; head: string; base?: string; body?: string }): Promise<{ number: number; url: string }> {
  const { owner, repo: name } = parseRepo(repo);
  const head = safeRef(input.head, "Head branch");
  let base = input.base;
  if (!base) {
    const info = (await call(ctx, userId, "GET", `/repos/${owner}/${name}`)) as { default_branch?: string };
    base = info.default_branch ?? "main";
  }
  const created = (await call(ctx, userId, "POST", `/repos/${owner}/${name}/pulls`, {
    title: input.title.slice(0, 250), head, base: safeRef(base, "Base branch"), body: (input.body ?? "").slice(0, 20_000),
  })) as { number?: number; html_url?: string };
  return { number: created.number ?? 0, url: created.html_url ?? "" };
}

/** Merge is never automatic: the tool layer marks it alwaysAsk, and the route checks again. */
export async function mergePullRequest(ctx: Context, userId: string, repo: string, pull: number): Promise<{ merged: boolean; message: string }> {
  const { owner, repo: name } = parseRepo(repo);
  const data = (await call(ctx, userId, "PUT", `/repos/${owner}/${name}/pulls/${pull}/merge`)) as { merged?: boolean; message?: string };
  return { merged: !!data.merged, message: data.message ?? "" };
}

/** Creates or updates one file on a branch with a single commit. */
export async function pushFile(ctx: Context, userId: string, repo: string, branch: string, filePath: string, content: string, message: string): Promise<{ path: string; branch: string; commit: string }> {
  const { owner, repo: name } = parseRepo(repo);
  const branchName = safeRef(branch, "Branch");
  if (!filePath || filePath.length > 400 || filePath.startsWith("/") || filePath.split("/").some((p) => p === ".." || p === "" )) {
    throw new AppError(400, "github_failed", "File path is not valid.");
  }
  let sha: string | undefined;
  const existing = await ctx.fetcher(`${await apiBase(ctx, userId)}/repos/${owner}/${name}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branchName)}`, {
    headers: await authHeaders(ctx, userId), signal: AbortSignal.timeout(20_000),
  });
  if (existing.ok) {
    const data = (await existing.json().catch(() => null)) as { sha?: string } | null;
    sha = data?.sha;
  }
  const data = (await callWithHeaders(ctx, userId, "PUT", `/repos/${owner}/${name}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}`, {
    message: message.slice(0, 200), content: Buffer.from(content, "utf8").toString("base64"), branch: branchName, ...(sha ? { sha } : {}),
  })) as { commit?: { sha?: string } };
  return { path: filePath, branch: branchName, commit: data.commit?.sha ?? "" };
}

async function authHeaders(ctx: Context, userId: string): Promise<Record<string, string>> {
  const integration = await getIntegration(ctx, userId, "github");
  const token = integration?.secret.token;
  if (!token) throw new AppError(400, "github_not_connected", "Connect GitHub in Settings > Integrations first.");
  return { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "autonix" };
}

async function callWithHeaders(ctx: Context, userId: string, method: string, path: string, body: unknown): Promise<unknown> {
  const response = await ctx.fetcher(`${await apiBase(ctx, userId)}${path}`, {
    method, headers: { ...(await authHeaders(ctx, userId)), "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const data = (await response.json().catch(() => null)) as { message?: string } | null;
  if (!response.ok) throw new AppError(502, "github_failed", `GitHub refused the request: ${(data?.message ?? response.status).toString().slice(0, 200)}`);
  return data;
}
