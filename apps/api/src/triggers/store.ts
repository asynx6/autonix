/** Triggers: start an agent run from a signed webhook, or when a workspace file changes. */
import { randomBytes, randomUUID, timingSafeEqual, createHmac } from "node:crypto";
import type { Context } from "../context.js";
import { decryptSecret, encryptSecret } from "../crypto.js";
import type { RunInput } from "../runs/schema.js";

export type TriggerKind = "webhook" | "file";

export interface Trigger {
  id: string;
  userId: string;
  kind: TriggerKind;
  name: string;
  /** Only for webhooks: returned once when created or rotated. */
  secret?: string;
  path: string | null;
  agentId: string;
  agentName: string;
  task: string;
  allow: { fileRead: boolean; fileWrite: boolean; network: boolean; terminal: boolean };
  enabled: boolean;
  lastTriggeredAt: string | null;
  createdAt: string;
}

export interface TriggerWithRequest extends Trigger {
  request: RunInput;
}

interface Row {
  id: string; user_id: string; kind: TriggerKind; name: string; secret: string | null; path: string | null;
  agent_id: string; agent_name: string; task: string; request: string; permissions: Record<string, boolean>;
  enabled: boolean; last_hash: string | null; last_triggered_at: Date | string | null; created_at: Date | string;
}

const aad = (userId: string, id: string) => `trigger:${userId}:${id}`;
const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());

function toTrigger(ctx: Context, row: Row): Trigger {
  const p = row.permissions ?? {};
  return {
    id: row.id, userId: row.user_id, kind: row.kind, name: row.name, path: row.path,
    agentId: row.agent_id, agentName: row.agent_name,
    task: decryptSecret(ctx.config.masterKey, row.task, aad(row.user_id, row.id)),
    allow: { fileRead: !!p.fileRead, fileWrite: !!p.fileWrite, network: !!p.network, terminal: !!p.terminal },
    enabled: row.enabled, lastTriggeredAt: iso(row.last_triggered_at), createdAt: iso(row.created_at)!,
  };
}

export interface TriggerInput {
  kind: TriggerKind;
  name: string;
  path?: string | null;
  agentId: string;
  agentName: string;
  task: string;
  request: RunInput;
  allow: Trigger["allow"];
}

export async function createTrigger(ctx: Context, userId: string, input: TriggerInput): Promise<{ trigger: Trigger; secret?: string }> {
  const id = randomUUID();
  const secret = input.kind === "webhook" ? `whsec_${randomBytes(24).toString("hex")}` : undefined;
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO triggers (id, user_id, kind, name, secret, path, agent_id, agent_name, task, request, permissions)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [id, userId, input.kind, input.name, secret ? encryptSecret(ctx.config.masterKey, secret, aad(userId, id)) : null,
      input.path ?? null, input.agentId, input.agentName,
      encryptSecret(ctx.config.masterKey, input.task, aad(userId, id)),
      encryptSecret(ctx.config.masterKey, JSON.stringify(input.request), aad(userId, id)),
      JSON.stringify(input.allow)]);
  return { trigger: toTrigger(ctx, row!), ...(secret ? { secret } : {}) };
}

export async function listTriggers(ctx: Context, userId: string): Promise<Trigger[]> {
  const rows = await ctx.db.query<Row>("SELECT * FROM triggers WHERE user_id = $1 ORDER BY created_at DESC", [userId]);
  return rows.map((r) => toTrigger(ctx, r));
}

export async function getTrigger(ctx: Context, userId: string, id: string): Promise<TriggerWithRequest | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await ctx.db.query<Row>("SELECT * FROM triggers WHERE id = $1 AND user_id = $2", [id, userId]);
  if (!row) return null;
  return { ...toTrigger(ctx, row), request: JSON.parse(decryptSecret(ctx.config.masterKey, row.request, aad(userId, id))) as RunInput };
}

/** The webhook trigger whose id is in the URL: no user session needed, the signature is the credential. */
export async function getWebhookTrigger(ctx: Context, id: string): Promise<(TriggerWithRequest & { secret: string }) | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await ctx.db.query<Row>("SELECT * FROM triggers WHERE id = $1 AND kind = 'webhook' AND enabled", [id]);
  if (!row || !row.secret) return null;
  const secret = decryptSecret(ctx.config.masterKey, row.secret, aad(row.user_id, row.id));
  return { ...toTrigger(ctx, row), request: JSON.parse(decryptSecret(ctx.config.masterKey, row.request, aad(row.user_id, row.id))) as RunInput, secret };
}

export async function updateTrigger(ctx: Context, userId: string, id: string, patch: { enabled?: boolean; name?: string; path?: string | null }): Promise<{ trigger: Trigger; secret?: string } | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const set = (column: string, value: unknown) => { values.push(value); sets.push(`${column} = $${values.length}`); };
  if (patch.enabled !== undefined) set("enabled", patch.enabled);
  if (patch.name !== undefined) set("name", patch.name);
  if (patch.path !== undefined) set("path", patch.path);
  let secret: string | undefined;
  if (patch.enabled === true) {
    // Enabling again gives a fresh webhook secret, so a leaked one cannot be replayed.
    const [existing] = await ctx.db.query<Row>("SELECT * FROM triggers WHERE id = $1 AND user_id = $2", [id, userId]);
    if (existing?.kind === "webhook" && !existing.enabled) {
      secret = `whsec_${randomBytes(24).toString("hex")}`;
      set("secret", encryptSecret(ctx.config.masterKey, secret, aad(userId, id)));
    }
  }
  if (!sets.length) return null;
  values.push(id, userId);
  const [row] = await ctx.db.query<Row>(
    `UPDATE triggers SET ${sets.join(", ")} WHERE id = $${values.length - 1} AND user_id = $${values.length} RETURNING *`, values);
  return row ? { trigger: toTrigger(ctx, row), ...(secret ? { secret } : {}) } : null;
}

export async function deleteTrigger(ctx: Context, userId: string, id: string): Promise<boolean> {
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM triggers WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
  return rows.length > 0;
}

/** HMAC-SHA256 over the exact raw body; GitHub's `X-Hub-Signature-256` format is accepted too. */
export function signBody(secret: string, body: string | Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function verifySignature(secret: string, body: string | Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const expected = Buffer.from(signBody(secret, body));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Recent webhook deliveries per trigger, so one sender cannot flood the model. */
const recent = new Map<string, number[]>();
export function allowWebhook(id: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const kept = (recent.get(id) ?? []).filter((t) => now - t < windowMs);
  if (kept.length >= limit) { recent.set(id, kept); return false; }
  kept.push(now);
  recent.set(id, kept);
  return true;
}

/**
 * Records one delivery id for a trigger and says whether it was new. A sender retries the same
 * webhook (same delivery id) after a slow answer: the retry, the same HTTP call from a proxy, and
 * a replay by an attacker must not start another run, so only the first claim wins.
 * The list is kept per trigger, newest last, capped so a chatty sender cannot grow the row.
 */
const MAX_DELIVERIES = 200;
export async function claimDelivery(ctx: Context, userId: string, id: string, delivery: string): Promise<boolean> {
  const clean = delivery.trim().slice(0, 120);
  if (!clean) return true;
  const [row] = await ctx.db.query<{ deliveries: unknown }>(
    "SELECT deliveries FROM triggers WHERE id = $1 AND user_id = $2", [id, userId]);
  const kept = Array.isArray(row?.deliveries) ? (row.deliveries as string[]).slice(-(MAX_DELIVERIES - 1)) : [];
  if (kept.includes(clean)) return false;
  kept.push(clean);
  const [updated] = await ctx.db.query<{ id: string }>(
    "UPDATE triggers SET deliveries = $3::jsonb WHERE id = $1 AND user_id = $2 AND deliveries = $4::jsonb RETURNING id",
    [id, userId, JSON.stringify(kept), JSON.stringify(row?.deliveries ?? [])]);
  // Someone else claimed it between the read and the write: the first writer keeps the id.
  return Boolean(updated);
}

export async function markTriggered(ctx: Context, userId: string, id: string, hash?: string): Promise<void> {
  await ctx.db.query("UPDATE triggers SET last_triggered_at = now(), last_hash = COALESCE($3, last_hash) WHERE id = $1 AND user_id = $2", [id, userId, hash ?? null]);
}

/** Workspace files that a file trigger watches: everything in `path` and below it. */
export async function triggerFiles(ctx: Context): Promise<{ id: string; userId: string; path: string; lastHash: string | null }[]> {
  const rows = await ctx.db.query<{ id: string; user_id: string; path: string | null; last_hash: string | null }>(
    "SELECT id, user_id, path, last_hash FROM triggers WHERE kind = 'file' AND enabled AND path IS NOT NULL");
  return rows.map((r) => ({ id: r.id, userId: r.user_id, path: r.path!, lastHash: r.last_hash }));
}
