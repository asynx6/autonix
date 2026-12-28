/** API tokens: access to one account, shown once, revocable at any time. */
import { randomUUID } from "node:crypto";
import type { Context } from "./context.js";
import { hashToken, newToken } from "./crypto.js";

/**
 * What a token may do. `full` is the default (every route the browser session can reach, the
 * terminal included); `read` is for dashboards and scripts that only look at state; `run` may
 * start and steer runs but cannot run shell commands or change settings. A token never gets
 * more than its scope, whatever the account's permissions are.
 */
export type TokenScope = "full" | "run" | "read";

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  scope: TokenScope;
  createdAt: string;
  lastUsedAt: string | null;
}

interface Row {
  id: string; name: string; prefix: string; scope: TokenScope | null; created_at: Date | string; last_used_at: Date | string | null;
}

const iso = (v: Date | string) => new Date(v).toISOString();
const scopes: TokenScope[] = ["full", "run", "read"];

/** The token is returned once; only its hash is stored. */
export async function createApiToken(ctx: Context, userId: string, name: string, scope: TokenScope = "full"): Promise<{ token: string; record: ApiToken }> {
  const token = `ax_${newToken()}`;
  const id = randomUUID();
  const clean: TokenScope = scopes.includes(scope) ? scope : "full";
  const [row] = await ctx.db.query<Row>(
    "INSERT INTO api_tokens (id, user_id, name, prefix, token_hash, scope) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name, prefix, scope, created_at, last_used_at",
    [id, userId, name, token.slice(0, 10), hashToken(token), clean]);
  return { token, record: { id: row!.id, name: row!.name, prefix: row!.prefix, scope: row!.scope ?? clean, createdAt: iso(row!.created_at), lastUsedAt: null } };
}

export async function listApiTokens(ctx: Context, userId: string): Promise<ApiToken[]> {
  const rows = await ctx.db.query<Row>(
    "SELECT id, name, prefix, scope, created_at, last_used_at FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC", [userId]);
  return rows.map((r) => ({ id: r.id, name: r.name, prefix: r.prefix, scope: r.scope ?? "full", createdAt: iso(r.created_at), lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null }));
}

export async function revokeApiToken(ctx: Context, userId: string, id: string): Promise<boolean> {
  const rows = await ctx.db.query<{ id: string }>(
    "UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id", [id, userId]);
  return rows.length > 0;
}

/** The user a bearer token belongs to, or null when unknown or revoked. */
export async function userForApiToken(ctx: Context, token: string): Promise<{ id: string; scope: TokenScope } | null> {
  if (!token.startsWith("ax_") || token.length > 200) return null;
  const [row] = await ctx.db.query<{ id: string; user_id: string; scope: TokenScope | null }>(
    "UPDATE api_tokens SET last_used_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING id, user_id, scope", [hashToken(token)]);
  return row ? { id: row.user_id, scope: row.scope ?? "full" } : null;
}

/** True when `scope` is allowed to call `method path`. */
export function scopeAllows(scope: TokenScope | undefined, method: string, url: string): boolean {
  if (!scope || scope === "full") return true;
  const path = url.split("?")[0] ?? url;
  if (scope === "read") return method === "GET" || method === "HEAD";
  // "run" drives the agent: chat, runs, approvals, stop. Never the shell or the account's keys.
  if (path.startsWith("/api/terminal")) return false;
  if (path.startsWith("/api/tokens") || path.startsWith("/api/vault") || path.startsWith("/api/keys") || path.startsWith("/api/state/settings")) return method === "GET";
  return true;
}
