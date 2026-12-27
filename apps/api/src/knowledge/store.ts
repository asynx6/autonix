/** Per-agent knowledge: notes with the source they came from, searchable by the agent itself. */
import { randomUUID } from "node:crypto";
import type { Context } from "../context.js";
import { decryptSecret, encryptSecret } from "../crypto.js";

export interface Note {
  id: string;
  agentId: string;
  title: string;
  body: string;
  sourceUrl: string | null;
  sourceTitle: string | null;
  researchId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string; agent_id: string; title: string; body: string; source_url: string | null;
  source_title: string | null; research_id: string | null; created_at: Date | string; updated_at: Date | string;
}

const aad = (userId: string, id: string) => `knowledge:${userId}:${id}`;
const iso = (v: Date | string) => new Date(v).toISOString();

function toNote(ctx: Context, userId: string, row: Row): Note {
  return {
    id: row.id, agentId: row.agent_id, title: row.title,
    body: decryptSecret(ctx.config.masterKey, row.body, aad(userId, row.id)),
    sourceUrl: row.source_url, sourceTitle: row.source_title, researchId: row.research_id,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  };
}

export async function addNote(ctx: Context, userId: string, input: {
  agentId: string; title: string; body: string; sourceUrl?: string | null; sourceTitle?: string | null; researchId?: string | null;
}): Promise<Note> {
  const id = randomUUID();
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO knowledge_notes (id, user_id, agent_id, title, body, source_url, source_title, research_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [id, userId, input.agentId, input.title.slice(0, 300), encryptSecret(ctx.config.masterKey, input.body.slice(0, 60_000), aad(userId, id)),
      input.sourceUrl?.slice(0, 500) ?? null, input.sourceTitle?.slice(0, 300) ?? null, input.researchId ?? null]);
  return toNote(ctx, userId, row!);
}

export async function listNotes(ctx: Context, userId: string, agentId?: string): Promise<Note[]> {
  const rows = agentId
    ? await ctx.db.query<Row>("SELECT * FROM knowledge_notes WHERE user_id = $1 AND agent_id = $2 ORDER BY updated_at DESC LIMIT 300", [userId, agentId])
    : await ctx.db.query<Row>("SELECT * FROM knowledge_notes WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 300", [userId]);
  return rows.map((r) => toNote(ctx, userId, r));
}

export async function deleteNote(ctx: Context, userId: string, id: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM knowledge_notes WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
  return rows.length > 0;
}

/** Word match over title and body; notes are encrypted, so the scoring runs on the decrypted text here. */
export function scoreNote(query: string, note: { title: string; body: string }): number {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])];
  if (!words.length) return 1;
  const title = note.title.toLowerCase();
  const body = note.body.toLowerCase();
  return words.reduce((n, w) => n + (title.includes(w) ? 5 : 0) + (body.includes(w) ? 1 : 0), 0);
}

export async function searchNotes(ctx: Context, userId: string, agentId: string, query: string): Promise<Note[]> {
  const notes = await listNotes(ctx, userId, agentId);
  return notes
    .map((note) => ({ note, score: scoreNote(query, note) }))
    .filter((n) => n.score > 0)
    .sort((a, b) => b.score - a.score || b.note.updatedAt.localeCompare(a.note.updatedAt))
    .map((n) => n.note);
}
