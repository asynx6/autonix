/** The clock that fires schedules: one timer, no overlap, missed firings run once. */
import type { Context } from "../context.js";
import { startAgentRun, isActive } from "../runs/jobs.js";
import { createAgentRun, listAgentRuns } from "../runs/store.js";
import { nextRun } from "./cron.js";
import { dueSchedules, getSchedule, listAllSchedules, updateSchedule } from "./store.js";

const TICK_MS = 20_000;
let timer: ReturnType<typeof setInterval> | undefined;
let ticking = false;

/** Runs the schedules that are due, then moves each one to its next time. */
export async function runDueSchedules(ctx: Context, now = Date.now()): Promise<string[]> {
  const started: string[] = [];
  for (const id of await dueSchedules(ctx, new Date(now))) {
    const s = await getScheduleById(ctx, id);
    if (!s) continue;
    const request = s.request;
    // A firing missed while the server was down still runs, but only once: the next time is
    // computed from now, so a daily schedule that missed three days fires a single time.
    const next = nextRun(s.timing, now);
    const overlaps = (await listAgentRuns(ctx, s.userId, s.agentId)).some((r) => r.scheduleId === s.id && (r.status === "running" || isActive(r.id)));
    await updateSchedule(ctx, s.userId, s.id, { nextRunAt: next ? new Date(next).toISOString() : null, enabled: next !== null });
    if (overlaps) continue;

    // Scheduled runs get only what the schedule was explicitly allowed; everything else is denied.
    const permissions = {
      fileRead: s.allow.fileRead ? "allow" : "deny",
      fileWrite: s.allow.fileWrite ? "allow" : "deny",
      network: s.allow.network ? "allow" : "deny",
      terminal: s.allow.terminal ? "allow" : "deny",
    } as const;
    const input = { ...request, permissions };
    const run = await createAgentRun(ctx, s.userId, input, { scheduleId: s.id, seen: false });
    startAgentRun(ctx, run, input, { denyApprovals: true });
    await updateSchedule(ctx, s.userId, s.id, { lastRunAt: new Date(now), lastRunId: run.id });
    started.push(run.id);
  }
  return started;
}

async function getScheduleById(ctx: Context, id: string) {
  const [row] = await ctx.db.query<{ user_id: string }>("SELECT user_id FROM agent_schedules WHERE id = $1", [id]);
  if (!row) return null;
  return getSchedule(ctx, row.user_id, id);
}

export function startScheduler(ctx: Context): void {
  if (timer) return;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await runDueSchedules(ctx);
    } catch (error) {
      console.error("schedules: tick failed:", (error as Error).message);
    } finally {
      ticking = false;
    }
  };
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
  void tick();
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}

/** On start: schedules whose time passed while the server was down are due at once. */
export async function resumeSchedules(ctx: Context): Promise<void> {
  for (const id of await listAllSchedules(ctx)) {
    const s = await getScheduleById(ctx, id);
    if (!s || !s.enabled) continue;
    if (s.nextRunAt) continue;
    const next = nextRun(s.timing, Date.now());
    if (next) await updateSchedule(ctx, s.userId, id, { nextRunAt: new Date(next).toISOString() });
  }
}
