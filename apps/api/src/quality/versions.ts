/** Instruction versions: every save is kept, so two versions can be compared and one restored. */
import { randomUUID } from "node:crypto";
import type { Context } from "../context.js";
import { AppError } from "../errors.js";

export interface AgentSnapshot {
  name: string;
  description: string;
  instructions: string;
  tools: string[];
  model: string;
  fallbackModel: string;
}

export interface AgentVersion extends AgentSnapshot {
  id: string;
  agentId: string;
  version: number;
  createdAt: string;
}

interface Row {
  id: string; agent_id: string; version: number; name: string; description: string; instructions: string;
  tools: string[] | string; model: string; fallback_model: string; created_at: Date | string;
}

const iso = (v: Date | string) => new Date(v).toISOString();
const parseTools = (tools: string[] | string): string[] => (Array.isArray(tools) ? tools : JSON.parse(tools) as string[]);

function toVersion(row: Row): AgentVersion {
  return {
    id: row.id, agentId: row.agent_id, version: row.version, name: row.name, description: row.description,
    instructions: row.instructions, tools: parseTools(row.tools), model: row.model,
    fallbackModel: row.fallback_model, createdAt: iso(row.created_at),
  };
}

const clean = (value: string | undefined, max: number) => (value ?? "").slice(0, max);

/** Stores the next version of an agent's instructions and settings. */
export async function saveVersion(ctx: Context, userId: string, agentId: string, snapshot: AgentSnapshot): Promise<AgentVersion> {
  if (!/^[\w-]{1,60}$/.test(agentId)) throw new AppError(400, "invalid_input");
  const [last] = await ctx.db.query<{ v: number | null }>(
    "SELECT max(version)::int AS v FROM agent_versions WHERE user_id = $1 AND agent_id = $2", [userId, agentId]);
  const version = (last?.v ?? 0) + 1;
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO agent_versions (id, user_id, agent_id, version, name, description, instructions, tools, model, fallback_model)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [randomUUID(), userId, agentId, version, clean(snapshot.name, 200), clean(snapshot.description, 1_000), clean(snapshot.instructions, 100_000),
      JSON.stringify(snapshot.tools ?? []), clean(snapshot.model, 200), clean(snapshot.fallbackModel, 200)]);
  return toVersion(row!);
}

export async function listVersions(ctx: Context, userId: string, agentId: string): Promise<AgentVersion[]> {
  const rows = await ctx.db.query<Row>(
    "SELECT * FROM agent_versions WHERE user_id = $1 AND agent_id = $2 ORDER BY version DESC", [userId, agentId]);
  return rows.map(toVersion);
}

export async function getVersion(ctx: Context, userId: string, agentId: string, version: number): Promise<AgentVersion | null> {
  const [row] = await ctx.db.query<Row>(
    "SELECT * FROM agent_versions WHERE user_id = $1 AND agent_id = $2 AND version = $3", [userId, agentId, version]);
  return row ? toVersion(row) : null;
}

export interface LineChange { kind: "same" | "added" | "removed"; text: string }

/** Line-by-line comparison of two instruction texts (simple LCS; instructions are small). */
export function diffTexts(before: string, after: string): LineChange[] {
  // An empty text has no lines at all; splitting it would give one empty line.
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  const n = a.length;
  const m = b.length;
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const out: LineChange[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i]! }); i++; j++; }
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) { out.push({ kind: "removed", text: a[i]! }); i++; }
    else { out.push({ kind: "added", text: b[j]! }); j++; }
  }
  while (i < n) out.push({ kind: "removed", text: a[i++]! });
  while (j < m) out.push({ kind: "added", text: b[j++]! });
  return out;
}
