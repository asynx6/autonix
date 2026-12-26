/** What the server shows for a run, and how it becomes the run the UI displays. */
import type { AgentRun, RunEvent } from "./types";

export type ServerRunEvent =
  | { type: "step"; seq: number; id: string; kind: string; label: string; detail?: string }
  | { type: "stepEnd"; seq: number; id: string; status: "done" | "error"; detail?: string }
  | { type: "text"; seq: number; delta: string }
  | { type: "sources"; seq: number; sources: { title: string; url: string; domain: string }[] }
  | { type: "attachment"; seq: number; file: { name: string; size: number } }
  | { type: "approve"; seq: number; runId: string; callId: string; title: string; description: string }
  | { type: "question"; seq: number; callId: string; question: string }
  | { type: "answered"; seq: number; callId: string; answer: string }
  | { type: "steered"; seq: number; text: string }
  | { type: "files"; seq: number }
  | { type: "skills"; seq: number }
  | { type: "error"; seq: number; message: string }
  | { type: "done"; seq: number; status?: "running" | "done" | "failed" | "cancelled" | "interrupted"; reportFile?: string };

export interface ServerRun {
  id: string;
  agentId: string | null;
  task: string;
  status: "running" | "done" | "failed" | "cancelled" | "interrupted";
  error: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  finishedAt: string | null;
  scheduleId?: string | null;
  seen?: boolean;
}

const id = (p: string) => `${p}-${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-3)}`;

const KINDS: Record<string, RunEvent["kind"]> = { think: "think", tool: "tool", file: "file", search: "search", error: "error", done: "done" };

/** The run the page shows for one the server knows about. */
export function toAgentRun(run: ServerRun): AgentRun {
  return {
    id: run.id,
    agentId: run.agentId ?? "",
    task: run.task,
    status: run.status === "failed" ? "error" : run.status === "interrupted" ? "interrupted" : run.status,
    progress: run.status === "done" ? 100 : run.status === "running" ? 8 : 100,
    startedAt: Date.parse(run.createdAt),
    ...(run.finishedAt ? { endedAt: Date.parse(run.finishedAt) } : {}),
    events: [],
    ...(run.scheduleId !== undefined ? { scheduleId: run.scheduleId } : {}),
    ...(run.seen !== undefined ? { seen: run.seen } : {}),
    ...(run.error ? { error: run.error } : {}),
  };
}

/** Rebuilds a finished (or interrupted) run from its stored events. */
export function replayRun(run: AgentRun, events: ServerRunEvent[]): AgentRun {
  const stepIds = new Map<string, string>();
  return events.reduce((acc, e) => applyServerEvent(acc, e, stepIds), run);
}

/** Folds one server event into the run: steps, text, errors, and the end. */
export function applyServerEvent(run: AgentRun, event: ServerRunEvent, stepIds: Map<string, string>): AgentRun {
  const next: AgentRun = { ...run, seq: event.seq };
  switch (event.type) {
    case "step": {
      if (event.kind === "write") return next;
      const local = id("e");
      stepIds.set(event.id, local);
      const items = [...run.events, { id: local, kind: KINDS[event.kind] ?? "tool", label: event.label, detail: event.detail, at: Date.now(), status: "running" as const }];
      return { ...next, events: items, progress: Math.min(92, 8 + items.length * 9) };
    }
    case "stepEnd": {
      const local = stepIds.get(event.id);
      return local
        ? { ...next, events: run.events.map((e) => (e.id === local ? { ...e, status: event.status, detail: event.detail ?? e.detail } : e)) }
        : next;
    }
    case "text":
      return { ...next, output: (run.output ?? "") + event.delta };
    case "error":
      return { ...next, error: event.message, events: [...run.events, { id: id("e"), kind: "error", label: "Run failed", detail: event.message, at: Date.now(), status: "error" }] };
    case "done": {
      const final = event.status === "cancelled" ? "cancelled" : event.status === "failed" || run.error ? "error" : event.status === "interrupted" ? "interrupted" : "done";
      return {
        ...next,
        status: final,
        endedAt: run.endedAt ?? Date.now(),
        progress: final === "done" ? 100 : run.progress,
        events: [
          ...run.events.map((e) => (e.status === "running" ? { ...e, status: (final === "done" ? "done" : "error") as RunEvent["status"] } : e)),
          ...(event.reportFile ? [{ id: id("e"), kind: "done" as const, label: "Run completed", detail: `Report saved to ${event.reportFile}`, at: Date.now(), status: "done" as const }] : []),
        ],
      };
    }
    default:
      return next;
  }
}
