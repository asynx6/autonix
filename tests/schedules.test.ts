/** Schedules: timing math, per-user storage, pause/edit/run-now, no overlap, missed runs once. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { client, fakeProvider, testServer, textReply, toolReply, type FakeProvider } from "./helpers.js";
import { nextRun, parseCron, utcOf } from "../apps/api/src/schedules/cron.js";
import { runDueSchedules, startScheduler, stopScheduler } from "../apps/api/src/schedules/scheduler.js";
import type { Context } from "../apps/api/src/context.js";

let server: Awaited<ReturnType<typeof testServer>>;
let provider: FakeProvider;

beforeAll(async () => {
  server = await testServer();
  provider = await fakeProvider();
});
afterAll(async () => {
  await provider.close();
  await server.close();
});

// Every test gets a clean reply queue: a stuck reply from one must not leak into the next.
beforeEach(() => { provider.replies.length = 0; });

const ctx = (): Context => ({ config: server.config, db: server.db, fetcher: fetch as unknown as Context["fetcher"], web: fetch as unknown as Context["web"], runs: new Map() });

const browser = async () => {
  const api = client(server.base);
  expect((await api.session()).ok).toBe(true);
  return api;
};

const team = () => [{ id: "a-one", name: "One", description: "", system: "You are One.", provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" }, model: "model-a", capabilities: ["terminal", "files"] }];

const request = () => ({
  provider: { name: "Test", baseUrl: provider.url, apiKey: "sk-test" },
  model: "model-a", system: "Be brief.", messages: [{ role: "user", content: "daily check" }],
  temperature: 0.5, maxTokens: 256, stream: true, capabilities: ["terminal", "files"], team: team(),
  permissions: { fileRead: "deny", fileWrite: "deny", network: "deny", terminal: "deny" },
});

const schedule = (patch: Record<string, unknown> = {}) => ({
  agentId: "a-one", name: "Morning check", task: "daily check",
  timing: { kind: "daily", timeOfDay: "09:30", timezone: "Asia/Jakarta" },
  allow: { fileRead: true, fileWrite: false, network: false, terminal: false },
  request: request(),
  ...patch,
});

const waitFor = async <T>(check: () => Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> => {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe("schedule timing", () => {
  it("computes the next daily time in the user's timezone", () => {
    // 2026-01-05 01:00 UTC is 08:00 in Jakarta (UTC+7).
    const from = Date.parse("2026-01-05T01:00:00Z");
    const next = nextRun({ kind: "daily", timeOfDay: "09:30", timezone: "Asia/Jakarta" }, from)!;
    expect(new Date(next).toISOString()).toBe("2026-01-05T02:30:00.000Z");
    // After it has passed, the next day.
    const later = nextRun({ kind: "daily", timeOfDay: "09:30", timezone: "Asia/Jakarta" }, next)!;
    expect(new Date(later).toISOString()).toBe("2026-01-06T02:30:00.000Z");
  });

  it("handles weekly, once and cron", () => {
    const from = Date.parse("2026-01-05T00:00:00Z"); // a Monday
    const weekly = nextRun({ kind: "weekly", weekday: 0, timeOfDay: "08:00", timezone: "UTC" }, from)!;
    expect(new Date(weekly).toISOString()).toBe("2026-01-11T08:00:00.000Z");
    const once = nextRun({ kind: "once", at: "2026-02-01T10:00:00Z", timezone: "UTC" }, from)!;
    expect(new Date(once).toISOString()).toBe("2026-02-01T10:00:00.000Z");
    expect(nextRun({ kind: "once", at: "2026-01-01T10:00:00Z", timezone: "UTC" }, from)).toBeNull();
    const cron = nextRun({ kind: "cron", cron: "*/15 9-10 * * 1-5", timezone: "UTC" }, from)!;
    expect(new Date(cron).toISOString()).toBe("2026-01-05T09:00:00.000Z");
    const fields = parseCron("0 12 * * *");
    expect([...fields.minute]).toEqual([0]);
    expect([...fields.hour]).toEqual([12]);
    expect(() => parseCron("bad")).toThrow();
    expect(new Date(utcOf("UTC", 2026, 1, 5, 9, 30)).toISOString()).toBe("2026-01-05T09:30:00.000Z");
  });
});

describe("schedules", () => {
  it("creates a schedule, hides the api key, and rejects a bad time", async () => {
    const api = await browser();
    const created = await api.json<{ id: string; nextRunAt: string; allow: { terminal: boolean }; task: string }>("POST", "/api/schedules", schedule());
    expect(created.task).toBe("daily check");
    expect(created.allow.terminal).toBe(false);
    expect(Date.parse(created.nextRunAt)).toBeGreaterThan(Date.now());
    // The key never comes back, and the row is encrypted.
    expect(JSON.stringify(created)).not.toContain("sk-test");
    const rows = await server.db.query<{ task: string; request: string }>("SELECT task, request FROM agent_schedules WHERE id = $1", [created.id]);
    expect(JSON.stringify(rows)).not.toContain("sk-test");
    expect(JSON.stringify(rows)).not.toContain("daily check");

    // A past one-off, an unknown timezone and a broken cron are refused with a message.
    const past = await api.request("POST", "/api/schedules", schedule({ timing: { kind: "once", at: "2020-01-01T00:00:00Z", timezone: "UTC" } }));
    expect(past.status).toBe(400);
    expect((await past.json()).code).toBe("invalid_schedule");
    expect((await api.request("POST", "/api/schedules", schedule({ timing: { kind: "daily", timeOfDay: "09:30", timezone: "Mars/Olympus" } }))).status).toBe(400);
    expect((await api.request("POST", "/api/schedules", schedule({ timing: { kind: "cron", cron: "99 * * * *", timezone: "UTC" } }))).status).toBe(400);
  });

  it("pause, edit, run now and delete, all inside one user", async () => {
    const mine = await browser();
    const theirs = await browser();
    const created = await mine.json<{ id: string; enabled: boolean; nextRunAt: string }>("POST", "/api/schedules", schedule());

    const paused = await mine.json<{ enabled: boolean; nextRunAt: string | null }>("PATCH", `/api/schedules/${created.id}`, { enabled: false });
    expect(paused.enabled).toBe(false);
    const due = await server.db.query<{ next_run_at: Date | null }>("SELECT next_run_at FROM agent_schedules WHERE id = $1", [created.id]);
    expect(due[0]?.next_run_at).not.toBeNull();

    // Another browser cannot see, change, run or delete it.
    expect((await theirs.json<{ schedules: unknown[] }>("GET", "/api/schedules")).schedules).toEqual([]);
    expect((await theirs.request("PATCH", `/api/schedules/${created.id}`, { enabled: true })).status).toBe(404);
    expect((await theirs.request("POST", `/api/schedules/${created.id}/run`)).status).toBe(404);
    expect((await theirs.request("DELETE", `/api/schedules/${created.id}`)).status).toBe(404);

    const edited = await mine.json<{ timing: { timeOfDay: string }; name: string }>("PATCH", `/api/schedules/${created.id}`, {
      name: "Evening check", timing: { kind: "daily", timeOfDay: "20:00", timezone: "Asia/Jakarta" },
    });
    expect(edited.timing.timeOfDay).toBe("20:00");
    expect(edited.name).toBe("Evening check");

    // Run now: a real run starts at once and is marked new.
    provider.replies.push(textReply("Scheduled work done"));
    const { id: runId } = await mine.json<{ id: string }>("POST", `/api/schedules/${created.id}/run`);
    const run = await waitFor(async () => {
      const view = await mine.json<{ status: string; seen: boolean; scheduleId: string }>("GET", `/api/runs/${runId}`);
      return view.status === "done" ? view : null;
    });
    expect(run.scheduleId).toBe(created.id);
    expect(run.seen).toBe(false);
    await mine.json("POST", "/api/runs/seen", {});
    expect((await mine.json<{ seen: boolean }>("GET", `/api/runs/${runId}`)).seen).toBe(true);

    await mine.json("DELETE", `/api/schedules/${created.id}`);
    expect((await mine.json<{ schedules: unknown[] }>("GET", "/api/schedules")).schedules).toEqual([]);
    // Deleting the schedule keeps the history but unlinks it.
    expect((await mine.json<{ scheduleId: string | null }>("GET", `/api/runs/${runId}`)).scheduleId).toBeNull();
    // The key was stored only in the schedule: gone with it.
    const left = await server.db.query("SELECT request FROM agent_schedules WHERE id = $1", [created.id]);
    expect(left).toEqual([]);
  });

  it("a scheduled run cannot ask for approval: only what the schedule allows works", async () => {
    const api = await browser();
    const created = await api.json<{ id: string }>("POST", "/api/schedules", schedule({
      allow: { fileRead: true, fileWrite: false, network: false, terminal: false },
    }));
    // The model tries a command (terminal is not allowed for this schedule) and then writes a file (not allowed either).
    provider.replies.push(toolReply("run_command", { command: "echo nope > blocked.txt" }), textReply("Could not run it"));
    const { id: runId } = await api.json<{ id: string }>("POST", `/api/schedules/${created.id}/run`);
    const run = await waitFor(async () => {
      const view = await api.json<{ status: string; events: { type: string; message?: string }[] }>("GET", `/api/runs/${runId}`);
      return view.status === "done" ? view : null;
    });
    // No approval dialog was opened, the tool was declined, and nothing was written.
    expect(run.events.some((e) => e.type === "approve")).toBe(false);
    const files = await api.json<{ name: string }[]>("GET", "/api/files");
    expect(files.map((f) => f.name)).not.toContain("blocked.txt");
    const offered = (provider.requests.at(-1)!.body.tools as { function: { name: string } }[]) ?? [];
    expect(offered.some((t) => t.function.name === "run_command")).toBe(false);
    await api.json("DELETE", `/api/schedules/${created.id}`);
  });

  it("does not overlap: a schedule fires once while its earlier run is still going", async () => {
    const api = await browser();
    const created = await api.json<{ id: string }>("POST", "/api/schedules", schedule({
      timing: { kind: "cron", cron: "* * * * *", timezone: "UTC" },
      allow: { fileRead: true, fileWrite: false, network: false, terminal: true },
    }));
    // A provider reply that never ends, so the run stays running.
    provider.replies.push((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "stuck" } }] })}\n\n`);
    });
    // Make it due right now.
    await server.db.query("UPDATE agent_schedules SET next_run_at = now() - interval '1 second' WHERE id = $1", [created.id]);
    const first = await runDueSchedules(ctx());
    expect(first).toHaveLength(1);
    // Its next time is in the future, so it is not due again immediately.
    const after = await server.db.query<{ next_run_at: Date }>("SELECT next_run_at FROM agent_schedules WHERE id = $1", [created.id]);
    expect(new Date(after[0]!.next_run_at).getTime()).toBeGreaterThan(Date.now());
    // Force it due again while the first run is still going: nothing new starts.
    await server.db.query("UPDATE agent_schedules SET next_run_at = now() - interval '1 second' WHERE id = $1", [created.id]);
    const second = await runDueSchedules(ctx());
    expect(second).toEqual([]);
    const runs = await api.json<{ runs: { id: string; scheduleId: string }[] }>("GET", `/api/runs?agentId=a-one`);
    expect(runs.runs.filter((r) => r.scheduleId === created.id)).toHaveLength(1);
    await api.json("POST", `/api/runs/${first[0]}/cancel`);
    await api.json("DELETE", `/api/schedules/${created.id}`);
  });

  it("runs a missed firing only once after the server was down", async () => {
    const api = await browser();
    const created = await api.json<{ id: string }>("POST", "/api/schedules", schedule({
      timing: { kind: "daily", timeOfDay: "09:30", timezone: "Asia/Jakarta" },
      allow: { fileRead: true, fileWrite: false, network: false, terminal: false },
    }));
    // The server was down for three days: the stored next time is far in the past.
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000);
    await server.db.query("UPDATE agent_schedules SET next_run_at = $2 WHERE id = $1", [created.id, threeDaysAgo]);
    provider.replies.push(textReply("Catch up"), textReply("Should not run again"));
    const started = await runDueSchedules(ctx());
    expect(started).toHaveLength(1);
    // The next time is in the future: nothing more runs for the missed days.
    const again = await runDueSchedules(ctx());
    expect(again).toEqual([]);
    const after = await server.db.query<{ next_run_at: Date }>("SELECT next_run_at FROM agent_schedules WHERE id = $1", [created.id]);
    expect(new Date(after[0]!.next_run_at).getTime()).toBeGreaterThan(Date.now());
    const view = await waitFor(async () => {
      const v = await api.json<{ status: string }>("GET", `/api/runs/${started[0]}`);
      return v.status === "done" ? v : null;
    });
    expect(view.status).toBe("done");
    await api.json("DELETE", `/api/schedules/${created.id}`);
  });

  it("starts and stops the timer without leaking timers", () => {
    startScheduler(ctx());
    startScheduler(ctx()); // second call is a no-op
    stopScheduler();
    stopScheduler();
  });
});
