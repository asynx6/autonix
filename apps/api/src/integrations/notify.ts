/** Outbound notifications and answering approvals from a linked Discord or Telegram account. */
import type { Context } from "../context.js";
import { getIntegration, setLastUpdate, type IntegrationKind, type IntegrationSecret } from "./store.js";

const TELEGRAM_DEFAULT = "https://api.telegram.org";
const DISCORD_DEFAULT = "https://discord.com/api/v10";
const trimmed = (value: string | undefined, fallback: string) => (value?.trim() || fallback).replace(/\/+$/, "");

/** Sends text to the Telegram chat of this user; returns false when Telegram is not configured. */
export async function sendTelegram(ctx: Context, integration: IntegrationSecret, text: string): Promise<boolean> {
  const token = integration.secret.botToken;
  const chatId = integration.fields.chatId || integration.linkedChat;
  if (!token || !chatId) return false;
  const base = trimmed(integration.fields.apiBase, TELEGRAM_DEFAULT);
  const response = await ctx.fetcher(`${base}/bot${token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 3_900), disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  return !!response?.ok;
}

/** Posts text to the Discord channel webhook of this user. */
export async function sendDiscord(ctx: Context, integration: IntegrationSecret, text: string): Promise<boolean> {
  const url = integration.secret.webhookUrl;
  if (!url) return false;
  const response = await ctx.fetcher(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: text.slice(0, 1_900) }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  return !!response?.ok;
}

/** Sends one message to every configured channel of the user. */
export async function notifyUser(ctx: Context, userId: string, text: string): Promise<void> {
  for (const kind of ["telegram", "discord"] as const) {
    const integration = await getIntegration(ctx, userId, kind);
    if (!integration) continue;
    await (kind === "telegram" ? sendTelegram(ctx, integration, text) : sendDiscord(ctx, integration, text)).catch(() => {});
  }
}

/** Tells the user an approval is waiting, with the words that answer it. */
export async function notifyApproval(ctx: Context, userId: string, runId: string, callId: string, description: string): Promise<void> {
  await notifyUser(ctx, userId, `Approval needed: ${description}\nReply here with: approve ${runId} ${callId}\nor: deny ${runId} ${callId}`);
}

/** Tells the user a run ended. */
export async function notifyFinished(ctx: Context, userId: string, title: string, status: string, text: string): Promise<void> {
  const head = status === "done" ? "finished" : status === "cancelled" ? "stopped" : "failed";
  await notifyUser(ctx, userId, `${title} ${head}.\n${text.replace(/\s+/g, " ").slice(0, 600)}`);
}

/** "approve <run> <call>" or "deny <run> <call>" — the only thing accepted from a chat. */
export function parseApprovalCommand(text: string): { runId: string; callId: string; approved: boolean } | null {
  const m = /^\s*(approve|deny)\s+([0-9a-f-]{36})\s+(\S{1,100})\s*$/i.exec(text);
  if (!m) return null;
  return { approved: m[1]!.toLowerCase() === "approve", runId: m[2]!, callId: m[3]! };
}

type Answer = (runId: string, userId: string, callId: string, approved: boolean) => boolean | Promise<boolean>;

/** Reads every user's linked chats and answers approvals found there. */
export async function pollAllApprovalBots(ctx: Context, answer: Answer): Promise<number> {
  const rows = await ctx.db.query<{ user_id: string }>("SELECT DISTINCT user_id FROM integrations WHERE kind IN ('telegram','discord') AND linked_chat IS NOT NULL");
  let handled = 0;
  for (const { user_id: userId } of rows) {
    for (const kind of ["telegram", "discord"] as const) {
      const integration = await getIntegration(ctx, userId, kind);
      if (!integration?.linkedChat) continue;
      handled += await pollOne(ctx, userId, integration, answer);
    }
  }
  return handled;
}

async function pollOne(ctx: Context, userId: string, integration: IntegrationSecret, answer: Answer): Promise<number> {
  try {
    return integration.kind === "telegram"
      ? await pollTelegram(ctx, userId, integration, answer)
      : await pollDiscord(ctx, userId, integration, answer);
  } catch {
    return 0;
  }
}

async function pollTelegram(ctx: Context, userId: string, integration: IntegrationSecret, answer: Answer): Promise<number> {
  const token = integration.secret.botToken;
  const chat = integration.linkedChat;
  if (!token || !chat) return 0;
  const base = trimmed(integration.fields.apiBase, TELEGRAM_DEFAULT);
  const offset = Number(integration.lastUpdate ?? 0) + 1;
  const response = await ctx.fetcher(`${base}/bot${token}/getUpdates?timeout=0&offset=${offset}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) return 0;
  const body = (await response.json()) as { result?: { update_id: number; message?: { chat?: { id?: number | string }; text?: string; from?: { id?: number | string } } }[] };
  let handled = 0;
  let last = Number(integration.lastUpdate ?? 0);
  for (const update of body.result ?? []) {
    last = Math.max(last, update.update_id);
    const text = update.message?.text;
    if (!text || String(update.message?.chat?.id ?? "") !== String(chat)) continue;
    const command = parseApprovalCommand(text);
    if (command && (await answer(command.runId, userId, command.callId, command.approved))) handled++;
  }
  if (last !== Number(integration.lastUpdate ?? 0)) await setLastUpdate(ctx, userId, "telegram", String(last));
  return handled;
}

async function pollDiscord(ctx: Context, userId: string, integration: IntegrationSecret, answer: Answer): Promise<number> {
  const token = integration.secret.botToken;
  const channel = integration.linkedChat;
  if (!token || !channel) return 0;
  const base = trimmed(integration.fields.apiBase, DISCORD_DEFAULT);
  const after = integration.lastUpdate ? `?after=${encodeURIComponent(integration.lastUpdate)}&limit=20` : "?limit=20";
  const response = await ctx.fetcher(`${base}/channels/${channel}/messages${after}`, { headers: { authorization: `Bot ${token}` }, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) return 0;
  const messages = (await response.json()) as { id: string; content?: string; author?: { bot?: boolean }; channel_id?: string }[];
  let handled = 0;
  let last = integration.lastUpdate;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!last || BigInt(message.id) > BigInt(last)) last = message.id;
    if (message.author?.bot || (message.channel_id && message.channel_id !== channel)) continue;
    const command = parseApprovalCommand(message.content ?? "");
    if (command && (await answer(command.runId, userId, command.callId, command.approved))) handled++;
  }
  if (last && last !== integration.lastUpdate) await setLastUpdate(ctx, userId, "discord", last);
  return handled;
}

export type { IntegrationKind };
