/** API tokens: full access to one account, shown once, revocable at any time. */
import { randomUUID } from "node:crypto";
import type { Context } from "./context.js";
import { hashToken, newToken } from "./crypto.js";

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface Row {
  id: string; name: string; prefix: string; created_at: Date | string; last_used_at: Date | string | null;
}

const iso = (v: Date | string) => new Date(v).toISOString();

/** The token is returned once; only its hash is stored. */
export async function createApiToken(ctx: Context, userId: string, name: string): Promise<{ token: string; record: ApiToken }> {
  const token = `ax_${newToken()}`;
  const id = randomUUID();
  const [row] = await ctx.db.query<Row>(
    "INSERT INTO api_tokens (id, user_id, name, prefix, token_hash) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, prefix, created_at, last_used_at",
    [id, userId, name, token.slice(0, 10), hashToken(token)]);
  return { token, record: { id: row!.id, name: row!.name, prefix: row!.prefix, createdAt: iso(row!.created_at), lastUsedAt: null } };
}

export async function listApiTokens(ctx: Context, userId: string): Promise<ApiToken[]> {
  const rows = await ctx.db.query<Row>(
    "SELECT id, name, prefix, created_at, last_used_at FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC", [userId]);
  return rows.map((r) => ({ id: r.id, name: r.name, prefix: r.prefix, createdAt: iso(r.created_at), lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null }));
}

export async function revokeApiToken(ctx: Context, userId: string, id: string): Promise<boolean> {
  const rows = await ctx.db.query<{ id: string }>(
    "UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING id", [id, userId]);
  return rows.length > 0;
}

/** The user a bearer token belongs to, or null when unknown or revoked. */
export async function userForApiToken(ctx: Context, token: string): Promise<{ id: string } | null> {
  if (!token.startsWith("ax_") || token.length > 200) return null;
  const [row] = await ctx.db.query<{ id: string; user_id: string }>(
    "UPDATE api_tokens SET last_used_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING id, user_id", [hashToken(token)]);
  return row ? { id: row.user_id } : null;
}
