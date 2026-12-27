/** Audit log and the user's secret vault. Every entry is per user and encrypted. */
import { randomUUID } from "node:crypto";
import type { Context } from "../context.js";
import { decryptSecret, encryptSecret } from "../crypto.js";

export interface AuditEntry {
  id: string;
  action: string;
  detail: string;
  runId: string | null;
  createdAt: string;
}

interface AuditRow { id: string; action: string; detail: string; run_id: string | null; created_at: Date | string }

const auditAad = (userId: string, id: string) => `audit:${userId}:${id}`;
const secretAad = (userId: string, name: string) => `secret:${userId}:${name}`;
const iso = (v: Date | string) => new Date(v).toISOString();

/** Records what was done; never throws into the caller, an audit failure must not break the action. */
export async function audit(ctx: Context, userId: string, action: string, detail = "", runId: string | null = null): Promise<void> {
  try {
    const id = randomUUID();
    await ctx.db.query(
      "INSERT INTO audit_entries (id, user_id, action, detail, run_id) VALUES ($1,$2,$3,$4,$5)",
      [id, userId, action.slice(0, 80), encryptSecret(ctx.config.masterKey, detail.slice(0, 2_000), auditAad(userId, id)), runId]);
  } catch (error) {
    console.error("audit: could not write:", (error as Error).message);
  }
}

export async function listAudit(ctx: Context, userId: string, limit = 200): Promise<AuditEntry[]> {
  const rows = await ctx.db.query<AuditRow>("SELECT * FROM audit_entries WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2", [userId, Math.min(500, limit)]);
  return rows.map((r) => ({ id: r.id, action: r.action, detail: decryptSecret(ctx.config.masterKey, r.detail, auditAad(userId, r.id)), runId: r.run_id, createdAt: iso(r.created_at) }));
}

/* ── secret vault ── */

export interface VaultSecret { name: string; createdAt: string; updatedAt: string }

export async function setSecret(ctx: Context, userId: string, name: string, value: string): Promise<VaultSecret> {
  const clean = name.trim().replace(/[^\w.-]+/g, "_").slice(0, 80);
  if (!clean) throw new Error("secret name is empty");
  await ctx.db.query(
    `INSERT INTO vault_secrets (id, user_id, name, value) VALUES ($1,$2,$3,$4)
     ON CONFLICT (user_id, name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [randomUUID(), userId, clean, encryptSecret(ctx.config.masterKey, value, secretAad(userId, clean))]);
  return (await listSecrets(ctx, userId)).find((s) => s.name === clean)!;
}

export async function listSecrets(ctx: Context, userId: string): Promise<VaultSecret[]> {
  const rows = await ctx.db.query<{ name: string; created_at: Date | string; updated_at: Date | string }>(
    "SELECT name, created_at, updated_at FROM vault_secrets WHERE user_id = $1 ORDER BY name", [userId]);
  return rows.map((r) => ({ name: r.name, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) }));
}

/** Used when an agent asks for a secret by name: the value is passed to the tool call, never shown to the model. */
export async function getSecret(ctx: Context, userId: string, name: string): Promise<string | null> {
  const [row] = await ctx.db.query<{ value: string }>("SELECT value FROM vault_secrets WHERE user_id = $1 AND name = $2", [userId, name]);
  return row ? decryptSecret(ctx.config.masterKey, row.value, secretAad(userId, name)) : null;
}

export async function deleteSecret(ctx: Context, userId: string, name: string): Promise<boolean> {
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM vault_secrets WHERE user_id = $1 AND name = $2 RETURNING id", [userId, name]);
  return rows.length > 0;
}
