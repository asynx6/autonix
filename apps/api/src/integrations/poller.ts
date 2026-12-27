/** Polls linked Discord/Telegram chats so approvals can be answered from there. */
import type { Context } from "../context.js";
import { getAgentRun } from "../runs/store.js";
import { jobApprovals } from "../runs/jobs.js";
import { pollAllApprovalBots } from "./notify.js";

const TICK_MS = 15_000;
let timer: ReturnType<typeof setInterval> | undefined;
let ticking = false;

/**
 * Answers an approval from chat: only a pending approval of a run that belongs to the user
 * whose linked chat the message came from. A chat cannot reach another user's run.
 */
export async function answerFromChat(ctx: Context, runId: string, userId: string, callId: string, approved: boolean): Promise<boolean> {
  const run = await getAgentRun(ctx, userId, runId);
  if (!run) return false;
  const pending = jobApprovals(runId)?.get(callId);
  if (!pending) return false;
  pending.resolve(approved);
  return true;
}

async function tick(ctx: Context): Promise<void> {
  await pollAllApprovalBots(ctx, (runId, userId, callId, approved) => answerFromChat(ctx, runId, userId, callId, approved));
}

export function startBotPoller(ctx: Context): void {
  if (timer) return;
  const run = async () => {
    if (ticking) return;
    ticking = true;
    try { await tick(ctx); }
    catch (error) { console.error("integrations: poll failed:", (error as Error).message); }
    finally { ticking = false; }
  };
  timer = setInterval(() => void run(), TICK_MS);
  timer.unref?.();
}

export function stopBotPoller(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
