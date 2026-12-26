/** The task board runner: picks the next ready task, starts it, and turns its result into the next move. */
import type { Context } from "../context.js";
import { startAgentRun, isActive } from "../runs/jobs.js";
import { createAgentRun } from "../runs/store.js";
import { describe } from "../errors-text.js";
import { listAllTasks, listQueuedTasks, taskForRun, updateTask, type AgentTask } from "./store.js";

let timer: ReturnType<typeof setInterval> | undefined;
let ticking = false;

/** A task can start when its dependencies passed and a branch condition, if any, is met. */
export function isReady(task: AgentTask, outcomeOf: (id: string) => "pass" | "fail" | null): boolean {
  if (task.status !== "queued") return false;
  for (const dep of task.dependsOn) {
    const outcome = outcomeOf(dep);
    if (outcome === null) return false; // still waiting for the dependency to finish
    if (task.whenStep === dep && task.whenOutcome) {
      if (outcome !== task.whenOutcome) return false;
    } else if (outcome !== "pass") return false;
  }
  if (task.whenStep && !task.dependsOn.includes(task.whenStep) && task.whenOutcome) {
    const outcome = outcomeOf(task.whenStep);
    if (outcome === null) return false;
    if (outcome !== task.whenOutcome) return false;
  }
  return true;
}

/** One pass over the board: skip branches that cannot run, start what is ready. */
export async function runBoard(ctx: Context): Promise<string[]> {
  const started: string[] = [];
  const all = await listAllTasks(ctx);
  const byId = new Map(all.map((t) => [t.id, t]));
  const outcomeOf = (id: string): "pass" | "fail" | null => byId.get(id)?.outcome ?? null;
  const settled = (t: AgentTask) => t.outcome !== null || t.status === "failed" || t.status === "skipped";

  for (const task of await listQueuedTasks(ctx)) {
    if (isActive(task.runId ?? "")) continue;
    const deps = task.dependsOn.map((d) => byId.get(d)).filter((d): d is AgentTask => !!d);
    if (!deps.every(settled)) continue;
    // A branch runs only when its condition matches the step it watches.
    const condition = task.whenStep ? { id: task.whenStep, want: task.whenOutcome ?? "pass" } : null;
    const watches = condition ? byId.get(condition.id) : undefined;
    if (condition && watches && settled(watches) && watches.outcome !== condition.want) {
      await updateTask(ctx, task.userId, task.id, { status: "skipped" });
      continue;
    }
    // Any dependency that failed (and was not a branch that asked for "fail") blocks the task.
    const blocked = deps.some((d) => d.outcome === "fail" && !(condition?.id === d.id && condition.want === "fail"));
    if (blocked) {
      await updateTask(ctx, task.userId, task.id, { status: "skipped" });
      continue;
    }
    if (!isReady(task, outcomeOf)) continue;
    if (await startTask(ctx, task)) started.push(task.id);
  }
  return started;
}

/** Starts the run for one task; the run id goes on the task. */
export async function startTask(ctx: Context, task: AgentTask): Promise<boolean> {
  const input = await (await import("./store.js")).getTaskRequest(ctx, task.userId, task.id);
  if (!input) return false;
  const run = await createAgentRun(ctx, task.userId, input, { seen: false });
  await updateTask(ctx, task.userId, task.id, { status: "running", runId: run.id });
  startAgentRun(ctx, run, input, { denyApprovals: true });
  return true;
}

/** Called when a task's run ends: pass or fail, then the reviewer if the task has one. */
export async function settleTaskRun(ctx: Context, runId: string, status: "done" | "failed" | "cancelled" | "interrupted", text: string): Promise<void> {
  const found = await taskForRun(ctx, runId);
  if (!found) return;
  const { task, review } = found;
  if (review) {
    await settleReview(ctx, task, text);
    return;
  }
  if (status !== "done") {
    await updateTask(ctx, task.userId, task.id, { status: "failed", outcome: "fail", result: text || describe(status, "agent") });
    return;
  }
  if (!task.reviewAgentId) {
    await updateTask(ctx, task.userId, task.id, { status: "done", outcome: "pass", result: text });
    return;
  }
  // Review gate: the reviewer checks the result before the task counts as done.
  await startReview(ctx, task, text);
}

async function startReview(ctx: Context, task: AgentTask, result: string): Promise<void> {
  const input = await (await import("./store.js")).getTaskRequest(ctx, task.userId, task.id);
  if (!input) return;
  const reviewer = input.team.find((m) => m.id === task.reviewAgentId);
  if (!reviewer) {
    await updateTask(ctx, task.userId, task.id, { status: "done", outcome: "pass", result });
    return;
  }
  const request = {
    ...input,
    agentId: reviewer.id,
    messages: [{ role: "user" as const, content: `Review this result for the task "${task.title}".\n\nOriginal task:\n${task.task}\n\nResult to review:\n${result.slice(0, 20_000)}\n\nEnd your reply with a line "VERDICT: PASS" when the result is good enough, or "VERDICT: FAIL" followed by what must change.` }],
  };
  const run = await createAgentRun(ctx, task.userId, request as typeof input, { seen: false });
  await updateTask(ctx, task.userId, task.id, { status: "running", reviewRunId: run.id });
  startAgentRun(ctx, run, request as typeof input, { denyApprovals: true });
}

async function settleReview(ctx: Context, task: AgentTask, text: string): Promise<void> {
  const verdict = /\bVERDICT:\s*(PASS|FAIL)\b/i.exec(text)?.[1]?.toUpperCase() ?? (/\bpass\b/i.test(text.slice(-400)) ? "PASS" : "FAIL");
  const rounds = task.reviewRounds + 1;
  const input = await (await import("./store.js")).getTaskRequest(ctx, task.userId, task.id);
  if (verdict === "PASS") {
    await updateTask(ctx, task.userId, task.id, { status: "done", outcome: "pass", reviewRounds: rounds, reviewNotes: text.slice(0, 4_000) });
    return;
  }
  if (rounds >= task.maxRounds) {
    // Out of rounds: the task needs the user's decision instead of looping forever.
    await updateTask(ctx, task.userId, task.id, { status: "needs_you", outcome: null, reviewRounds: rounds, reviewNotes: text.slice(0, 4_000) });
    return;
  }
  if (!input) return;
  // Another round: the agent gets the review notes and tries again.
  const request = { ...input, messages: [...input.messages, { role: "user" as const, content: `The reviewer asked for changes:\n\n${text.slice(0, 8_000)}\n\nFix these and reply with the updated result.` }] };
  const run = await createAgentRun(ctx, task.userId, request, { seen: false });
  await updateTask(ctx, task.userId, task.id, { status: "running", runId: run.id, reviewRounds: rounds, reviewNotes: text.slice(0, 4_000) });
  startAgentRun(ctx, run, request, { denyApprovals: true });
}

export function startBoard(ctx: Context): void {
  if (timer) return;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await runBoard(ctx);
    } catch (error) {
      console.error("tasks: board tick failed:", (error as Error).message);
    } finally {
      ticking = false;
    }
  };
  timer = setInterval(() => void tick(), 3_000);
  timer.unref?.();
}

export function stopBoard(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
