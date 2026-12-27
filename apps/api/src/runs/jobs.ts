/** Agent jobs: run in the background, store every event, and fan it out to live listeners. */
import type { Context } from "../context.js";
import { describe } from "../errors-text.js";
import { AppError } from "../errors.js";
import { executeRun, type PendingApproval, type PendingQuestion } from "./executor.js";
import type { RunInput } from "./schema.js";
import { addRunFile, appendRunEvent, finishAgentRun, type AgentRun, type RunEvent, type StoredEvent } from "./store.js";
import { settleTaskRun } from "../tasks/board.js";
import { notifyApproval, notifyFinished } from "../integrations/notify.js";
import { audit } from "../control/audit.js";
import { createCheckpoint, finishCheckpoint } from "../control/checkpoints.js";

export const APPROVAL_TIMEOUT_MS = 10 * 60_000;

interface Job {
  userId: string;
  abort: AbortController;
  approvals: Map<string, PendingApproval>;
  questions: Map<string, PendingQuestion>;
  /** Instructions the user sent while the run was working. */
  steer: string[];
  listeners: Set<(event: StoredEvent) => void>;
  /** Set when the run is deleted: the job must not write anything more. */
  closed: boolean;
  done: Promise<void>;
}

const jobs = new Map<string, Job>();
export const isActive = (runId: string) => jobs.has(runId);
export const activeCount = (userId: string) => [...jobs.values()].filter((j) => j.userId === userId).length;
export const jobApprovals = (runId: string) => jobs.get(runId)?.approvals;
export const jobQuestions = (runId: string) => jobs.get(runId)?.questions;

/** New instructions for a run that is already working. */
export function steerAgentRun(runId: string, text: string): boolean {
  const job = jobs.get(runId);
  if (!job) return false;
  job.steer.push(text);
  return true;
}

/** Answers a question a run asked; false when no such question is waiting. */
export function answerAgentRun(runId: string, callId: string, answer: string): boolean {
  const pending = jobs.get(runId)?.questions.get(callId);
  if (!pending) return false;
  pending.resolve(answer);
  return true;
}

export function subscribe(runId: string, listener: (event: StoredEvent) => void): () => void {
  const job = jobs.get(runId);
  if (!job) return () => {};
  job.listeners.add(listener);
  return () => void job.listeners.delete(listener);
}

export function startAgentRun(ctx: Context, run: AgentRun, input: RunInput, options: { denyApprovals?: boolean } = {}): void {
  const abort = new AbortController();
  /** Set once the copy of the workspace is made (before the first model call); diff fills in at the end. */
  let checkpointId: string | null = null;
  const openCheckpoint = async () => {
    if (!run.agentId || input.planOnly) return;
    checkpointId = (await createCheckpoint(ctx, run.userId, run.id, run.agentName || "run").catch((error) => {
      console.error("checkpoint:", (error as Error).message);
      return null;
    }))?.id ?? null;
  };
  const closeCheckpoint = async () => {
    if (!checkpointId) return;
    await finishCheckpoint(ctx, run.userId, checkpointId).catch(() => {});
    checkpointId = null;
  };
  const job: Job = { userId: run.userId, abort, approvals: new Map(), questions: new Map(), steer: [], listeners: new Set(), closed: false, done: Promise.resolve() };
  jobs.set(run.id, job);
  const ref = { id: run.id, userId: run.userId };

  // The answer text, so a task's result can be stored and reviewed.
  let answer = "";
  const emit = async (event: RunEvent) => {
    if (job.closed) return;
    if (event.type === "text") answer += event.delta;
    // Tell the linked chat (if any) that an approval is waiting or the run ended.
    if (event.type === "approve") {
      void notifyApproval(ctx, run.userId, run.id, event.callId, event.description).catch(() => {});
      void audit(ctx, run.userId, "approval.asked", event.description, run.id);
    }
    try {
      const seq = await appendRunEvent(ctx, ref, event);
      if (event.type === "attachment") await addRunFile(ctx, ref, event.file).catch(() => {});
      const stored = { ...event, seq } as StoredEvent;
      if (event.type === "done") void notifyFinished(ctx, run.userId, run.agentName || "Agent run", event.status ?? "done", answer).catch(() => {});
      for (const listener of job.listeners) listener(stored);
    } catch (error) {
      console.error("agent run: could not store event:", (error as Error).message);
    }
  };
  // Events are stored one at a time, in the order the run sent them.
  let chain = Promise.resolve();
  const send = (event: RunEvent) => { chain = chain.then(() => emit(event)); };

  job.done = (async () => {
    try {
      await openCheckpoint();
      const { inputTokens, outputTokens, reportFile } = await executeRun(ctx, ref, input, {
        send,
        signal: abort.signal,
        approvals: job.approvals,
        questions: job.questions,
        steer: job.steer,
        approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
        denyApprovals: options.denyApprovals,
      });
      await chain;
      await finishAgentRun(ctx, ref, "done", { inputTokens, outputTokens });
      await closeCheckpoint();
      void audit(ctx, run.userId, "run.done", `${run.agentName || "agent"} · ${inputTokens + outputTokens} tokens`, run.id);
      await send({ type: "done", status: "done", ...(reportFile ? { reportFile } : {}) });
      if (reportFile) await send({ type: "files" });
      await chain;
      await settleTaskRun(ctx, run.id, "done", answer).catch((error) => console.error("task settle:", (error as Error).message));
    } catch (error) {
      await chain;
      if (abort.signal.aborted) {
        await finishAgentRun(ctx, ref, "cancelled").catch(() => {});
        await closeCheckpoint();
        await send({ type: "done", status: "cancelled" });
        await chain;
        await settleTaskRun(ctx, run.id, "cancelled", answer).catch(() => {});
      } else {
        const code = error instanceof AppError ? error.code : "internal_error";
        if (!(error instanceof AppError)) console.error("agent run failed:", error);
        const message = code === "step_limit" ? "The task needed too many steps and was stopped." : describe(code, input.provider.name);
        await send({ type: "error", message });
        await finishAgentRun(ctx, ref, "failed", { error: message }).catch(() => {});
        await closeCheckpoint();
        void audit(ctx, run.userId, "run.failed", message, run.id);
        await send({ type: "done", status: "failed" });
        await chain;
        await settleTaskRun(ctx, run.id, "failed", error instanceof Error ? error.message : message).catch(() => {});
      }
    } finally {
      jobs.delete(run.id);
      job.listeners.clear();
    }
  })();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stops a job and waits a moment for it to settle. */
export async function cancelAgentRun(runId: string): Promise<boolean> {
  const job = jobs.get(runId);
  if (!job) return false;
  job.abort.abort();
  for (const approval of [...job.approvals.values()]) approval.resolve(false);
  job.approvals.clear();
  for (const q of [...job.questions.values()]) q.resolve("The run was stopped.");
  job.questions.clear();
  await Promise.race([job.done, wait(3_000)]);
  return true;
}

/** Called before a run is deleted: the job stops and stops writing at once. */
export async function stopForDelete(runId: string): Promise<void> {
  const job = jobs.get(runId);
  if (!job) return;
  job.closed = true;
  job.abort.abort();
  for (const approval of [...job.approvals.values()]) approval.resolve(false);
  job.approvals.clear();
  for (const q of [...job.questions.values()]) q.resolve("The run was deleted.");
  job.questions.clear();
  await Promise.race([job.done, wait(3_000)]);
  jobs.delete(runId);
}

/** Server shutdown: running jobs stop and are marked interrupted on the next start. */
export async function stopAllAgentRuns(): Promise<void> {
  for (const id of [...jobs.keys()]) await cancelAgentRun(id);
}
