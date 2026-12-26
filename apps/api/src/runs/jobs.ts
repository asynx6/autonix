/** Agent jobs: run in the background, store every event, and fan it out to live listeners. */
import type { Context } from "../context.js";
import { describe } from "../errors-text.js";
import { AppError } from "../errors.js";
import { executeRun, type PendingApproval } from "./executor.js";
import type { RunInput } from "./schema.js";
import { addRunFile, appendRunEvent, finishAgentRun, type AgentRun, type RunEvent, type StoredEvent } from "./store.js";

export const APPROVAL_TIMEOUT_MS = 10 * 60_000;

interface Job {
  userId: string;
  abort: AbortController;
  approvals: Map<string, PendingApproval>;
  listeners: Set<(event: StoredEvent) => void>;
  /** Set when the run is deleted: the job must not write anything more. */
  closed: boolean;
  done: Promise<void>;
}

const jobs = new Map<string, Job>();
export const isActive = (runId: string) => jobs.has(runId);
export const activeCount = (userId: string) => [...jobs.values()].filter((j) => j.userId === userId).length;
export const jobApprovals = (runId: string) => jobs.get(runId)?.approvals;

export function subscribe(runId: string, listener: (event: StoredEvent) => void): () => void {
  const job = jobs.get(runId);
  if (!job) return () => {};
  job.listeners.add(listener);
  return () => void job.listeners.delete(listener);
}

export function startAgentRun(ctx: Context, run: AgentRun, input: RunInput, options: { denyApprovals?: boolean } = {}): void {
  const abort = new AbortController();
  const job: Job = { userId: run.userId, abort, approvals: new Map(), listeners: new Set(), closed: false, done: Promise.resolve() };
  jobs.set(run.id, job);
  const ref = { id: run.id, userId: run.userId };

  const emit = async (event: RunEvent) => {
    if (job.closed) return;
    try {
      const seq = await appendRunEvent(ctx, ref, event);
      if (event.type === "attachment") await addRunFile(ctx, ref, event.file).catch(() => {});
      const stored = { ...event, seq } as StoredEvent;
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
      const { inputTokens, outputTokens, reportFile } = await executeRun(ctx, ref, input, {
        send,
        signal: abort.signal,
        approvals: job.approvals,
        approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
        denyApprovals: options.denyApprovals,
      });
      await chain;
      await finishAgentRun(ctx, ref, "done", { inputTokens, outputTokens });
      await send({ type: "done", status: "done", ...(reportFile ? { reportFile } : {}) });
      if (reportFile) await send({ type: "files" });
      await chain;
    } catch (error) {
      await chain;
      if (abort.signal.aborted) {
        await finishAgentRun(ctx, ref, "cancelled").catch(() => {});
        await send({ type: "done", status: "cancelled" });
        await chain;
      } else {
        const code = error instanceof AppError ? error.code : "internal_error";
        if (!(error instanceof AppError)) console.error("agent run failed:", error);
        const message = code === "step_limit" ? "The task needed too many steps and was stopped." : describe(code, input.provider.name);
        await send({ type: "error", message });
        await finishAgentRun(ctx, ref, "failed", { error: message }).catch(() => {});
        await send({ type: "done", status: "failed" });
        await chain;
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
  await Promise.race([job.done, wait(3_000)]);
  jobs.delete(runId);
}

/** Server shutdown: running jobs stop and are marked interrupted on the next start. */
export async function stopAllAgentRuns(): Promise<void> {
  for (const id of [...jobs.keys()]) await cancelAgentRun(id);
}
