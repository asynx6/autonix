/** Task board and workflows: everything the user sees and controls around orchestration. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser, type Context } from "../context.js";
import { AppError } from "../errors.js";
import { runSchema } from "../runs/schema.js";
import { streamCompletion } from "../providers.js";
import { createTask, deleteTask, getTask, listTasks, updateTask } from "../tasks/store.js";
import { runBoard, startTask, startBoard, stopBoard } from "../tasks/board.js";
import { checkSteps, deleteWorkflow, listWorkflows, saveWorkflow, startWorkflow, workflowStepsSchema } from "../workflows.js";

const planSchema = z.object({
  tasks: z.array(z.object({
    title: z.string().min(1).max(200), task: z.string().min(1).max(4_000),
    agentId: z.string().max(60).default(""), dependsOn: z.array(z.number().int().min(0)).max(10).default([]),
  })).min(1).max(8),
});

const taskSchema = z.object({
  title: z.string().min(1).max(200),
  task: z.string().min(1).max(4_000),
  agentId: z.string().min(1).max(60),
  priority: z.number().int().min(1).max(3).default(2),
  dependsOn: z.array(z.string().max(60)).max(10).default([]),
  whenStep: z.string().max(60).nullable().optional(),
  whenOutcome: z.enum(["pass", "fail"]).nullable().optional(),
  reviewAgentId: z.string().max(60).nullable().optional(),
  maxRounds: z.number().int().min(1).max(5).default(1),
  request: runSchema,
});

export async function taskRoutes(app: FastifyInstance, ctx: Context) {
  app.get("/api/tasks", async (request) => {
    const user = requireUser(request);
    return { tasks: await listTasks(ctx, user.id) };
  });

  /** Adds a task. With `start`, the board picks it up at once. */
  app.post("/api/tasks", async (request) => {
    const user = requireUser(request);
    const body = taskSchema.parse(request.body);
    const input = { ...body.request, agentId: body.agentId };
    const task = await createTask(ctx, user.id, {
      title: body.title, task: body.task, agentId: body.agentId,
      agentName: input.team.find((m) => m.id === body.agentId)?.name ?? "",
      request: input, priority: body.priority, dependsOn: body.dependsOn,
      whenStep: body.whenStep ?? null, whenOutcome: body.whenOutcome ?? null,
      reviewAgentId: body.reviewAgentId ?? null, maxRounds: body.maxRounds,
    });
    void runBoard(ctx).catch(() => {});
    return task;
  });

  app.patch("/api/tasks/:id", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    if (!(await getTask(ctx, user.id, id))) throw new AppError(404, "not_found");
    const body = z.object({
      title: z.string().min(1).max(200).optional(), priority: z.number().int().min(1).max(3).optional(),
      task: z.string().min(1).max(4_000).optional(),
    }).parse(request.body);
    const task = await updateTask(ctx, user.id, id, body);
    return task!;
  });

  app.delete("/api/tasks/:id", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    if (!(await deleteTask(ctx, user.id, id))) throw new AppError(404, "not_found");
    return { ok: true };
  });

  /** Tries a queued task again (after a failure or a skipped branch). */
  app.post("/api/tasks/:id/start", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const task = await getTask(ctx, user.id, id);
    if (!task) throw new AppError(404, "not_found");
    if (task.status === "running" || task.status === "done") throw new AppError(409, "task_not_startable");
    const reset = await updateTask(ctx, user.id, id, { status: "queued", outcome: null, reviewRounds: 0, reviewNotes: null });
    void runBoard(ctx).catch(() => {});
    return reset!;
  });

  /** Manager: the model splits a goal into tasks, one per agent, and puts them on the board. */
  app.post("/api/tasks/plan", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
    const user = requireUser(request);
    const body = z.object({ goal: z.string().min(3).max(4_000), request: runSchema }).parse(request.body);
    const { provider, model, team } = body.request;
    if (!team.length) throw new AppError(400, "invalid_input", "Save an agent first so the manager has someone to ask.");
    let text = "";
    try {
      await streamCompletion(ctx.fetcher, {
        baseUrl: provider.baseUrl, apiKey: provider.apiKey, headers: {},
        settings: { temperature: 0.2, maxOutputTokens: 1_500, stream: true, retries: 1, timeoutSeconds: 180 },
      }, {
        model, tools: [], signal: AbortSignal.timeout(180_000), onDelta: (d) => { text += d; },
        system: `You split a goal into tasks for a team of agents. Reply with JSON only: {"tasks":[{"title":"...","task":"...","agentId":"...","dependsOn":[index,...]}]}. Use 2 to 6 tasks. dependsOn holds the 0-based indexes of tasks that must finish first. Agents: ${team.map((m) => `${m.id} (${m.name}: ${m.description})`).join("; ")}`,
        turns: [{ role: "user", content: body.goal }],
      });
    } catch (error) {
      throw new AppError(502, "plan_failed", (error as Error).message.slice(0, 200));
    }
    const parsed = planSchema.safeParse(JSON.parse((/({[\s\S]*})/.exec(text)?.[1] ?? "{}").replace(/^```(?:json)?|```$/g, "")) as unknown);
    if (!parsed.success) throw new AppError(502, "plan_failed", "The model did not return a usable task list.");
    const created = [];
    for (const [index, item] of parsed.data.tasks.entries()) {
      const member = team.find((m) => m.id === item.agentId) ?? team[Math.min(index % team.length, team.length - 1)]!;
      const task = await createTask(ctx, user.id, {
        title: item.title.slice(0, 200), task: item.task.slice(0, 4_000), agentId: member.id, agentName: member.name,
        request: { ...body.request, agentId: member.id, messages: [{ role: "user", content: item.task.slice(0, 4_000) }] },
        dependsOn: created.filter((_, i) => item.dependsOn.includes(i)).map((t) => t.id),
      });
      created.push(task);
    }
    void runBoard(ctx).catch(() => {});
    return { tasks: created };
  });

  app.get("/api/workflows", async (request) => {
    const user = requireUser(request);
    return { workflows: await listWorkflows(ctx, user.id) };
  });

  app.post("/api/workflows", async (request) => {
    const user = requireUser(request);
    const body = z.object({ name: z.string().min(1).max(120), steps: workflowStepsSchema, request: runSchema }).parse(request.body);
    const problem = checkSteps(body.steps, body.request.team);
    if (problem) throw new AppError(400, "invalid_workflow", problem);
    return saveWorkflow(ctx, user.id, body.name, body.steps, body.request);
  });

  app.delete("/api/workflows/:id", async (request) => {
    const user = requireUser(request);
    if (!(await deleteWorkflow(ctx, user.id, (request.params as { id: string }).id))) throw new AppError(404, "not_found");
    return { ok: true };
  });

  /** Runs every step of a workflow onto the board. */
  app.post("/api/workflows/:id/start", async (request) => {
    const user = requireUser(request);
    const tasks = await startWorkflow(ctx, user.id, (request.params as { id: string }).id);
    if (!tasks.length) throw new AppError(404, "not_found");
    void runBoard(ctx).catch(() => {});
    return { tasks };
  });
}

export { startTask, startBoard, stopBoard };
