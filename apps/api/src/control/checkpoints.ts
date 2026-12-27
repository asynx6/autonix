/** Workspace checkpoints: a copy before a run, a diff after it, and rollback to the copy. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Context } from "../context.js";
import { ensureWorkspace } from "../context.js";
import { listFiles } from "../workspace.js";
import { readWorkspaceFile, writeWorkspaceFile, deleteWorkspaceFile } from "../workspace.js";

export interface Diff { added: string[]; changed: string[]; removed: string[] }
export interface Checkpoint {
  id: string;
  runId: string | null;
  label: string;
  files: number;
  bytes: number;
  diff: Diff | null;
  createdAt: string;
  rolledBackAt: string | null;
}

const dirFor = (ctx: Context, userId: string, id: string) => path.join(ctx.config.dataDir, "checkpoints", userId, id);
const MAX_FILES = 1_000;
const MAX_BYTES = 32 * 1024 * 1024;

interface Row {
  id: string; run_id: string | null; label: string; files: number; bytes: string | number; diff: Diff | null;
  created_at: Date | string; rolled_back_at: Date | string | null;
}

const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());
function toCheckpoint(row: Row): Checkpoint {
  return { id: row.id, runId: row.run_id, label: row.label, files: row.files, bytes: Number(row.bytes), diff: row.diff, createdAt: iso(row.created_at)!, rolledBackAt: iso(row.rolled_back_at) };
}

/** Hashes of every workspace file, so changes are known by content and not only by size. */
async function manifest(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const file of await listFiles(root).catch(() => [])) {
    const data = await readWorkspaceFile(root, file.path).catch(() => null);
    if (data) out.set(file.path, createHash("sha256").update(data).digest("hex"));
  }
  return out;
}

export function diffManifests(before: Map<string, string>, after: Map<string, string>): Diff {
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [name, hash] of after) {
    if (!before.has(name)) added.push(name);
    else if (before.get(name) !== hash) changed.push(name);
  }
  for (const name of before.keys()) if (!after.has(name)) removed.push(name);
  return { added: added.sort(), changed: changed.sort(), removed: removed.sort() };
}

export async function createCheckpoint(ctx: Context, userId: string, runId: string | null, label = ""): Promise<Checkpoint | null> {
  const root = await ensureWorkspace(ctx, userId);
  const files = (await listFiles(root).catch(() => [])).filter((f) => f.size <= 5 * 1024 * 1024);
  let bytes = 0;
  const keep = files.filter((f) => { if (bytes + f.size > MAX_BYTES) return false; bytes += f.size; return true; }).slice(0, MAX_FILES);
  const id = randomUUID();
  const dest = dirFor(ctx, userId, id);
  await mkdir(dest, { recursive: true, mode: 0o700 });
  for (const file of keep) {
    const data = await readWorkspaceFile(root, file.path).catch(() => null);
    if (!data) continue;
    const target = path.join(dest, "files", ...file.path.split("/"));
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFileAt(target, data);
  }
  // The manifest of the copy, for the diff and the rollback.
  const hashes = await manifest(path.join(dest, "files"));
  await writeManifest(dest, hashes);
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO run_checkpoints (id, user_id, run_id, label, files, bytes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [id, userId, runId, label.slice(0, 200), hashes.size, bytes]);
  return toCheckpoint(row!);
}

async function writeFileAt(target: string, data: Buffer): Promise<void> {
  await writeFile(target, data, { mode: 0o600 });
}

async function writeManifest(dest: string, hashes: Map<string, string>): Promise<void> {
  await writeFile(path.join(dest, "manifest.json"), JSON.stringify(Object.fromEntries(hashes), null, 0), { mode: 0o600 });
}

async function readManifest(dest: string): Promise<Map<string, string>> {
  const text = await readFile(path.join(dest, "manifest.json"), "utf8").catch(() => "{}");
  return new Map(Object.entries(JSON.parse(text) as Record<string, string>));
}

export async function listCheckpoints(ctx: Context, userId: string, runId?: string): Promise<Checkpoint[]> {
  const rows = runId
    ? await ctx.db.query<Row>("SELECT * FROM run_checkpoints WHERE user_id = $1 AND run_id = $2 ORDER BY created_at DESC", [userId, runId])
    : await ctx.db.query<Row>("SELECT * FROM run_checkpoints WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100", [userId]);
  return rows.map(toCheckpoint);
}

export async function getCheckpoint(ctx: Context, userId: string, id: string): Promise<Checkpoint | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await ctx.db.query<Row>("SELECT * FROM run_checkpoints WHERE id = $1 AND user_id = $2", [id, userId]);
  return row ? toCheckpoint(row) : null;
}

/** Fills in the diff of a checkpoint from the workspace as it is now. */
export async function finishCheckpoint(ctx: Context, userId: string, id: string): Promise<Diff | null> {
  const checkpoint = await getCheckpoint(ctx, userId, id);
  if (!checkpoint) return null;
  const root = await ensureWorkspace(ctx, userId);
  const before = await readManifest(dirFor(ctx, userId, id));
  const diff = diffManifests(before, await manifest(root));
  const [row] = await ctx.db.query<Row>("UPDATE run_checkpoints SET diff = $3 WHERE id = $1 AND user_id = $2 RETURNING *", [id, userId, JSON.stringify(diff)]);
  return row ? toCheckpoint(row).diff : diff;
}

/**
 * Puts the workspace back to the checkpoint: files changed are restored, files added are
 * removed, files deleted are brought back. Files that did not exist at checkpoint time are
 * removed only when they were part of the run's diff (never the user's unrelated work).
 */
export async function rollbackCheckpoint(ctx: Context, userId: string, id: string): Promise<{ restored: string[]; removed: string[] } | null> {
  const checkpoint = await getCheckpoint(ctx, userId, id);
  if (!checkpoint) return null;
  const root = await ensureWorkspace(ctx, userId);
  const dest = dirFor(ctx, userId, id);
  const before = await readManifest(dest);
  const current = await manifest(root);
  const restored: string[] = [];
  const removed: string[] = [];
  for (const [name] of before) {
    const data = await readWorkspaceFile(path.join(dest, "files"), name).catch(() => null);
    if (!data) continue;
    if (current.get(name) === before.get(name)) continue;
    await writeWorkspaceFile(root, name, data);
    restored.push(name);
  }
  // Files the run added since the checkpoint go away on rollback.
  const touched = new Set([...(checkpoint.diff?.added ?? [])]);
  for (const name of current.keys()) {
    if (!before.has(name) && touched.has(name)) {
      await deleteWorkspaceFile(root, name).catch(() => {});
      removed.push(name);
    }
  }
  await ctx.db.query("UPDATE run_checkpoints SET rolled_back_at = now() WHERE id = $1 AND user_id = $2", [id, userId]);
  return { restored: restored.sort(), removed: removed.sort() };
}

export async function deleteCheckpoint(ctx: Context, userId: string, id: string): Promise<boolean> {
  const checkpoint = await getCheckpoint(ctx, userId, id);
  if (!checkpoint) return false;
  await rm(dirFor(ctx, userId, id), { recursive: true, force: true }).catch(() => {});
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM run_checkpoints WHERE id = $1 AND user_id = $2 RETURNING id", [id, userId]);
  return rows.length > 0;
}

/** Removes the copies of a deleted run, so disk does not grow forever. */
export async function deleteRunCheckpoints(ctx: Context, userId: string, runId: string): Promise<void> {
  const rows = await ctx.db.query<{ id: string }>("DELETE FROM run_checkpoints WHERE user_id = $1 AND run_id = $2 RETURNING id", [userId, runId]);
  for (const row of rows) await rm(dirFor(ctx, userId, row.id), { recursive: true, force: true }).catch(() => {});
}
