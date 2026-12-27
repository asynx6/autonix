/** Notification channels and bot integrations: Discord, Telegram, GitHub. Secrets encrypted per user. */
import type { Context } from "../context.js";
import { decryptSecret, encryptSecret } from "../crypto.js";

export type IntegrationKind = "discord" | "telegram" | "github";

export interface Integration {
  kind: IntegrationKind;
  /** Non-secret fields only; secrets never leave the server. */
  fields: Record<string, string>;
  /** The chat/channel whose messages count as the owner's. */
  linkedChat: string | null;
  createdAt: string;
}

export interface IntegrationSecret extends Integration {
  secret: Record<string, string>;
  lastUpdate: string | null;
}

interface Row {
  kind: IntegrationKind; config: string; linked_chat: string | null; last_update: string | null; created_at: Date | string;
}

const aad = (userId: string, kind: string) => `integration:${userId}:${kind}`;
const iso = (v: Date | string) => new Date(v).toISOString();
const SECRET_KEYS: Record<IntegrationKind, string[]> = {
  discord: ["botToken", "webhookUrl"],
  telegram: ["botToken"],
  github: ["token"],
};

function split(kind: IntegrationKind, config: Record<string, string>) {
  const secret: Record<string, string> = {};
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(config)) (SECRET_KEYS[kind].includes(k) ? secret : fields)[k] = v;
  return { secret, fields };
}

export async function saveIntegration(ctx: Context, userId: string, kind: IntegrationKind, config: Record<string, string>, linkedChat: string | null): Promise<Integration> {
  const existing = await getIntegration(ctx, userId, kind);
  // An empty secret field keeps the one already stored, so editing a name does not wipe the token.
  const merged: Record<string, string> = { ...existing?.secret };
  for (const key of SECRET_KEYS[kind]) {
    const value = config[key];
    if (typeof value === "string" && value.trim()) merged[key] = value.trim();
  }
  for (const [k, v] of Object.entries(config)) if (!SECRET_KEYS[kind].includes(k)) merged[k] = v;
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO integrations (user_id, kind, config, linked_chat) VALUES ($1,$2,$3,$4)
     ON CONFLICT (user_id, kind) DO UPDATE SET config = EXCLUDED.config, linked_chat = EXCLUDED.linked_chat
     RETURNING *`,
    [userId, kind, encryptSecret(ctx.config.masterKey, JSON.stringify(merged), aad(userId, kind)), linkedChat]);
  return toIntegration(ctx, row!, userId);
}

function toIntegration(ctx: Context, row: Row, userId: string): Integration {
  const config = JSON.parse(decryptSecret(ctx.config.masterKey, row.config, aad(userId, row.kind))) as Record<string, string>;
  return { kind: row.kind, fields: split(row.kind, config).fields, linkedChat: row.linked_chat, createdAt: iso(row.created_at) };
}

export async function getIntegration(ctx: Context, userId: string, kind: IntegrationKind): Promise<IntegrationSecret | null> {
  const [row] = await ctx.db.query<Row>("SELECT * FROM integrations WHERE user_id = $1 AND kind = $2", [userId, kind]);
  if (!row) return null;
  const config = JSON.parse(decryptSecret(ctx.config.masterKey, row.config, aad(userId, kind))) as Record<string, string>;
  const { secret, fields } = split(kind, config);
  return { kind, fields, secret, linkedChat: row.linked_chat, lastUpdate: row.last_update, createdAt: iso(row.created_at) };
}

export async function listIntegrations(ctx: Context, userId: string): Promise<Integration[]> {
  const rows = await ctx.db.query<Row>("SELECT * FROM integrations WHERE user_id = $1 ORDER BY kind", [userId]);
  return rows.map((r) => toIntegration(ctx, r, userId));
}

export async function deleteIntegration(ctx: Context, userId: string, kind: IntegrationKind): Promise<boolean> {
  const rows = await ctx.db.query<{ kind: string }>("DELETE FROM integrations WHERE user_id = $1 AND kind = $2 RETURNING kind", [userId, kind]);
  return rows.length > 0;
}

export async function setLastUpdate(ctx: Context, userId: string, kind: IntegrationKind, value: string): Promise<void> {
  await ctx.db.query("UPDATE integrations SET last_update = $3 WHERE user_id = $1 AND kind = $2", [userId, kind, value]);
}
