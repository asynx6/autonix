/** File-change triggers: a workspace file that changed since the last look starts its agent. */
import { createHash } from "node:crypto";
import type { Context } from "../context.js";
import { ensureWorkspace } from "../context.js";
import { readWorkspaceFile } from "../workspace.js";
import { createAgentRun } from "../runs/store.js";
import { startAgentRun } from "../runs/jobs.js";
import { markTriggered, triggerFiles, getTrigger } from "./store.js";
import { permissionsOf } from "../routes/integrations.js";

const TICK_MS = 30_000;
let timer: ReturnType<typeof setInterval> | undefined;
let ticking = false;

/** Hash of the file, or null when it is missing. */
async function hashOf(root: string, path: string): Promise<string | null> {
  const data = await readWorkspaceFile(root, path).catch(() => null);
  return data ? createHash("sha256").update(data).digest("hex") : null;
}

/** One pass: compare each watched file with the hash at its last look and fire when it changed. */
export async function checkFileTriggers(ctx: Context): Promise<string[]> {
  const started: string[] = [];
  for (const trigger of await triggerFiles(ctx)) {
    let root: string;
    try { root = await ensureWorkspace(ctx, trigger.userId); } catch { continue; }
    const hash = await hashOf(root, trigger.path);
    if (hash === null || hash === trigger.lastHash) continue;
    const full = await getTrigger(ctx, trigger.userId, trigger.id);
    if (!full) continue;
    // First look only records the hash: it fires on changes after the trigger was added.
    if (!trigger.lastHash) { await markTriggered(ctx, trigger.userId, trigger.id, hash); continue; }
    const input = { ...full.request, messages: [{ role: "user" as const, content: `${full.task}\n\nTriggered by a change to ${trigger.path}. Read that file if you need its content.` }], permissions: permissionsOf(full.allow) };
    const run = await createAgentRun(ctx, trigger.userId, input, { seen: false });
    startAgentRun(ctx, run, input, { denyApprovals: true });
    await markTriggered(ctx, trigger.userId, trigger.id, hash);
    started.push(run.id);
  }
  return started;
}

export function startIssueWatcher(ctx: Context): void {
  if (timer) return;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try { await checkFileTriggers(ctx); }
    catch (error) { console.error("triggers: tick failed:", (error as Error).message); }
    finally { ticking = false; }
  };
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
}

export function stopIssueWatcher(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
