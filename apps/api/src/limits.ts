/** Run limits: chosen in Settings, read by the server, never above the hard ceiling. */
import type { Context } from "./context.js";
import { decryptSecret } from "./crypto.js";

export interface RunLimits {
  /** Model rounds per worker. */
  steps: number;
  /** Subagents working at the same time. */
  parallelSubagents: number;
  /** Subagents over the whole run. */
  totalSubagents: number;
  /** Saved agents in one delegation chain, the caller included. */
  chain: number;
  /** Requests to other agents in one run. */
  delegations: number;
  /** Input plus output tokens over the whole run. */
  maxRunTokens: number;
  /** Wall-clock seconds for one run. */
  maxRunSeconds: number;
  /** Runs of one user going at the same time. */
  maxConcurrent: number;
  /** Plan first, then work, then check the result before reporting. */
  planCheck: boolean;
}

/** The ceiling: settings above these are treated as these. */
export const HARD_LIMITS: RunLimits = {
  steps: 50, parallelSubagents: 6, totalSubagents: 20, chain: 4, delegations: 20,
  maxRunTokens: 5_000_000, maxRunSeconds: 3_600, maxConcurrent: 8, planCheck: false,
};

export const DEFAULT_LIMITS: RunLimits = {
  steps: 20, parallelSubagents: 4, totalSubagents: 8, chain: 3, delegations: 8,
  maxRunTokens: 500_000, maxRunSeconds: 900, maxConcurrent: 4, planCheck: false,
};

/** Characters of conversation sent before it is summarized instead. */
export const CONTEXT_CHARS = 200_000;

const INTEGER_FIELDS = ["steps", "parallelSubagents", "totalSubagents", "chain", "delegations", "maxRunTokens", "maxRunSeconds", "maxConcurrent"] as const;

/** Anything missing, wrong-typed or too big falls back to a safe value. */
export function clampLimits(raw: unknown): RunLimits {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_LIMITS, planCheck: input.planCheck === true } as RunLimits;
  for (const key of INTEGER_FIELDS) {
    const value = Number(input[key]);
    const ceiling = HARD_LIMITS[key];
    out[key] = Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), ceiling) : DEFAULT_LIMITS[key];
  }
  return out;
}

/** The limits saved in this user's settings. Read on every run, so a change applies at once. */
export async function readUserLimits(ctx: Context, userId: string): Promise<RunLimits> {
  try {
    const [row] = await ctx.db.query<{ value: string }>("SELECT value FROM user_state WHERE user_id = $1 AND key = 'settings'", [userId]);
    if (!row) return { ...DEFAULT_LIMITS };
    const settings = JSON.parse(decryptSecret(ctx.config.masterKey, row.value, `state:${userId}:settings`)) as { limits?: unknown };
    return clampLimits(settings.limits);
  } catch {
    return { ...DEFAULT_LIMITS };
  }
}
