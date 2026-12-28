/** Schedules: create, list, pause, edit, run now, delete. Every change is per user. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser, type Context } from "../context.js";
import { AppError } from "../errors.js";
import { runSchema, type RunInput } from "../runs/schema.js";
import { startAgentRun } from "../runs/jobs.js";
import { createAgentRun } from "../runs/store.js";
import { nextRun, validateTiming, type ScheduleTiming } from "../schedules/cron.js";
import { createSchedule, deleteSchedule, getSchedule, listSchedules, updateSchedule } from "../schedules/store.js";

const timingSchema = z.object({
  kind: z.enum(["once", "daily", "weekly", "cron"]),
  at: z.string().max(40).optional(),
  timeOfDay: z.string().max(5).optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  cron: z.string().max(100).optional(),
  timezone: z.string().max(60),
});
const allowSchema = z.object({ fileRead: z.boolean(), fileWrite: z.boolean(), network: z.boolean(), terminal: z.boolean() });
const createSchema = z.object({
  agentId: z.string().min(1).max(60),
  name: z.string().max(120).default(""),
  task: z.string().min(1).max(4_000),
  timing: timingSchema,
  allow: allowSchema,
  request: runSchema,
});
const patchSchema = z.object({
  name: z.string().max(120).optional(),
  task: z.string().min(1).max(4_000).optional(),
  timing: timingSchema.optional(),
  allow: allowSchema.optional(),
  enabled: z.boolean().optional(),
});

/** The timing checked against the clock; throws a 400 with a readable message. */
function checkedTiming(timing: ScheduleTiming, now = Date.now()): { timing: ScheduleTiming; next: number } {
  try {
    validateTiming(timing, now);
    const next = nextRun(timing, now);
    if (next === null) throw new Error("This schedule never runs");
    return { timing, next };
  } catch (error) {
    throw new AppError(400, "invalid_schedule", (error as Error).message);
  }
}

export async function scheduleRoutes(app: FastifyInstance, ctx: Context) {
  app.get("/api/schedules", async (request) => {
    const user = requireUser(request);
    const agentId = (request.query as { agentId?: unknown } | undefined)?.agentId;
    const schedules = await listSchedules(ctx, user.id, typeof agentId === "string" ? agentId : undefined);
    return { schedules: schedules.map((s) => { const { userId, ...rest } = s; void userId; return rest; }) };
  });

  app.post("/api/schedules", async (request) => {
    const user = requireUser(request);
    const body = createSchema.parse(request.body);
    const { timing, next } = checkedTiming(body.timing as ScheduleTiming);
    // The stored request is the schedule's own; its permissions come from `allow` alone.
    const input: RunInput = { ...body.request, agentId: body.agentId };
    const schedule = await createSchedule(ctx, user.id, {
      agentId: body.agentId,
      agentName: input.team.find((m) => m.id === body.agentId)?.name ?? "",
      name: body.name || body.task.slice(0, 60),
      timing,
      task: body.task,
      request: input,
      allow: body.allow,
      nextRunAt: new Date(next).toISOString(),
    });
    const { userId, ...rest } = schedule;
    void userId;
    return rest;
  });

  app.patch("/api/schedules/:id", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const existing = await getSchedule(ctx, user.id, id);
    if (!existing) throw new AppError(404, "not_found");
    const body = patchSchema.parse(request.body);
    let patch: Parameters<typeof updateSchedule>[3] = {};
    if (body.timing) {
      const { timing, next } = checkedTiming(body.timing as ScheduleTiming);
      patch = { timing, nextRunAt: new Date(next).toISOString(), ...(body.enabled === undefined ? { enabled: true } : {}) };
    } else if (body.enabled === true) {
      // Resuming recomputes the next time from now: a paused schedule does not fire for what it missed.
      const { timing, next } = checkedTiming(existing.timing);
      patch = { timing, nextRunAt: new Date(next).toISOString() };
    }
    if (body.name !== undefined) patch.name = body.name;
    if (body.task !== undefined) patch.task = body.task;
    if (body.allow !== undefined) patch.allow = body.allow;
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    const updated = await updateSchedule(ctx, user.id, id, patch);
    if (!updated) throw new AppError(404, "not_found");
    const { userId, ...rest } = updated;
    void userId;
    return rest;
  });

  app.delete("/api/schedules/:id", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    if (!(await deleteSchedule(ctx, user.id, id))) throw new AppError(404, "not_found");
    return { ok: true };
  });

  /** Runs the schedule now. It does not wait for its time and does not change the next one. */
  app.post("/api/schedules/:id/run", async (request) => {
    const user = requireUser(request);
    const id = (request.params as { id: string }).id;
    const schedule = await getSchedule(ctx, user.id, id);
    if (!schedule) throw new AppError(404, "not_found");
    const permissions = {
      fileRead: schedule.allow.fileRead ? "allow" : "deny",
      fileWrite: schedule.allow.fileWrite ? "allow" : "deny",
      network: schedule.allow.network ? "allow" : "deny",
      terminal: schedule.allow.terminal ? "allow" : "deny",
    } as const;
    const input: RunInput = { ...schedule.request, permissions };
    const run = await createAgentRun(ctx, user.id, input, { scheduleId: schedule.id, seen: false });
    startAgentRun(ctx, run, input, { denyApprovals: true });
    await updateSchedule(ctx, user.id, schedule.id, { lastRunAt: new Date(), lastRunId: run.id });
    return { id: run.id };
  });


}
