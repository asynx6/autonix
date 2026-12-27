/** Agent tests: run the agent once on a task and let a model score the answer against a rubric. */
import { randomUUID } from "node:crypto";
import type { Context } from "../context.js";
import { streamCompletion } from "../providers.js";
import type { AgentVersion } from "./versions.js";

export interface EvalResult {
  id: string;
  agentId: string;
  version: number;
  model: string;
  task: string;
  rubric: string;
  answer: string;
  score: number;
  notes: string;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
}

interface Row {
  id: string; agent_id: string; version: number; model: string; task: string; rubric: string; answer: string;
  score: number; notes: string; input_tokens: number; output_tokens: number; created_at: Date | string;
}

const toEval = (row: Row): EvalResult => ({
  id: row.id, agentId: row.agent_id, version: row.version, model: row.model, task: row.task, rubric: row.rubric,
  answer: row.answer, score: row.score, notes: row.notes, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
  createdAt: new Date(row.created_at).toISOString(),
});

export interface EvalModel { name: string; baseUrl: string; apiKey: string }

const connection = (model: EvalModel) => ({
  baseUrl: model.baseUrl, apiKey: model.apiKey, headers: {},
  settings: { temperature: 0.2, maxOutputTokens: 1_500, stream: true, retries: 1, timeoutSeconds: 180 },
});

/** Reads the judge's JSON, tolerating code fences and text around it. */
export function parseVerdict(text: string): { score: number; notes: string } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as { score?: unknown; notes?: unknown };
    const score = Number(raw.score);
    if (!Number.isFinite(score)) return null;
    return { score: Math.max(0, Math.min(100, Math.round(score))), notes: String(raw.notes ?? "").slice(0, 1_000) };
  } catch {
    return null;
  }
}

/**
 * One scored test run: the agent answers the task with no tools, so versions and models are
 * comparable; a judge model then scores the answer against the rubric (0–100).
 */
export async function runEval(
  ctx: Context, userId: string, agentId: string, version: AgentVersion, model: EvalModel, modelId: string,
  task: string, rubric: string, signal: AbortSignal,
): Promise<EvalResult> {
  let answer = "";
  const first = await streamCompletion(ctx.fetcher, connection(model), {
    model: modelId, system: version.instructions, turns: [{ role: "user", content: task }], tools: [], signal,
    onDelta: (delta) => { answer += delta; },
  });
  const judgeSystem = "You grade an answer. Reply with JSON only: {\"score\": 0-100, \"notes\": \"one or two sentences\"}. Be strict and fair; use the rubric.";
  const judgeContent = `Task:\n${task}\n\nRubric:\n${rubric || "A correct, complete and honest answer."}\n\nAnswer to grade:\n${answer.slice(0, 30_000)}`;
  let verdict = "";
  const second = await streamCompletion(ctx.fetcher, connection(model), {
    model: modelId, system: judgeSystem, turns: [{ role: "user", content: judgeContent }], tools: [], signal,
    onDelta: (delta) => { verdict += delta; },
  });
  const parsed = parseVerdict(verdict) ?? { score: 0, notes: verdict.trim().slice(0, 500) || "The judge gave no readable score." };
  const inputTokens = (first.inputTokens ?? 0) + (second.inputTokens ?? 0);
  const outputTokens = (first.outputTokens ?? 0) + (second.outputTokens ?? 0);
  const id = randomUUID();
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO agent_evals (id, user_id, agent_id, version, model, task, rubric, answer, score, notes, input_tokens, output_tokens)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [id, userId, agentId, version.version, modelId, task.slice(0, 4_000), rubric.slice(0, 4_000), answer.slice(0, 60_000),
      parsed.score, parsed.notes, inputTokens, outputTokens]);
  return toEval(row!);
}

export async function listEvals(ctx: Context, userId: string, agentId: string): Promise<EvalResult[]> {
  const rows = await ctx.db.query<Row>(
    "SELECT * FROM agent_evals WHERE user_id = $1 AND agent_id = $2 ORDER BY created_at DESC LIMIT 100", [userId, agentId]);
  return rows.map(toEval);
}

export async function deleteEval(ctx: Context, userId: string, id: string): Promise<boolean> {
  const rows = await ctx.db.query<{ id: string }>(
    "DELETE FROM agent_evals WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
  return rows.length > 0;
}
