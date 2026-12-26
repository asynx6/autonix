/** Agent runs stored on the server: request, events, files and token use, all encrypted at rest. */
import { randomUUID } from "node:crypto";
import type { Context } from "../context.js";
import { decryptSecret, encryptSecret } from "../crypto.js";
import type { RunInput } from "./schema.js";

export type RunStatus = "running" | "done" | "failed" | "cancelled" | "interrupted";

export type RunEvent =
  | { type: "step"; id: string; kind: string; label: string; detail?: string }
  | { type: "stepEnd"; id: string; status: "done" | "error"; detail?: string }
  | { type: "text"; delta: string }
  | { type: "sources"; sources: { title: string; url: string; domain: string }[] }
  | { type: "attachment"; file: { name: string; size: number } }
  | { type: "approve"; runId: string; callId: string; title: string; description: string }
  | { type: "question"; callId: string; question: string }
  | { type: "answered"; callId: string; answer: string }
  | { type: "steered"; text: string }
  | { type: "files" }
  | { type: "skills" }
  | { type: "error"; message: string }
  | { type: "done"; status?: RunStatus; reportFile?: string };

export type StoredEvent = RunEvent & { seq: number };

export interface RunRef {
  id: string;
  userId: string;
}

export interface AgentRun {
  id: string;
  userId: string;
  agentId: string | null;
  agentName: string;
  task: string;
  scheduleId?: string | null;
  /** False until the user has seen this run in the history (scheduled runs start unseen). */
  seen?: boolean;
  status: RunStatus;
  error: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  finishedAt: string | null;
}

export interface RunSummary extends AgentRun {
  eventCount: number;
}

export interface RunDetail extends AgentRun {
  request: RunInput;
  events: StoredEvent[];
  files: { name: string; size: number }[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const aad = (userId: string, runId: string) => `agentrun:${userId}:${runId}`;
const iso = (value: Date | string) => new Date(value).toISOString();
const seal = (ctx: Context, run: RunRef, value: string) => encryptSecret(ctx.config.masterKey, value, aad(run.userId, run.id));
const unseal = (ctx: Context, run: RunRef, value: string | null) =>
  value === null ? null : decryptSecret(ctx.config.masterKey, value, aad(run.userId, run.id));

interface Row {
  id: string; user_id: string; agent_id: string | null; agent_name: string; task: string; request: string;
  schedule_id?: string | null; seen?: boolean;
  status: RunStatus; error: string | null; input_tokens: number; output_tokens: number;
  created_at: Date | string; finished_at: Date | string | null;
}

function toRun(ctx: Context, row: Row): AgentRun {
  const ref = { id: row.id, userId: row.user_id };
  return {
    id: row.id,
    userId: row.user_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    task: unseal(ctx, ref, row.task) ?? "",
    scheduleId: row.schedule_id ?? null,
    seen: row.seen ?? true,
    status: row.status,
    error: unseal(ctx, ref, row.error),
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    createdAt: iso(row.created_at),
    finishedAt: row.finished_at ? iso(row.finished_at) : null,
  };
}

export async function createAgentRun(ctx: Context, userId: string, input: RunInput, options: { scheduleId?: string; seen?: boolean } = {}): Promise<AgentRun> {
  const id = randomUUID();
  const ref = { id, userId };
  const task = input.messages.findLast((m) => m.role === "user")?.content ?? "";
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO agent_runs (id, user_id, agent_id, agent_name, task, request, status, schedule_id, seen)
     VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, $8) RETURNING *`,
    [id, userId, input.agentId ?? null, input.team.find((m) => m.id === input.agentId)?.name ?? "",
      seal(ctx, ref, task.slice(0, 2_000)), seal(ctx, ref, JSON.stringify(input)),
      options.scheduleId ?? null, options.seen ?? true]);
  return toRun(ctx, row!);
}

/** Marks the runs of a schedule the user has looked at as seen. */
export async function markRunsSeen(ctx: Context, userId: string, ids?: string[]): Promise<void> {
  if (ids?.length) {
    for (const id of ids) if (UUID.test(id)) await ctx.db.query("UPDATE agent_runs SET seen = true WHERE id = $1 AND user_id = $2", [id, userId]);
    return;
  }
  await ctx.db.query("UPDATE agent_runs SET seen = true WHERE user_id = $1 AND seen = false", [userId]);
}

export async function getAgentRun(ctx: Context, userId: string, id: string): Promise<RunDetail | null> {
  if (!UUID.test(id)) return null;
  const [row] = await ctx.db.query<Row>("SELECT * FROM agent_runs WHERE id = $1 AND user_id = $2", [id, userId]);
  if (!row) return null;
  const ref = { id: row.id, userId: row.user_id };
  const events = await listRunEvents(ctx, ref);
  const files = await ctx.db.query<{ name: string; size: number }>(
    "SELECT name, size FROM agent_run_files WHERE run_id = $1 ORDER BY name", [id]);
  return {
    ...toRun(ctx, row),
    request: JSON.parse(unseal(ctx, ref, row.request)!) as RunInput,
    events,
    files,
  };
}

export async function getAgentRunRequest(ctx: Context, userId: string, id: string): Promise<{ run: AgentRun; request: RunInput } | null> {
  if (!UUID.test(id)) return null;
  const [row] = await ctx.db.query<Row>("SELECT * FROM agent_runs WHERE id = $1 AND user_id = $2", [id, userId]);
  if (!row) return null;
  const ref = { id: row.id, userId: row.user_id };
  return { run: toRun(ctx, row), request: JSON.parse(unseal(ctx, ref, row.request)!) as RunInput };
}

/** Agent runs for the activity list; chat runs (no agent) are kept but not listed there. */
export async function listAgentRuns(ctx: Context, userId: string, agentId?: string): Promise<RunSummary[]> {
  const rows = await ctx.db.query<Row & { event_count: number }>(
    `SELECT r.*, (SELECT count(*)::int FROM agent_run_events e WHERE e.run_id = r.id) AS event_count
     FROM agent_runs r WHERE r.user_id = $1 AND r.agent_id IS NOT NULL ORDER BY r.created_at DESC LIMIT 200`, [userId]);
  return rows
    .filter((row) => !agentId || row.agent_id === agentId)
    .map((row) => ({ ...toRun(ctx, row), eventCount: row.event_count }));
}

export async function appendRunEvent(ctx: Context, run: RunRef, event: RunEvent): Promise<number> {
  const [row] = await ctx.db.query<{ seq: number }>(
    `INSERT INTO agent_run_events (run_id, seq, event)
     SELECT $1, COALESCE(MAX(seq), 0) + 1, $2 FROM agent_run_events WHERE run_id = $1 RETURNING seq`,
    [run.id, seal(ctx, run, JSON.stringify(event))]);
  return row!.seq;
}

export async function listRunEvents(ctx: Context, run: RunRef, after = 0): Promise<StoredEvent[]> {
  const rows = await ctx.db.query<{ seq: number; event: string }>(
    "SELECT seq, event FROM agent_run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq", [run.id, after]);
  return rows.map((row) => ({
    ...(JSON.parse(decryptSecret(ctx.config.masterKey, row.event, aad(run.userId, run.id))) as RunEvent),
    seq: row.seq,
  }));
}

export async function addRunFile(ctx: Context, run: RunRef, file: { name: string; size: number }): Promise<void> {
  await ctx.db.query(
    "INSERT INTO agent_run_files (run_id, name, size) VALUES ($1, $2, $3) ON CONFLICT (run_id, name) DO UPDATE SET size = EXCLUDED.size",
    [run.id, file.name.slice(0, 500), file.size]);
}

export async function finishAgentRun(ctx: Context, run: RunRef, status: RunStatus, patch: { error?: string | null; inputTokens?: number; outputTokens?: number } = {}): Promise<void> {
  await ctx.db.query(
    `UPDATE agent_runs SET status = $3, error = $4, input_tokens = $5, output_tokens = $6, finished_at = now()
     WHERE id = $1 AND user_id = $2`,
    [run.id, run.userId, status,
      patch.error === undefined ? null : patch.error === null ? null : seal(ctx, run, patch.error),
      patch.inputTokens ?? 0, patch.outputTokens ?? 0]);
}

export async function deleteAgentRun(ctx: Context, userId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM agent_runs WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
  return rows.length > 0;
}

/** Runs left in "running" by an earlier process can never finish. */
export async function interruptRunningAgentRuns(ctx: Context): Promise<void> {
  await ctx.db.query("UPDATE agent_runs SET status = 'interrupted', finished_at = now() WHERE status = 'running'");
}
