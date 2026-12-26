/** Workflows: a named set of steps, each a task, with order, branches and a review loop. */
import { randomUUID } from "node:crypto";
import type { Context } from "./context.js";
import { encryptSecret, decryptSecret } from "./crypto.js";
import type { RunInput } from "./runs/schema.js";
import { z } from "zod";
import { createTask, type AgentTask } from "./tasks/store.js";

export const stepSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,30}$/),
  title: z.string().min(1).max(200),
  task: z.string().min(1).max(4_000),
  agentId: z.string().min(1).max(60),
  /** Step ids that must finish first (all of them, in parallel). */
  needs: z.array(z.string().max(30)).max(10).default([]),
  /** Runs only when this step ended with `outcome`; usually paired with `needs`. */
  when: z.object({ step: z.string().max(30), outcome: z.enum(["pass", "fail"]) }).optional(),
  /** Review gate: this agent checks the result; failures loop back up to `maxRounds` times. */
  review: z.object({ agentId: z.string().min(1).max(60), maxRounds: z.number().int().min(1).max(5).default(1) }).optional(),
  priority: z.number().int().min(1).max(3).default(2),
});
export const workflowStepsSchema = z.array(stepSchema).min(1).max(20);
export type WorkflowStep = z.infer<typeof stepSchema>;

export interface Workflow {
  id: string;
  name: string;
  steps: WorkflowStep[];
  createdAt: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const aad = (userId: string, id: string) => `workflow:${userId}:${id}`;

export async function saveWorkflow(ctx: Context, userId: string, name: string, steps: WorkflowStep[], request: RunInput): Promise<Workflow> {
  const id = randomUUID();
  const [row] = await ctx.db.query<{ id: string; name: string; steps: WorkflowStep[]; created_at: Date | string }>(
    `INSERT INTO agent_workflows (id, user_id, name, steps, request) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, steps, created_at`,
    [id, userId, name, JSON.stringify(steps), encryptSecret(ctx.config.masterKey, JSON.stringify(request), aad(userId, id))]);
  return { id: row!.id, name: row!.name, steps: row!.steps, createdAt: new Date(row!.created_at).toISOString() };
}

export async function listWorkflows(ctx: Context, userId: string): Promise<Workflow[]> {
  const rows = await ctx.db.query<{ id: string; name: string; steps: WorkflowStep[]; created_at: Date | string }>(
    "SELECT id, name, steps, created_at FROM agent_workflows WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50", [userId]);
  return rows.map((r) => ({ id: r.id, name: r.name, steps: r.steps, createdAt: new Date(r.created_at).toISOString() }));
}

export async function getWorkflow(ctx: Context, userId: string, id: string): Promise<{ workflow: Workflow; request: RunInput } | null> {
  if (!UUID.test(id)) return null;
  const [row] = await ctx.db.query<{ id: string; name: string; steps: WorkflowStep[]; request: string; created_at: Date | string }>(
    "SELECT * FROM agent_workflows WHERE id = $1 AND user_id = $2", [id, userId]);
  if (!row) return null;
  return {
    workflow: { id: row.id, name: row.name, steps: row.steps, createdAt: new Date(row.created_at).toISOString() },
    request: JSON.parse(decryptSecret(ctx.config.masterKey, row.request, aad(userId, id))) as RunInput,
  };
}

export async function deleteWorkflow(ctx: Context, userId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM agent_workflows WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
  return rows.length > 0;
}

/** Starts a workflow: one task per step, dependencies and branches turned into task links. */
export async function startWorkflow(ctx: Context, userId: string, id: string): Promise<AgentTask[]> {
  const found = await getWorkflow(ctx, userId, id);
  if (!found) return [];
  const { workflow, request } = found;
  const ids = new Map<string, string>();
  const created: AgentTask[] = [];
  // Steps are created in order, so a step's `needs` already have a task id.
  for (const step of workflow.steps) {
    const agent = request.team.find((m) => m.id === step.agentId);
    const dependsOn = step.needs.map((n) => ids.get(n)).filter((v): v is string => !!v);
    const whenStep = step.when ? ids.get(step.when.step) ?? null : null;
    const stepRequest: RunInput = {
      ...request,
      agentId: step.agentId,
      messages: [{ role: "user", content: step.task }],
    };
    const task = await createTask(ctx, userId, {
      title: step.title, task: step.task, agentId: step.agentId, agentName: agent?.name ?? step.agentId,
      request: stepRequest, priority: step.priority, dependsOn,
      whenStep, whenOutcome: step.when?.outcome ?? null,
      reviewAgentId: step.review?.agentId ?? null, maxRounds: step.review?.maxRounds ?? 1,
      workflowId: workflow.id,
    });
    ids.set(step.id, task.id);
    created.push(task);
  }
  return created;
}

/** Checks a workflow before saving: no unknown step references, no cycles, agents exist. */
export function checkSteps(steps: WorkflowStep[], team: { id: string }[]): string | null {
  const known = new Set(steps.map((s) => s.id));
  if (known.size !== steps.length) return "Every step needs its own id.";
  const memberIds = new Set(team.map((m) => m.id));
  for (const step of steps) {
    if (!memberIds.has(step.agentId)) return `Step "${step.title}" uses an agent that is not saved.`;
    for (const need of step.needs) if (!known.has(need) || need === step.id) return `Step "${step.title}" needs a step that does not exist.`;
    if (step.when) {
      if (!known.has(step.when.step) || step.when.step === step.id) return `Step "${step.title}" watches a step that does not exist.`;
      if (!step.needs.includes(step.when.step)) return `Step "${step.title}" runs only when "${step.when.step}" ends, so that step must also be in its needs.`;
    }
    if (step.review && !memberIds.has(step.review.agentId)) return `Step "${step.title}" has a reviewer that is not saved.`;
  }
  // Cycle check: walk dependencies.
  const byId = new Map(steps.map((s) => [s.id, s]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    const seen = state.get(id);
    if (seen === 1) return false;
    if (seen === 2) return true;
    state.set(id, 1);
    for (const need of byId.get(id)?.needs ?? []) if (!visit(need)) return false;
    state.set(id, 2);
    return true;
  };
  for (const step of steps) if (!visit(step.id)) return "The steps wait on each other in a loop.";
  return null;
}
