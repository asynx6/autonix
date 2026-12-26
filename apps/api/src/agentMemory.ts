/** An agent's own memory: agents/<id>/MEMORY.md, read at the start of a run, updated at the end. */
import { deleteWorkspaceFile, readWorkspaceFile, writeWorkspaceFile } from "./workspace.js";

export const MEMORY_CHARS = 20_000;

export const memoryPath = (agentId: string) => `agents/${agentId}/MEMORY.md`;

/** The memory as it is, or "" when the agent has none yet. */
export async function readAgentMemory(root: string, agentId: string): Promise<string> {
  const data = await readWorkspaceFile(root, memoryPath(agentId)).catch(() => null);
  if (!data || data.subarray(0, 8_000).includes(0)) return "";
  return data.toString("utf8").slice(0, MEMORY_CHARS);
}

/** One entry per run, newest last; the oldest entries go when the file is full. */
export function appendMemory(current: string, task: string, report: string, when = new Date()): string {
  const clean = (text: string) => text.replace(/<\/?agent_memory>/gi, "").trim();
  const entry = `## ${when.toISOString().slice(0, 16).replace("T", " ")}\nTask: ${clean(task).slice(0, 300)}\n${clean(report).slice(0, 1_500)}`;
  const header = "# Agent memory\n";
  const body = current.startsWith(header) ? current : `${header}${current ? `${current}\n\n` : ""}`;
  let next = `${body.trimEnd()}\n\n${entry}\n`;
  while (next.length > MEMORY_CHARS) {
    const afterHeader = next.indexOf("\n## ", header.length);
    if (afterHeader < 0) break;
    next = `${next.slice(0, header.length)}${next.slice(afterHeader + 1)}`;
  }
  return next.slice(0, MEMORY_CHARS);
}

export async function writeAgentMemory(root: string, agentId: string, current: string, task: string, report: string): Promise<void> {
  const next = appendMemory(current, task, report);
  await writeWorkspaceFile(root, memoryPath(agentId), Buffer.from(next)).catch(() => {});
}

export async function clearAgentMemory(root: string, agentId: string): Promise<void> {
  await deleteWorkspaceFile(root, memoryPath(agentId)).catch(() => {});
}
