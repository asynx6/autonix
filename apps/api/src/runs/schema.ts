/** The shape of a run request, shared by the route and the background job. */
import { z } from "zod";
import { agentId } from "../agents.js";
import { mcpServerSchema } from "../mcp.js";

export const providerSchema = z.object({ name: z.string().max(100), baseUrl: z.url().max(500), apiKey: z.string().max(500) });
export const capabilities = z.array(z.enum(["search", "files", "terminal", "code"]));
/** A saved agent, with everything needed to run it when another one asks. */
export const memberSchema = z.object({
  id: agentId,
  name: z.string().max(100),
  description: z.string().max(500).default(""),
  system: z.string().max(100_000),
  provider: providerSchema,
  model: z.string().min(1).max(200),
  capabilities,
  /** Whether it may ask other agents. */
  asks: z.boolean().default(true),
});
export const permission = z.enum(["ask", "allow", "deny"]);
export const runSchema = z.object({
  provider: providerSchema,
  model: z.string().min(1).max(200),
  system: z.string().max(100_000),
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().max(400_000),
    images: z.array(z.object({ mime: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]), data: z.string() })).max(8).optional(),
  })).min(1).max(400),
  temperature: z.number().min(0).max(2),
  maxTokens: z.number().int().min(1).max(200_000),
  stream: z.boolean(),
  capabilities,
  /** The saved agent this run is; absent for a chat. */
  agentId: agentId.optional(),
  /** Used when the main model fails before the first answer; same provider. */
  fallbackModel: z.string().max(200).optional(),
  team: z.array(memberSchema).max(20).default([]),
  /** Whether temporary helpers may be started. */
  subagents: z.boolean().default(false),
  /** Keeps the browser tab of one conversation apart from the others. */
  conversationId: z.string().max(100).optional(),
  permissions: z.object({ fileRead: permission, fileWrite: permission, network: permission, terminal: permission }),
  contextFiles: z.array(z.string().max(500)).max(50).default([]),
  /** Finished research runs attached to this message as untrusted context. */
  researchIds: z.array(z.string().max(100)).max(30).default([]),
  mcp: z.array(mcpServerSchema).max(10).default([]),
  /** Plan mode only describes, so it is given no MCP tools. */
  planOnly: z.boolean().default(false),
});
export type RunInput = z.infer<typeof runSchema>;
