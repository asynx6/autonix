/** Saved schedules: stored encrypted per user, with the run request they fire. */
import { randomUUID } from "node:crypto";
import type { Context } from "../context.js";
import { decryptSecret, encryptSecret } from "../crypto.js";
import type { RunInput } from "../runs/schema.js";
import type { ScheduleTiming, ScheduleKind } from "./cron.js";

export interface AgentSchedule {
  id: string;
  userId: string;
  agentId: string;
  agentName: string;
  name: string;
  timing: ScheduleTiming;
  task: string;
  /** Permissions the schedule is allowed to use without asking; everything else is denied. */
  allow: { fileRead: boolean; fileWrite: boolean; network: boolean; terminal: boolean };
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleWithRequest extends AgentSchedule {
  request: RunInput;
}

interface Row {
  id: string; user_id: string; agent_id: string; agent_name: string; name: string; kind: ScheduleKind;
  at: Date | string | null; time_of_day: string | null; weekday: number | null; cron: string | null;
  timezone: string; task: string; request: string; permissions: { fileRead?: boolean; fileWrite?: boolean; network?: boolean; terminal?: boolean };
  enabled: boolean; next_run_at: Date | string | null; last_run_at: Date | string | null; last_run_id: string | null;
  created_at: Date | string; updated_at: Date | string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const aad = (userId: string, id: string) => `schedule:${userId}:${id}`;
const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());

function toSchedule(ctx: Context, row: Row): AgentSchedule {
  const ref = { userId: row.user_id, id: row.id };
  const timing: ScheduleTiming = { kind: row.kind, timezone: row.timezone,
    ...(row.at ? { at: iso(row.at)! } : {}), ...(row.time_of_day ? { timeOfDay: row.time_of_day } : {}),
    ...(row.weekday !== null ? { weekday: row.weekday } : {}), ...(row.cron ? { cron: row.cron } : {}) };
  const p = row.permissions ?? {};
  return {
    id: row.id, userId: row.user_id, agentId: row.agent_id, agentName: row.agent_name, name: row.name,
    timing, task: decryptSecret(ctx.config.masterKey, row.task, aad(ref.userId, ref.id)),
    allow: { fileRead: !!p.fileRead, fileWrite: !!p.fileWrite, network: !!p.network, terminal: !!p.terminal },
    enabled: row.enabled,
    nextRunAt: iso(row.next_run_at),
    lastRunAt: iso(row.last_run_at),
    lastRunId: row.last_run_id,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

export interface ScheduleInput {
  agentId: string;
  agentName: string;
  name: string;
  timing: ScheduleTiming;
  task: string;
  request: RunInput;
  allow: AgentSchedule["allow"];
  nextRunAt: string | null;
}

export async function createSchedule(ctx: Context, userId: string, input: ScheduleInput): Promise<AgentSchedule> {
  const id = randomUUID();
  const aadValue = aad(userId, id);
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO agent_schedules (id, user_id, agent_id, agent_name, name, kind, at, time_of_day, weekday, cron, timezone, task, request, permissions, next_run_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [id, userId, input.agentId, input.agentName, input.name, input.timing.kind, input.timing.at ? new Date(input.timing.at) : null,
      input.timing.timeOfDay ?? null, input.timing.weekday ?? null, input.timing.cron ?? null, input.timing.timezone,
      encryptSecret(ctx.config.masterKey, input.task, aadValue),
      encryptSecret(ctx.config.masterKey, JSON.stringify(input.request), aadValue),
      JSON.stringify(input.allow), input.nextRunAt ? new Date(input.nextRunAt) : null]);
  return toSchedule(ctx, row!);
}

export async function getSchedule(ctx: Context, userId: string, id: string): Promise<ScheduleWithRequest | null> {
  if (!UUID.test(id)) return null;
  const [row] = await ctx.db.query<Row>("SELECT * FROM agent_schedules WHERE id = $1 AND user_id = $2", [id, userId]);
  if (!row) return null;
  return { ...toSchedule(ctx, row), request: JSON.parse(decryptSecret(ctx.config.masterKey, row.request, aad(userId, id))) as RunInput };
}

export async function listSchedules(ctx: Context, userId: string, agentId?: string): Promise<AgentSchedule[]> {
  const rows = await ctx.db.query<Row>("SELECT * FROM agent_schedules WHERE user_id = $1 ORDER BY created_at DESC", [userId]);
  return rows.filter((r) => !agentId || r.agent_id === agentId).map((r) => toSchedule(ctx, r));
}

export async function listAllSchedules(ctx: Context): Promise<string[]> {
  const rows = await ctx.db.query<{ id: string }>("SELECT id FROM agent_schedules");
  return rows.map((r) => r.id);
}

export async function updateSchedule(ctx: Context, userId: string, id: string, patch: Partial<ScheduleInput> & { enabled?: boolean; lastRunAt?: Date; lastRunId?: string }): Promise<AgentSchedule | null> {
  if (!UUID.test(id)) return null;
  const sets: string[] = [];
  const values: unknown[] = [id, userId];
  const set = (column: string, value: unknown) => { values.push(value); sets.push(`${column} = $${values.length}`); };
  if (patch.timing) {
    set("kind", patch.timing.kind);
    set("at", patch.timing.at ? new Date(patch.timing.at) : null);
    set("time_of_day", patch.timing.timeOfDay ?? null);
    set("weekday", patch.timing.weekday ?? null);
    set("cron", patch.timing.cron ?? null);
    set("timezone", patch.timing.timezone);
  }
  if (patch.name !== undefined) set("name", patch.name);
  if (patch.task !== undefined) set("task", encryptSecret(ctx.config.masterKey, patch.task, aad(userId, id)));
  if (patch.request !== undefined) set("request", encryptSecret(ctx.config.masterKey, JSON.stringify(patch.request), aad(userId, id)));
  if (patch.allow !== undefined) set("permissions", JSON.stringify(patch.allow));
  if (patch.enabled !== undefined) set("enabled", patch.enabled);
  if (patch.nextRunAt !== undefined) set("next_run_at", patch.nextRunAt ? new Date(patch.nextRunAt) : null);
  if (patch.lastRunAt !== undefined) set("last_run_at", patch.lastRunAt);
  if (patch.lastRunId !== undefined) set("last_run_id", patch.lastRunId);
  if (!sets.length) return null;
  const [row] = await ctx.db.query<Row>(
    `UPDATE agent_schedules SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING *`, values);
  return row ? toSchedule(ctx, row) : null;
}

export async function deleteSchedule(ctx: Context, userId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  await ctx.db.query("UPDATE agent_runs SET schedule_id = NULL WHERE schedule_id = $1 AND user_id = $2", [id, userId]);
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM agent_schedules WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
  return rows.length > 0;
}

export async function dueSchedules(ctx: Context, now = new Date()): Promise<string[]> {
  const rows = await ctx.db.query<{ id: string }>(
    "SELECT id FROM agent_schedules WHERE enabled AND next_run_at IS NOT NULL AND next_run_at <= $1 ORDER BY next_run_at", [now]);
  return rows.map((r) => r.id);
}
