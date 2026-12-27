/** Skill proposals: an agent writes one, and it exists only after the user accepts it. */
import { randomUUID } from "node:crypto";
import type { Config } from "../config.js";
import type { Context } from "../context.js";
import { decryptSecret, encryptSecret } from "../crypto.js";
import { AppError } from "../errors.js";
import { installUpload } from "../skills.js";

export type ProposalStatus = "pending" | "accepted" | "rejected";

export interface Proposal {
  id: string;
  agentId: string;
  name: string;
  description: string;
  body: string;
  status: ProposalStatus;
  packId: string | null;
  createdAt: string;
  decidedAt: string | null;
}

interface Row {
  id: string; agent_id: string; name: string; description: string; body: string;
  status: ProposalStatus; pack_id: string | null; created_at: Date | string; decided_at: Date | string | null;
}

const aad = (userId: string, id: string) => `proposal:${userId}:${id}`;
const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());

function toProposal(ctx: Context, userId: string, row: Row): Proposal {
  return {
    id: row.id, agentId: row.agent_id, name: row.name,
    description: decryptSecret(ctx.config.masterKey, row.description, aad(userId, row.id)),
    body: decryptSecret(ctx.config.masterKey, row.body, aad(userId, row.id)),
    status: row.status, packId: row.pack_id, createdAt: iso(row.created_at)!, decidedAt: iso(row.decided_at),
  };
}

export async function createProposal(ctx: Context, userId: string, input: { agentId: string; name: string; description: string; body: string }): Promise<Proposal> {
  const id = randomUUID();
  const name = input.name.trim().replace(/[^\w .-]+/g, "").slice(0, 80) || "proposed-skill";
  const [row] = await ctx.db.query<Row>(
    `INSERT INTO skill_proposals (id, user_id, agent_id, name, description, body) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [id, userId, input.agentId, name, encryptSecret(ctx.config.masterKey, input.description.slice(0, 2_000), aad(userId, id)),
      encryptSecret(ctx.config.masterKey, input.body.slice(0, 60_000), aad(userId, id))]);
  return toProposal(ctx, userId, row!);
}

export async function listProposals(ctx: Context, userId: string, status?: ProposalStatus): Promise<Proposal[]> {
  const rows = status
    ? await ctx.db.query<Row>("SELECT * FROM skill_proposals WHERE user_id = $1 AND status = $2 ORDER BY created_at DESC LIMIT 100", [userId, status])
    : await ctx.db.query<Row>("SELECT * FROM skill_proposals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100", [userId]);
  return rows.map((r) => toProposal(ctx, userId, r));
}

/** Rejects a proposal; nothing is installed. */
export async function rejectProposal(ctx: Context, userId: string, id: string): Promise<boolean> {
  const rows = await ctx.db.query<{ id: string }>(
    "UPDATE skill_proposals SET status = 'rejected', decided_at = now() WHERE id = $1 AND user_id = $2 AND status = 'pending' RETURNING id", [id, userId]);
  return rows.length > 0;
}

/**
 * Accepts a proposal: its SKILL.md becomes a real installed skill pack for this user.
 * Only the user's own accept reaches this function; an agent can never install one by itself.
 */
export async function acceptProposal(ctx: Context, config: Config, userId: string, id: string): Promise<{ packId: string }> {
  const [row] = await ctx.db.query<Row>("SELECT * FROM skill_proposals WHERE id = $1 AND user_id = $2 AND status = 'pending'", [id, userId]);
  if (!row) throw new AppError(404, "not_found");
  const proposal = toProposal(ctx, userId, row);
  const body = proposal.body.includes("---") ? proposal.body : `---\nname: ${proposal.name}\ndescription: ${proposal.description}\n---\n\n${proposal.body}`;
  const pack = await installUpload(config, userId, "SKILL.md", Buffer.from(body, "utf8")).catch((error: unknown) => {
    throw new AppError(400, "invalid_skill_file", (error as Error).message.slice(0, 200));
  });
  await ctx.db.query("UPDATE skill_proposals SET status = 'accepted', decided_at = now(), pack_id = $3 WHERE id = $1 AND user_id = $2", [id, userId, pack.id]);
  return { packId: pack.id };
}
