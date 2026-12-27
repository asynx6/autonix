/** Control: checkpoints and rollback, audit log, secret vault, usage, and stopping every run. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser, type Context } from "../context.js";
import { AppError } from "../errors.js";
import { tokensUsedToday } from "../limits.js";
import { activeCount, stopAllAgentRuns } from "../runs/jobs.js";
import { audit, deleteSecret, listAudit, listSecrets, setSecret } from "../control/audit.js";
import { createCheckpoint, deleteCheckpoint, finishCheckpoint, getCheckpoint, listCheckpoints, rollbackCheckpoint } from "../control/checkpoints.js";

export async function controlRoutes(app: FastifyInstance, ctx: Context) {
  /* ── checkpoints ── */

  app.get("/api/checkpoints", async (request) => {
    const user = requireUser(request);
    const runId = (request.query as { runId?: unknown } | undefined)?.runId;
    return { checkpoints: await listCheckpoints(ctx, user.id, typeof runId === "string" ? runId : undefined) };
  });

  app.get("/api/checkpoints/:id", async (request) => {
    const user = requireUser(request);
    const checkpoint = await getCheckpoint(ctx, user.id, (request.params as { id: string }).id);
    if (!checkpoint) throw new AppError(404, "not_found");
    return checkpoint;
  });

  /** A manual checkpoint: the copy is made now; runId links it to a run when one is given. */
  app.post("/api/checkpoints", async (request) => {
    const user = requireUser(request);
    const { label, runId } = z.object({ label: z.string().max(200).optional(), runId: z.string().max(60).optional() }).parse(request.body ?? {});
    const checkpoint = await createCheckpoint(ctx, user.id, runId ?? null, label ?? "");
    if (!checkpoint) throw new AppError(500, "internal_error");
    await audit(ctx, user.id, "checkpoint.create", `${checkpoint.files} files`);
    return checkpoint;
  });

  app.post("/api/checkpoints/:id/diff", async (request) => {
    const user = requireUser(request);
    const diff = await finishCheckpoint(ctx, user.id, (request.params as { id: string }).id);
    if (!diff) throw new AppError(404, "not_found");
    return { diff };
  });

  app.post("/api/checkpoints/:id/rollback", async (request) => {
    const user = requireUser(request);
    const result = await rollbackCheckpoint(ctx, user.id, (request.params as { id: string }).id);
    if (!result) throw new AppError(404, "not_found");
    await audit(ctx, user.id, "checkpoint.rollback", `restored ${result.restored.length}, removed ${result.removed.length}`);
    return { ok: true, ...result };
  });

  app.delete("/api/checkpoints/:id", async (request) => {
    const user = requireUser(request);
    if (!(await deleteCheckpoint(ctx, user.id, (request.params as { id: string }).id))) throw new AppError(404, "not_found");
    return { ok: true };
  });

  /* ── audit log ── */

  app.get("/api/audit", async (request) => {
    const user = requireUser(request);
    const limit = Number((request.query as { limit?: unknown } | undefined)?.limit);
    return { entries: await listAudit(ctx, user.id, Number.isFinite(limit) && limit > 0 ? limit : 200) };
  });

  /* ── secret vault ── */

  app.get("/api/vault", async (request) => {
    const user = requireUser(request);
    return { secrets: await listSecrets(ctx, user.id) };
  });

  app.put("/api/vault/:name", async (request) => {
    const user = requireUser(request);
    const name = z.string().min(1).max(80).parse((request.params as { name: string }).name);
    const { value } = z.object({ value: z.string().min(1).max(20_000) }).parse(request.body);
    const secret = await setSecret(ctx, user.id, name, value);
    await audit(ctx, user.id, "vault.set", secret.name);
    return secret;
  });

  app.delete("/api/vault/:name", async (request) => {
    const user = requireUser(request);
    const name = z.string().min(1).max(80).parse((request.params as { name: string }).name);
    if (!(await deleteSecret(ctx, user.id, name))) throw new AppError(404, "not_found");
    await audit(ctx, user.id, "vault.delete", name);
    return { ok: true };
  });

  /* ── everything at once ── */

  /** Stops every run of this account that is going right now. */
  app.post("/api/runs/stop-all", async (request) => {
    const user = requireUser(request);
    const before = activeCount(user.id);
    await stopAllAgentRuns();
    await audit(ctx, user.id, "runs.stop_all", `${before} runs`);
    return { ok: true, stopped: before };
  });

  /** Usage for the dashboard: tokens and duration per agent, today and over the last 30 days. */
  app.get("/api/usage", async (request) => {
    const user = requireUser(request);
    const days = Math.min(90, Math.max(1, Number((request.query as { days?: unknown } | undefined)?.days) || 30));
    const rows = await ctx.db.query<{ agent_id: string | null; agent_name: string; runs: number; input_tokens: number; output_tokens: number; ms: number }>(
      `SELECT agent_id, max(agent_name) AS agent_name, count(*)::int AS runs,
              COALESCE(sum(input_tokens), 0)::int AS input_tokens, COALESCE(sum(output_tokens), 0)::int AS output_tokens,
              COALESCE(sum(extract(epoch FROM (COALESCE(finished_at, now()) - created_at)) * 1000), 0)::int AS ms
       FROM agent_runs
       WHERE user_id = $1 AND agent_id IS NOT NULL AND created_at >= now() - ($2 || ' days')::interval
       GROUP BY agent_id ORDER BY (COALESCE(sum(input_tokens), 0) + COALESCE(sum(output_tokens), 0)) DESC`,
      [user.id, String(days)]);
    const [totals] = await ctx.db.query<{ runs: number; input_tokens: number; output_tokens: number; ms: number; done: number }>(
      `SELECT count(*)::int AS runs, COALESCE(sum(input_tokens), 0)::int AS input_tokens, COALESCE(sum(output_tokens), 0)::int AS output_tokens,
              COALESCE(sum(extract(epoch FROM (COALESCE(finished_at, now()) - created_at)) * 1000), 0)::int AS ms,
              count(*) FILTER (WHERE status = 'done')::int AS done
       FROM agent_runs WHERE user_id = $1 AND agent_id IS NOT NULL AND created_at >= now() - ($2 || ' days')::interval`,
      [user.id, String(days)]);
    const limits = await import("../limits.js").then((m) => m.readUserLimits(ctx, user.id));
    return {
      days, totals: totals ?? { runs: 0, input_tokens: 0, output_tokens: 0, ms: 0, done: 0 },
      tokensUsedToday: await tokensUsedToday(ctx, user.id), maxDailyTokens: limits.maxDailyTokens,
      agents: rows.map((r) => ({ agentId: r.agent_id ?? "", name: r.agent_name, runs: r.runs, inputTokens: r.input_tokens, outputTokens: r.output_tokens, ms: r.ms })),
    };
  });
}
