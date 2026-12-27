/** Quality: instruction versions, scored test runs, and import/export of agents without secrets. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser, type Context } from "../context.js";
import { AppError } from "../errors.js";
import { audit } from "../control/audit.js";
import { deleteEval, listEvals, runEval } from "../quality/evals.js";
import { diffTexts, getVersion, listVersions, saveVersion, type AgentSnapshot } from "../quality/versions.js";

const snapshotSchema = z.object({
  name: z.string().max(200).default(""),
  description: z.string().max(1_000).default(""),
  instructions: z.string().max(100_000).default(""),
  tools: z.array(z.string().max(40)).max(20).default([]),
  model: z.string().max(200).default(""),
  fallbackModel: z.string().max(200).default(""),
});

const agentIdSchema = z.string().regex(/^[\w-]{1,60}$/);

/** The exported agents: only what makes the agent an agent — no keys, no ids, no provider data. */
const exportedSchema = z.object({
  format: z.literal("autonix-agent").default("autonix-agent"),
  version: z.literal(1).default(1),
  agents: z.array(snapshotSchema.extend({ id: z.string().max(60).optional() })).min(1).max(100),
});

export async function qualityRoutes(app: FastifyInstance, ctx: Context) {
  /* ── versions ── */

  app.get("/api/agents/:id/versions", async (request) => {
    const user = requireUser(request);
    const agentId = agentIdSchema.parse((request.params as { id: string }).id);
    return { versions: await listVersions(ctx, user.id, agentId) };
  });

  /** Every save of an agent stores a version; the newest is what runs today. */
  app.post("/api/agents/:id/versions", async (request) => {
    const user = requireUser(request);
    const agentId = agentIdSchema.parse((request.params as { id: string }).id);
    const snapshot = snapshotSchema.parse(request.body ?? {}) as AgentSnapshot;
    return await saveVersion(ctx, user.id, agentId, snapshot);
  });

  app.get("/api/agents/:id/versions/:version", async (request) => {
    const user = requireUser(request);
    const agentId = agentIdSchema.parse((request.params as { id: string }).id);
    const version = z.coerce.number().int().min(1).max(10_000).parse((request.params as { version: string }).version);
    const found = await getVersion(ctx, user.id, agentId, version);
    if (!found) throw new AppError(404, "not_found");
    return found;
  });

  /** Line-by-line difference between two versions (defaults: the one before the newest, and the newest). */
  app.get("/api/agents/:id/versions/diff", async (request) => {
    const user = requireUser(request);
    const agentId = agentIdSchema.parse((request.params as { id: string }).id);
    const query = request.query as { from?: string; to?: string };
    const versions = await listVersions(ctx, user.id, agentId);
    if (versions.length < 2) throw new AppError(400, "invalid_input");
    const to = query.to ? Number(query.to) : versions[0]!.version;
    const from = query.from ? Number(query.from) : versions.find((v) => v.version < to)?.version ?? versions[1]!.version;
    const a = await getVersion(ctx, user.id, agentId, from);
    const b = await getVersion(ctx, user.id, agentId, to);
    if (!a || !b) throw new AppError(404, "not_found");
    return { from: a.version, to: b.version, lines: diffTexts(a.instructions, b.instructions) };
  });

  /** Sends a version back to the browser; the dialog saves it as a new version when the user clicks Save. */
  app.post("/api/agents/:id/versions/:version/restore", async (request) => {
    const user = requireUser(request);
    const agentId = agentIdSchema.parse((request.params as { id: string }).id);
    const version = z.coerce.number().int().min(1).max(10_000).parse((request.params as { version: string }).version);
    const found = await getVersion(ctx, user.id, agentId, version);
    if (!found) throw new AppError(404, "not_found");
    await audit(ctx, user.id, "agent.restore_version", `${agentId} v${version}`);
    const { id: _id, agentId: _a, version: _v, createdAt: _c, ...snapshot } = found;
    void _id; void _a; void _v; void _c;
    return { restore: snapshot };
  });

  /* ── scored test runs ── */

  app.get("/api/agents/:id/evals", async (request) => {
    const user = requireUser(request);
    const agentId = agentIdSchema.parse((request.params as { id: string }).id);
    return { evals: await listEvals(ctx, user.id, agentId) };
  });

  /** Runs the agent's current (or a chosen) version once and scores the answer. */
  app.post("/api/agents/:id/evals", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
    const user = requireUser(request);
    const agentId = agentIdSchema.parse((request.params as { id: string }).id);
    const body = z.object({
      provider: z.object({ name: z.string().max(100), baseUrl: z.url().max(500), apiKey: z.string().max(500) }),
      model: z.string().min(1).max(200),
      task: z.string().min(1).max(4_000),
      rubric: z.string().max(4_000).optional(),
      version: z.number().int().min(1).max(10_000).optional(),
    }).parse(request.body);
    const versions = await listVersions(ctx, user.id, agentId);
    const version = body.version ? versions.find((v) => v.version === body.version) : versions[0];
    if (!version) throw new AppError(400, "invalid_input");
    const abort = new AbortController();
    try {
      return await runEval(ctx, user.id, agentId, version, body.provider, body.model, body.task, body.rubric ?? "", abort.signal);
    } catch (error) {
      // A model error is reported with its code so the UI can explain it; the eval is not stored.
      if (error && typeof error === "object" && "code" in error) throw error;
      throw new AppError(502, "eval_failed");
    }
  });

  app.delete("/api/agents/:id/evals/:evalId", async (request) => {
    const user = requireUser(request);
    const evalId = z.string().uuid().parse((request.params as { evalId: string }).evalId);
    if (!(await deleteEval(ctx, user.id, evalId))) throw new AppError(404, "not_found");
    return { ok: true };
  });

  /* ── import and export ── */

  /** Exports one or more agents as plain JSON: no API keys, no provider URLs, no run history. */
  app.get("/api/agents/export", async (request) => {
    const user = requireUser(request);
    const ids = (request.query as { ids?: string } | undefined)?.ids?.split(",").map((s) => s.trim()).filter(Boolean);
    if (!ids?.length) throw new AppError(400, "invalid_input");
    const agents = [];
    for (const id of ids.slice(0, 100)) {
      const versions = await listVersions(ctx, user.id, agentIdSchema.parse(id));
      if (!versions[0]) continue;
      const { name, description, instructions, tools, model, fallbackModel } = versions[0];
      agents.push({ id, name, description, instructions, tools, model, fallbackModel });
    }
    if (!agents.length) throw new AppError(404, "not_found");
    return { format: "autonix-agent", version: 1, exportedAt: new Date().toISOString(), agents };
  });

  /** Imports agents from an export: new ids, no secrets, saved as version 1. */
  app.post("/api/agents/import", async (request) => {
    const user = requireUser(request);
    const input = exportedSchema.parse(request.body);
    const saved = [];
    for (const agent of input.agents) {
      const id = `imp-${Math.random().toString(36).slice(2, 10)}`;
      const snapshot: AgentSnapshot = { name: agent.name, description: agent.description, instructions: agent.instructions, tools: agent.tools, model: agent.model, fallbackModel: agent.fallbackModel };
      saved.push(await saveVersion(ctx, user.id, id, snapshot));
    }
    await audit(ctx, user.id, "agent.import", `${saved.length} agents`);
    return { imported: saved.map((v) => ({ id: v.agentId, name: v.name, description: v.description, instructions: v.instructions, tools: v.tools, model: v.model, fallbackModel: v.fallbackModel })), count: saved.length };
  });
}
