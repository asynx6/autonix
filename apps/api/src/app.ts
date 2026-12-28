import { closeBrowser } from "./browser/engine.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { ZodError } from "zod";
import type { Config } from "./config.js";
import type { Context, User } from "./context.js";
import { hashToken } from "./crypto.js";
import { scopeAllows, userForApiToken } from "./tokens.js";
import { migrate, openDb, type Db } from "./db.js";
import { AppError } from "./errors.js";
import { agentHelpRoutes } from "./routes/agentHelp.js";
import { taskRoutes } from "./routes/tasks.js";
import { integrationRoutes } from "./routes/integrations.js";
import { knowledgeRoutes } from "./routes/knowledge.js";
import { controlRoutes } from "./routes/control.js";
import { qualityRoutes } from "./routes/quality.js";
import { startIssueWatcher, stopIssueWatcher } from "./triggers/watcher.js";
import { startBotPoller, stopBotPoller } from "./integrations/poller.js";
import { fileRoutes } from "./routes/files.js";
import { researchRoutes } from "./routes/research.js";
import { runRoutes } from "./routes/runs.js";
import { stopAllAgentRuns } from "./runs/jobs.js";
import { resumeSchedules, startScheduler, stopScheduler } from "./schedules/scheduler.js";
import { startBoard, stopBoard } from "./tasks/board.js";
import { mcpRoutes } from "./routes/mcp.js";
import { sessionRoutes, sessionToken } from "./routes/session.js";
import { scheduleRoutes } from "./routes/schedules.js";
import { skillRoutes } from "./routes/skills.js";
import { stateRoutes } from "./routes/state.js";
import { terminalRoutes } from "./routes/terminal.js";
import { createFetch, type SafeFetch } from "./ssrf.js";

/** CSP hashes for the inline scripts in the built page (the theme is applied before first paint). */
function inlineScripts(webRoot: string): string {
  const file = path.join(webRoot, "index.html");
  if (!existsSync(file)) return "";
  return [...readFileSync(file, "utf8").matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => ` 'sha256-${createHash("sha256").update(m[1]!).digest("base64")}'`).join("");
}

export async function buildApp(config: Config, options: { db?: Db; logger?: boolean; web?: SafeFetch } = {}) {
  const db = options.db ?? (await openDb(config.databaseUrl, path.join(config.dataDir, "db")));
  await migrate(db);
  const ctx: Context = { config, db, fetcher: createFetch(config.allowPrivateProviderUrls),
    web: options.web ?? createFetch(false, "manual"), runs: new Map() };
  const webRoot = path.resolve("dist/web");
  const scripts = inlineScripts(webRoot);

  const app = Fastify({
    logger: options.logger ? { redact: ["req.headers.cookie", "req.headers.authorization"] } : false,
    bodyLimit: 512 * 1024,
    forceCloseConnections: true,
    // Only reverse proxies on loopback or private addresses are trusted to set X-Forwarded-For.
    trustProxy: config.trustProxy ? "loopback, uniquelocal" : false,
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    max: 600,
    timeWindow: "1 minute",
    errorResponseBuilder: () => new AppError(429, "rate_limited"),
  });

  app.decorateRequest("user", null);
  app.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "content-security-policy":
        `default-src 'self'; script-src 'self'${scripts}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors ${config.frameAncestors}`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
    });
    if (!request.url.startsWith("/api/")) return;
    // Stops a website from reaching a local shell by pointing its own domain at 127.0.0.1 (DNS rebinding).
    if (config.terminalMode === "host" && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(request.headers.host ?? "")) {
      throw new AppError(403, "local_only");
    }
    reply.header("cache-control", "no-store");

    // Webhooks carry no session and no browser origin: their HMAC signature is the check instead.
    if (request.method !== "GET" && request.method !== "HEAD" && !request.url.startsWith("/api/hooks/")) {
      // CSRF: the custom header forces a preflight cross-origin, and the Origin must be ours.
      const origin = request.headers.origin;
      const sameHost = origin && URL.canParse(origin) && new URL(origin).host === request.headers.host;
      if (request.headers["x-requested-with"] !== "asynxchat" || (origin && !sameHost && !config.allowedOrigins.includes(origin))) {
        throw new AppError(403, "csrf_rejected");
      }
    }
    const token = sessionToken(request, config);
    if (token) {
      const [user] = await db.query<User>(
        "SELECT u.id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()",
        [hashToken(token)]);
      request.user = user ?? null;
    }
    // API tokens: "Authorization: Bearer ***" reaches the same account as the browser session,
    // but only as far as the token's scope: a `read` token cannot write, a `run` token cannot
    // open the terminal. Untrusted callers get less than the account, never more.
    if (!request.user) {
      const header = request.headers.authorization;
      const bearer = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (bearer.startsWith("ax_")) {
        const found = await userForApiToken(ctx, bearer);
        if (found && scopeAllows(found.scope, request.method, request.url)) {
          request.user = { id: found.id, scope: found.scope };
        }
      }
    }
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof AppError) {
      // A failed install says why (git or npm output), which the user needs to fix it.
      return reply.status(error.status).send({ code: error.code, ...((error.code === "skill_install_failed" || error.code === "invalid_schedule" || error.code === "improve_failed" || error.code === "invalid_workflow" || error.code === "plan_failed" || error.code === "github_failed" || error.code === "notify_failed") && { detail: error.message }) });
    }
    if (error instanceof ZodError) return reply.status(400).send({ code: "invalid_input" });
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ code: error.statusCode === 413 ? "file_too_large" : "invalid_input" });
    }
    request.log.error(error);
    return reply.status(500).send({ code: "internal_error", requestId: request.id });
  });

  app.get("/api/health", async () => {
    await db.query("SELECT 1");
    return { status: "ok" };
  });
  await sessionRoutes(app, ctx);
  await stateRoutes(app, ctx);
  await fileRoutes(app, ctx);
  await runRoutes(app, ctx);
  await terminalRoutes(app, ctx);
  await researchRoutes(app, ctx);
  await skillRoutes(app, ctx);
  await mcpRoutes(app, ctx);
  await scheduleRoutes(app, ctx);
  await agentHelpRoutes(app, ctx);
  await taskRoutes(app, ctx);
  await integrationRoutes(app, ctx);
  await knowledgeRoutes(app, ctx);
  await controlRoutes(app, ctx);
  await qualityRoutes(app, ctx);

  if (existsSync(webRoot)) await app.register(fastifyStatic, { root: webRoot });
  app.setNotFoundHandler((request, reply) => {
    if (request.method === "GET" && !request.url.startsWith("/api/") && existsSync(webRoot)) return reply.sendFile("index.html");
    return reply.status(404).send({ code: "not_found" });
  });

  await resumeSchedules(ctx);
  startScheduler(ctx);
  startBoard(ctx);
  startIssueWatcher(ctx);
  startBotPoller(ctx);

  app.addHook("preClose", async () => {
    stopScheduler();
    stopBoard();
    stopIssueWatcher();
    stopBotPoller();
    for (const run of ctx.runs.values()) run.abort.abort();
    await stopAllAgentRuns();
  });
  app.addHook("onClose", async () => {
    await closeBrowser();
    if (!options.db) await db.close();
  });
  return app;
}
