/** Knowledge: notes with citations, skill proposals, and the agent's view of both. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser, type Context } from "../context.js";
import { AppError } from "../errors.js";
import { addNote, deleteNote, listNotes } from "../knowledge/store.js";
import { acceptProposal, listProposals, rejectProposal } from "../knowledge/proposals.js";

export async function knowledgeRoutes(app: FastifyInstance, ctx: Context) {
  app.get("/api/knowledge", async (request) => {
    const user = requireUser(request);
    const agentId = (request.query as { agentId?: unknown } | undefined)?.agentId;
    return { notes: await listNotes(ctx, user.id, typeof agentId === "string" ? agentId : undefined) };
  });

  app.post("/api/knowledge", async (request) => {
    const user = requireUser(request);
    const body = z.object({
      agentId: z.string().min(1).max(60), title: z.string().min(1).max(300), body: z.string().min(1).max(60_000),
      sourceUrl: z.string().max(500).optional(), sourceTitle: z.string().max(300).optional(), researchId: z.string().max(60).optional(),
    }).parse(request.body);
    return await addNote(ctx, user.id, body);
  });

  app.delete("/api/knowledge/:id", async (request) => {
    const user = requireUser(request);
    if (!(await deleteNote(ctx, user.id, (request.params as { id: string }).id))) throw new AppError(404, "not_found");
    return { ok: true };
  });

  app.get("/api/knowledge/proposals", async (request) => {
    const user = requireUser(request);
    const status = (request.query as { status?: unknown } | undefined)?.status;
    const wanted = status === "pending" || status === "accepted" || status === "rejected" ? status : undefined;
    return { proposals: await listProposals(ctx, user.id, wanted) };
  });

  /** Accepting is the only way a proposed skill becomes real; the user's click calls this. */
  app.post("/api/knowledge/proposals/:id/accept", async (request) => {
    const user = requireUser(request);
    const result = await acceptProposal(ctx, ctx.config, user.id, (request.params as { id: string }).id);
    return { ok: true, ...result };
  });

  app.post("/api/knowledge/proposals/:id/reject", async (request) => {
    const user = requireUser(request);
    if (!(await rejectProposal(ctx, user.id, (request.params as { id: string }).id))) throw new AppError(404, "not_found");
    return { ok: true };
  });
}
