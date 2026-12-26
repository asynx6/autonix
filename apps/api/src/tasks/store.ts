/** Task board: queued, running, needs you, done. Steps of a workflow are tasks with dependencies. */
import { randomUUID } from "node:crypto";
import type { Context } from "../context.js";
import { decryptSecret, encryptSecret } from "../crypto.js";
import type { RunInput } from "../runs/schema.js";

export type TaskStatus = "queued" | "running" | "needs_you" | "done" | "failed" | "skipped";
export type Outcome = "pass" | "fail";

export interface AgentTask {
  id: string;
  userId: string;
  workflowId: string | null;
  title: string;
  task: string;
  agentId: string;
  agentName: string;
  status: TaskStatus;
  outcome: Outcome | null;
  /** 1 high, 2 normal, 3 low. */
  priority: number;
  dependsOn: string[];
  /** Runs only when this step ended with the given outcome. */
  whenStep: string | null;
  whenOutcome: Outcome | null;
  runId: string | null;
  reviewAgentId: string | null;
  reviewRunId: string | null;
  reviewRounds: number;
  maxRounds: number;
  result: string | null;
  reviewNotes: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string; user_id: string; workflow_id: string | null; title: string; task: string; request: string;
  agent_id: string; agent_name: string; status: TaskStatus; outcome: Outcome | null; priority: number;
  depends_on: string[] | null; when_step: string | null; when_outcome: Outcome | null;
  run_id: string | null; review_agent_id: string | null; review_run_id: string | null;
  review_rounds: number; max_rounds: number; result: string | null; review_notes: string | null;
  created_at: Date | string; updated_at: Date | string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID.test(v);
const aad = (userId: string, taskId: string) => `task:${userId}:${taskId}`;
const iso = (v: Date | string) => new Date(v).toISOString();
const seal = (ctx: Context, userId: string, taskId: string, value: string) => encryptSecret(ctx.config.masterKey, value, aad(userId, taskId));
const unseal = (ctx: Context, userId: string, taskId: string, value: string | null) =>
  value === null ? null : decryptSecret(ctx.config.masterKey, value, aad(userId, taskId));

function toTask(ctx: Context, row: Row): AgentTask {
  return {
    id: row.id, userId: row.user_id, workflowId: row.workflow_id, title: row.title,
    task: unseal(ctx, row.user_id, row.id, row.task) ?? "", agentId: row.agent_id, agentName: row.agent_name,
    status: row.status, outcome: row.outcome, priority: row.priority,
    dependsOn: row.depends_on ?? [], whenStep: row.when_step, whenOutcome: row.when_outcome,
    runId: row.run_id, reviewAgentId: row.review_agent_id, reviewRunId: row.review_run_id,
    reviewRounds: row.review_rounds, maxRounds: row.max_rounds,
    result: unseal(ctx, row.user_id, row.id, row.result),
    reviewNotes: unseal(ctx, row.user_id, row.id, row.review_notes),
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  };
}

export interface TaskInput {
  title: string;
  task: string;
  agentId: string;
  agentName: string;
  request: RunInput;
  priority?: number;
  dependsOn?: string[];
  whenStep?: string | null;
  whenOutcome?: Outcome | null;
  reviewAgentId?: string | null;
  maxRounds?: number;
  workflowId?: string | null;
}

export async function createTask(ctx: Context, userId: string, input: TaskInput): Promise<AgentTask> {
  const id = randomUUID();
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO agent_tasks (id, user_id, workflow_id, title, task, request, agent_id, agent_name, priority, depends_on, when_step, when_outcome, review_agent_id, max_rounds)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [id, userId, input.workflowId ?? null, input.title, seal(ctx, userId, id, input.task), seal(ctx, userId, id, JSON.stringify(input.request)),
      input.agentId, input.agentName, input.priority ?? 2, input.dependsOn ?? [], input.whenStep ?? null, input.whenOutcome ?? null,
      input.reviewAgentId ?? null, input.maxRounds ?? 1]);
  return toTask(ctx, row!);
}

export async function getTask(ctx: Context, userId: string, id: string): Promise<AgentTask | null> {
  if (!UUID.test(id)) return null;
  const [row] = await ctx.db.query<Row>("SELECT * FROM agent_tasks WHERE id = $1 AND user_id = $2", [id, userId]);
  return row ? toTask(ctx, row) : null;
}

export async function getTaskRequest(ctx: Context, userId: string, id: string): Promise<RunInput | null> {
  if (!UUID.test(id)) return null;
  const [row] = await ctx.db.query<Row>("SELECT * FROM agent_tasks WHERE id = $1 AND user_id = $2", [id, userId]);
  if (!row) return null;
  return JSON.parse(decryptSecret(ctx.config.masterKey, row.request, aad(userId, id))) as RunInput;
}

export async function listTasks(ctx: Context, userId: string): Promise<AgentTask[]> {
  const rows = await ctx.db.query<Row>(
    "SELECT * FROM agent_tasks WHERE user_id = $1 ORDER BY priority, created_at LIMIT 300", [userId]);
  return rows.map((row) => toTask(ctx, row));
}

/** Every user's tasks (used by the background loop, one user at a time). */
export async function listQueuedTasks(ctx: Context): Promise<AgentTask[]> {
  const rows = await ctx.db.query<Row>("SELECT * FROM agent_tasks WHERE status = 'queued' ORDER BY priority, created_at LIMIT 100");
  return rows.map((row) => toTask(ctx, row));
}

export async function listAllTasks(ctx: Context): Promise<AgentTask[]> {
  const rows = await ctx.db.query<Row>("SELECT * FROM agent_tasks ORDER BY priority, created_at LIMIT 300");
  return rows.map((row) => toTask(ctx, row));
}

export async function updateTask(ctx: Context, userId: string, id: string, patch: Partial<{
  status: TaskStatus; outcome: Outcome | null; priority: number; runId: string | null; reviewRunId: string | null;
  reviewRounds: number; result: string | null; reviewNotes: string | null; title: string; task: string;
}>): Promise<AgentTask | null> {
  if (!UUID.test(id)) return null;
  const sets: string[] = [];
  const values: unknown[] = [];
  const set = (column: string, value: unknown) => { values.push(value); sets.push(`${column} = $${values.length}`); };
  if (patch.status !== undefined) set("status", patch.status);
  if (patch.outcome !== undefined) set("outcome", patch.outcome);
  if (patch.priority !== undefined) set("priority", patch.priority);
  if (patch.runId !== undefined) set("run_id", patch.runId);
  if (patch.reviewRunId !== undefined) set("review_run_id", patch.reviewRunId);
  if (patch.reviewRounds !== undefined) set("review_rounds", patch.reviewRounds);
  if (patch.result !== undefined) set("result", patch.result === null ? null : seal(ctx, userId, id, patch.result));
  if (patch.reviewNotes !== undefined) set("review_notes", patch.reviewNotes === null ? null : seal(ctx, userId, id, patch.reviewNotes));
  if (patch.title !== undefined) set("title", patch.title);
  if (patch.task !== undefined) set("task", seal(ctx, userId, id, patch.task));
  if (!sets.length) return null;
  values.push(id, userId);
  const [row] = await ctx.db.query<Row>(
    `UPDATE agent_tasks SET ${sets.join(", ")}, updated_at = now() WHERE id = $${values.length - 1} AND user_id = $${values.length} RETURNING *`, values);
  return row ? toTask(ctx, row) : null;
}

export async function deleteTask(ctx: Context, userId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM agent_tasks WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
  return rows.length > 0;
}

/** The task a run belongs to, and whether that run is the review. */
export async function taskForRun(ctx: Context, runId: string): Promise<{ task: AgentTask; review: boolean } | null> {
  if (!UUID.test(runId)) return null;
  const rows = await ctx.db.query<Row>("SELECT * FROM agent_tasks WHERE run_id = $1 OR review_run_id = $1 LIMIT 1", [runId]);
  const row = rows[0];
  if (!row) return null;
  return { task: toTask(ctx, row), review: row.review_run_id === runId };
}
