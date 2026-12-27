/**
 * Runs on the server: start one, stream it live, follow it later, stop it, delete it.
 * Kept in the database so that closing the tab (or a restart) loses no history.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ensureWorkspace, openStream, requireUser, type Context } from "../context.js";
import { clearAgentMemory, readAgentMemory } from "../agentMemory.js";
import { AppError, notFound } from "../errors.js";
import { describe } from "../errors-text.js";
import { listModels, type ProviderConnection } from "../providers.js";
import { activeCount, answerAgentRun, cancelAgentRun, isActive, jobApprovals, jobQuestions, startAgentRun, steerAgentRun, stopForDelete, subscribe } from "../runs/jobs.js";
import { runSchema } from "../runs/schema.js";
import { readUserLimits, tokensUsedToday } from "../limits.js";
import { deleteRunCheckpoints } from "../control/checkpoints.js";
import { audit } from "../control/audit.js";
import {
  createAgentRun, deleteAgentRun, getAgentRun, interruptRunningAgentRuns, listAgentRuns, listRunEvents, markRunsSeen,
  type StoredEvent,
} from "../runs/store.js";

const MAX_RUNS_PER_USER = 8;

const connection = (provider: { name: string; baseUrl: string; apiKey: string }, input: { temperature: number; maxTokens: number; stream: boolean }): ProviderConnection => ({
  baseUrl: provider.baseUrl,
  apiKey: provider.apiKey,
  headers: {},
  settings: { temperature: input.temperature, maxOutputTokens: input.maxTokens, stream: input.stream, retries: 1, timeoutSeconds: 300 },
});

export async function runRoutes(app: FastifyInstance, ctx: Context) {
  // A run left in "running" by an earlier process can never finish.
  await interruptRunningAgentRuns(ctx);

  app.post("/api/provider/test", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
    requireUser(request);
    const provider = runSchema.shape.provider.safeParse(request.body);
    if (!provider.success) return { ok: false, message: "Enter a valid base URL" };
    try {
      const models = await listModels(ctx.fetcher, connection(provider.data, { temperature: 0, maxTokens: 1, stream: false }));
      return { ok: true, message: `Connected — ${models.length} models available` };
    } catch (error) {
      return { ok: false, message: describe(error instanceof AppError ? error.code : "", provider.data.name) };
    }
  });

  app.post("/api/runs/:id/approve", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const { callId, approved } = z.object({ callId: z.string().max(100), approved: z.boolean() }).parse(request.body);
    const run = await getAgentRun(ctx, user.id, id);
    if (!run) throw notFound();
    const pending = jobApprovals(id)?.get(callId);
    if (!pending) throw notFound();
    pending.resolve(approved);
    return { ok: true };
  });

  app.post("/api/runs", { bodyLimit: 12 * 1024 * 1024 }, async (request, reply) => {
    const user = requireUser(request);
    const input = runSchema.parse(request.body);
    const limits = await readUserLimits(ctx, user.id);
    if (activeCount(user.id) >= Math.min(limits.maxConcurrent, MAX_RUNS_PER_USER)) throw new AppError(429, "rate_limited");
    if (await tokensUsedToday(ctx, user.id) >= limits.maxDailyTokens) throw new AppError(429, "daily_limit");

    const run = await createAgentRun(ctx, user.id, input);
    startAgentRun(ctx, run, input);
    await audit(ctx, user.id, "run.start", run.agentName || "chat", run.id);

    // The caller may follow the run right away; closing this stream does not stop it.
    reply.header("x-run-id", run.id);
    const stream = openStream(reply, () => stop());
    let last = 0;
    let live = false;
    let closed = false;
    const queued: StoredEvent[] = [];
    let off = () => {};
    const stop = () => {
      if (closed) return;
      closed = true;
      off();
      queued.length = 0;
      stream.end();
    };
    const send = (event: StoredEvent) => {
      if (closed || event.seq <= last) return;
      last = event.seq;
      stream.send(event);
      if (event.type === "done") stop();
    };
    off = subscribe(run.id, (event) => (live ? send(event) : queued.push(event)));
    try {
      for (const event of await listRunEvents(ctx, { id: run.id, userId: user.id })) send(event);
      live = true;
      for (const event of queued.splice(0)) send(event);
      if (!closed && !isActive(run.id)) stop();
    } catch {
      stop();
    }
  });

  app.get("/api/runs", async (request) => {
    const user = requireUser(request);
    const agentId = (request.query as { agentId?: unknown } | undefined)?.agentId;
    return { runs: await listAgentRuns(ctx, user.id, typeof agentId === "string" ? agentId : undefined) };
  });

  /** Marks runs as seen once the user opens the history. */
  app.post("/api/runs/seen", async (request) => {
    const user = requireUser(request);
    const { ids } = z.object({ ids: z.array(z.string().max(60)).max(200).optional() }).parse(request.body ?? {});
    await markRunsSeen(ctx, user.id, ids);
    return { ok: true };
  });

  app.get("/api/runs/:id", async (request) => {
    const user = requireUser(request);
    const run = await getAgentRun(ctx, user.id, (request.params as { id: string }).id);
    if (!run) throw new AppError(404, "not_found");
    const pending = [...(jobApprovals(run.id)?.entries() ?? [])].map(([callId, p]) => ({ callId, title: p.title, description: p.description }));
    const questions = [...(jobQuestions(run.id)?.entries() ?? [])].map(([callId, q]) => ({ callId, question: q.question }));
    return { ...run, active: isActive(run.id), pendingApprovals: pending, pendingQuestions: questions };
  });

  /** Answers a question a run asked in the middle of its work. */
  app.post("/api/runs/:id/answer", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const { callId, answer } = z.object({ callId: z.string().max(100), answer: z.string().max(4_000) }).parse(request.body);
    const run = await getAgentRun(ctx, user.id, id);
    if (!run) throw notFound();
    if (!answerAgentRun(id, callId, answer)) throw notFound();
    return { ok: true };
  });

  /** Sends new instructions to a run that is already working. */
  app.post("/api/runs/:id/steer", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const { text } = z.object({ text: z.string().min(1).max(4_000) }).parse(request.body);
    const run = await getAgentRun(ctx, user.id, id);
    if (!run) throw notFound();
    if (!steerAgentRun(id, text)) throw new AppError(409, "run_not_active");
    return { ok: true };
  });

  /** An agent's own memory file, as the user sees it. */
  app.get("/api/agents/:id/memory", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    if (!/^[a-z0-9-]{1,40}$/.test(id)) throw new AppError(400, "invalid_input");
    const root = await ensureWorkspace(ctx, user.id);
    return { memory: await readAgentMemory(root, id) };
  });

  app.delete("/api/agents/:id/memory", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    if (!/^[a-z0-9-]{1,40}$/.test(id)) throw new AppError(400, "invalid_input");
    const root = await ensureWorkspace(ctx, user.id);
    await clearAgentMemory(root, id);
    return { ok: true };
  });

  /** Stored events from `after` on, then the live ones. */
  app.get("/api/runs/:id/events", async (request, reply) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const run = await getAgentRun(ctx, user.id, id);
    if (!run) throw new AppError(404, "not_found");
    const after = Math.max(0, Math.trunc(Number((request.query as { after?: string } | undefined)?.after) || 0));

    const stream = openStream(reply, () => stop());
    let last = after;
    let live = false;
    let closed = false;
    const queued: StoredEvent[] = [];
    let off = () => {};
    const stop = () => {
      if (closed) return;
      closed = true;
      off();
      queued.length = 0;
      stream.end();
    };
    const send = (event: StoredEvent) => {
      if (closed || event.seq <= last) return;
      last = event.seq;
      stream.send(event);
      if (event.type === "done") stop();
    };
    off = subscribe(id, (event) => (live ? send(event) : queued.push(event)));
    try {
      for (const event of await listRunEvents(ctx, { id, userId: user.id }, after)) send(event);
      live = true;
      for (const event of queued.splice(0)) send(event);
      if (!closed && !isActive(id)) stop();
    } catch {
      stop();
    }
  });

  app.post("/api/runs/:id/cancel", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const run = await getAgentRun(ctx, user.id, id);
    if (!run) throw new AppError(404, "not_found");
    if (!(await cancelAgentRun(id))) {
      // This process has no job for the run (the server restarted): it cannot be running.
      if (run.status === "running") {
        await ctx.db.query("UPDATE agent_runs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND user_id = $2", [id, user.id]);
      }
    }
    return { ok: true };
  });

  app.delete("/api/runs/:id", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const run = await getAgentRun(ctx, user.id, id);
    if (!run) throw new AppError(404, "not_found");
    await stopForDelete(id);
    await deleteRunCheckpoints(ctx, user.id, id);
    await audit(ctx, user.id, "run.delete", run.agentName || "run", id);
    await deleteAgentRun(ctx, user.id, id);
    return { ok: true };
  });
}
