import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Agent, AgentRun, Project, WorkFile } from "./types";
import type { Settings } from "./types";
import { api, request, save, server, streamGet, toBase64, headers, type ServerFile } from "./api";
import { applyServerEvent, replayRun, toAgentRun, type ServerRun, type ServerRunEvent } from "./runStream";
import { capabilities, checkProvider } from "./engine";
import { FILES_CHANGED } from "./events";
import { refreshSkills } from "./skills";
import { approvals } from "./approvals";
import { listModels, useSettings } from "./settings";
import { agentModel, agentSystem, buildTeam } from "./team";
import { useToast } from "@/components/ui/Toast";

export const uid = (p = "id") => `${p}-${Math.random().toString(36).slice(2, 9)}${Date.now().toString(36).slice(-3)}`;

interface Ctx {
  projects: Project[];
  agents: Agent[];
  runs: AgentRun[];
  files: WorkFile[];
  addProject: (p: Pick<Project, "name" | "description" | "instructions">) => string;
  updateProject: (id: string, patch: Partial<Project>) => void;
  removeProject: (id: string) => void;
  addAgent: (a: Pick<Agent, "name" | "description" | "instructions" | "model" | "tools" | "asks">, id?: string) => string;
  updateAgent: (id: string, patch: Partial<Agent>) => void;
  removeAgent: (id: string) => void;
  startRun: (agentId: string, task: string) => string;
  cancelRun: (runId: string) => void;
  removeRun: (runId: string) => void;
  clearRuns: () => void;
  markSeen: () => void;
  steerRun: (runId: string, text: string) => void;
  addFiles: (fs: File[]) => void;
  createFile: (name: string, content: string) => void;
  removeFile: (id: string) => void;
  renameFile: (id: string, name: string) => void;
}
const WsCtx = createContext<Ctx | null>(null);
export function useWorkspace() {
  const c = useContext(WsCtx);
  if (!c) throw new Error("WorkspaceProvider missing");
  return c;
}

interface Persisted {
  projects: Project[];
  agents: Agent[];
  runs: AgentRun[];
  files: WorkFile[];
}
const toWorkFile = (f: ServerFile): WorkFile => ({ id: f.name, name: f.name, size: f.size, type: f.type, modified: f.modified, content: f.content });

function load(): Persisted {
  const files = server.files.map(toWorkFile);
  const raw = server.state.workspace as Partial<Persisted> | undefined;
  return {
    projects: raw?.projects ?? [],
    agents: (raw?.agents ?? []).map((a: Agent) => ({ ...a, status: a.status === "running" ? "idle" : a.status })),
    // Runs live on the server now; nothing from an old saved document is shown.
    runs: [],
    files,
  };
}

/** Uploads with real progress. */
function upload(file: File, progress: (percent: number) => void): Promise<void> {
  return toBase64(file).then(
    (data) =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("PUT", "/api/files");
        for (const [k, v] of Object.entries(headers(true))) xhr.setRequestHeader(k, v);
        xhr.upload.onprogress = (e) => e.lengthComputable && progress(Math.min(95, Math.round((e.loaded / e.total) * 100)));
        xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(xhr.status === 413 ? "Files can be up to 5 MB each, 100 MB in total." : "The server rejected the file.")));
        xhr.onerror = () => reject(new Error("Could not reach the server."));
        xhr.send(JSON.stringify({ name: file.name, data }));
      }),
  );
}

/** The request the server runs for this agent and task: model, instructions, tools, permissions. */
export function runRequest(agent: Agent, task: string, st: Settings, agents: Agent[]) {
  const model = agentModel(agent, st);
  if (!model) throw new Error("This agent's model is not available.");
  const models = listModels(st.providers);
  const fallback = agent.fallbackModel ? models.find((m) => m.value === agent.fallbackModel) : undefined;
  return {
    provider: { name: model.provider.name, baseUrl: model.provider.baseUrl, apiKey: model.provider.apiKey },
    model: model.id,
    ...(fallback && fallback.provider.id === model.provider.id ? { fallbackModel: fallback.id } : {}),
    system: agentSystem(agent, st),
    agentId: agent.id,
    subagents: st.tools.subagents,
    team: buildTeam(agents, st),
    messages: [{ role: "user", content: task }],
    temperature: st.temperature,
    maxTokens: st.maxTokens,
    stream: st.stream,
    capabilities: capabilities(st, agent.tools as ("search" | "files" | "terminal" | "code")[]),
    permissions: st.permissions,
    mcp: st.mcpServers.filter((m) => m.enabled && m.name),
  };
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Persisted>(load);

  const { settings } = useSettings();
  const { toast } = useToast();
  const sref = useRef(settings);
  sref.current = settings;
  const agentsRef = useRef(state.agents);
  agentsRef.current = state.agents;
  const aborts = useRef<Record<string, AbortController>>({});
  const images = useRef<Record<string, string>>({});

  const followRef = useRef<((runId: string, agentId: string, after?: number) => Promise<void>) | null>(null);
  const mutateRunRef = useRef<((runId: string, fn: (r: AgentRun) => AgentRun) => void) | null>(null);
  const runsRef = useRef(state.runs);
  runsRef.current = state.runs;

  const { projects, agents, runs } = state;
  useEffect(() => {
    save("workspace", { projects, agents });
  }, [projects, agents, runs]);

  /** Runs live on the server: history comes from there, not from this browser. */
  useEffect(() => {
    let gone = false;
    void api<{ runs: ServerRun[] }>("/api/runs")
      .then(({ runs: serverRuns }) => {
        if (gone) return;
        const known = new Set(runsRef.current.map((r) => r.id));
        const loaded = serverRuns.map(toAgentRun).filter((r) => !known.has(r.id));
        // History already on the page (this tab just started or followed it) stays as it is.
        setState((s) => ({ ...s, runs: [...s.runs, ...loaded] }));
        for (const run of loaded) {
          if (run.status === "running" && run.agentId) { void followRef.current?.(run.id, run.agentId); continue; }
          // A finished run shows its steps again after a reload.
          void api<{ events: ServerRunEvent[] }>(`/api/runs/${run.id}`)
            .then(({ events }) => mutateRunRef.current?.(run.id, (r) => replayRun(r, events)))
            .catch(() => {});
        }
      })
      .catch(() => {});
    return () => { gone = true; };
  }, []);

  const fail = useCallback((title: string, error: unknown) => toast({ title, description: (error as Error).message, kind: "error" }), [toast]);

  /** Re-reads the file list; images are fetched once per version for their previews. */
  const reload = useCallback(async () => {
    const files = (await api<ServerFile[]>("/api/files")).map(toWorkFile);
    for (const f of files.filter((x) => x.type.startsWith("image/"))) {
      const key = `${f.name}:${f.modified}`;
      images.current[key] ??= URL.createObjectURL(await (await request(`/api/files/raw?name=${encodeURIComponent(f.name)}`)).blob());
      f.url = images.current[key];
    }
    setState((s) => ({ ...s, files: [...s.files.filter((f) => f.uploading !== undefined && !files.some((x) => x.name === f.name)), ...files] }));
  }, []);

  useEffect(() => {
    const on = () => void reload().catch(() => {});
    on();
    window.addEventListener(FILES_CHANGED, on);
    return () => window.removeEventListener(FILES_CHANGED, on);
  }, [reload]);

  const patch = useCallback((fn: (s: Persisted) => Partial<Persisted>) => setState((s) => ({ ...s, ...fn(s) })), []);

  const addProject: Ctx["addProject"] = useCallback(
    (p) => {
      const id = uid("p");
      patch((s) => ({ projects: [{ id, ...p, color: s.projects.length % 6, updatedAt: Date.now(), fileIds: [] }, ...s.projects] }));
      return id;
    },
    [patch],
  );
  const updateProject = useCallback((id: string, pr: Partial<Project>) => patch((s) => ({ projects: s.projects.map((p) => (p.id === id ? { ...p, ...pr, updatedAt: Date.now() } : p)) })), [patch]);
  const removeProject = useCallback((id: string) => patch((s) => ({ projects: s.projects.filter((p) => p.id !== id) })), [patch]);

  const addAgent = useCallback(
    (a: Pick<Agent, "name" | "description" | "instructions" | "model" | "tools" | "asks">, givenId?: string) => {
      const id = givenId ?? uid("a");
      patch((s) => ({ agents: [...s.agents, { id, ...a, status: "idle", icon: "bot" }] }));
      return id;
    },
    [patch],
  );
  const updateAgent = useCallback((id: string, ag: Partial<Agent>) => patch((s) => ({ agents: s.agents.map((a) => (a.id === id ? { ...a, ...ag } : a)) })), [patch]);
  const removeAgent = useCallback((id: string) => patch((s) => ({ agents: s.agents.filter((a) => a.id !== id) })), [patch]);

  const mutateRun = useCallback((runId: string, fn: (r: AgentRun) => AgentRun) => setState((s) => ({ ...s, runs: s.runs.map((r) => (r.id === runId ? fn(r) : r)) })), []);
  mutateRunRef.current = mutateRun;

  /** Follows a run on the server: stored events first, then the live ones. */
  const follow = useCallback(
    async (runId: string, agentId: string, after = 0) => {
      const ctrl = new AbortController();
      aborts.current[runId] = ctrl;
      const stepIds = new Map<string, string>();
      let failed: string | undefined;
      const asked = new Set<string>();
      const ask = (callId: string, title: string, description: string) => {
        if (asked.has(callId)) return;
        asked.add(callId);
        const item = { title, description, answer: (approved: boolean) => void api(`/api/runs/${runId}/approve`, "POST", { callId, approved }).catch(() => {}) };
        approvals.ask(item);
        ctrl.signal.addEventListener("abort", () => approvals.settle(item, false), { once: true });
      };
      /** A run stopped to ask the user something; the answer goes back to it. */
      const askQuestion = (callId: string, question: string) => {
        if (asked.has(callId)) return;
        asked.add(callId);
        const item = {
          title: "The run has a question", description: question, question,
          answer: () => {},
          reply: (answer: string) => void api(`/api/runs/${runId}/answer`, "POST", { callId, answer }).catch(() => {}),
        };
        approvals.ask(item);
        ctrl.signal.addEventListener("abort", () => approvals.settle(item, false), { once: true });
      };
      // Questions that were waiting while no tab was open are asked again.
      try {
        const view = await api<{ pendingApprovals: { callId: string; title: string; description: string }[]; pendingQuestions: { callId: string; question: string }[] }>(`/api/runs/${runId}`);
        for (const p of view.pendingApprovals) ask(p.callId, p.title, p.description);
        for (const q of view.pendingQuestions ?? []) askQuestion(q.callId, q.question);
      } catch { /* the stream reports what is left */ }
      try {
        await streamGet<ServerRunEvent>(`/api/runs/${runId}/events?after=${after}`, ctrl.signal, (e) => {
          if (e.type === "approve") { ask(e.callId, e.title, e.description); return; }
          if (e.type === "question") { askQuestion(e.callId, e.question); return; }
          mutateRun(runId, (r) => applyServerEvent(r, e, stepIds));
          if (e.type === "error") failed = e.message;
          if (e.type === "files" || e.type === "attachment") void reload().catch(() => {});
          if (e.type === "skills") void refreshSkills().catch(() => {});
          if (e.type === "done") {
            setState((s) => ({ ...s, agents: s.agents.map((a) => (a.id === agentId ? { ...a, status: failed ? "error" : "idle" } : a)) }));
            if (sref.current.notifications.agentRuns) {
              const name = agentsRef.current.find((a) => a.id === agentId)?.name ?? "Agent";
              toast({ title: failed ? "Agent run failed" : "Agent run finished", description: name, kind: failed ? "error" : "success" });
            }
          }
        });
      } catch {
        // The connection dropped; the run keeps going on the server and history stays.
      } finally {
        delete aborts.current[runId];
      }
    },
    [mutateRun, reload, toast],
  );
  followRef.current = follow;

  const startRun = useCallback(
    (agentId: string, task: string) => {
      const runId = uid("r");
      const agent = state.agents.find((a) => a.id === agentId);
      const st = sref.current;
      const t0 = Date.now();
      setState((s) => ({
        ...s,
        runs: [{ id: runId, agentId, task, status: "running", progress: 2, startedAt: t0, events: [] }, ...s.runs],
        agents: s.agents.map((a) => (a.id === agentId ? { ...a, status: "running", lastRunAt: t0 } : a)),
      }));
      if (!agent) return runId;
      const model = agentModel(agent, st);
      if (!model) {
        toast({ title: "Agent not started", description: "This agent's model is not available.", kind: "error" });
        return runId;
      }
      try {
        checkProvider(model.provider);
      } catch (error) {
        toast({ title: "Agent not started", description: (error as Error).message, kind: "error" });
        return runId;
      }
      const body = runRequest(agent, task, st, agentsRef.current);
      void request("/api/runs", "POST", body)
        .then(async (res) => {
          const serverId = res.headers.get("x-run-id");
          await res.body?.cancel();
          if (!serverId) throw new Error("The server did not start the run.");
          // Replace the local placeholder with the server's run, then follow it.
          setState((s) => ({
            ...s,
            runs: s.runs.map((r) => (r.id === runId ? { ...r, id: serverId } : r)),
          }));
          void follow(serverId, agent.id);
        })
        .catch((error: unknown) => {
          const msg = (error as Error).message || "The run could not be started.";
          mutateRun(runId, (r) => ({ ...r, status: "error", endedAt: Date.now(), error: msg, events: [...r.events, { id: uid("e"), kind: "error", label: "Run failed", detail: msg, at: Date.now(), status: "error" }] }));
          toast({ title: "Agent not started", description: msg, kind: "error" });
        });
      return runId;
    },
    [follow, mutateRun, state.agents, toast],
  );

  /** Sends new instructions to a run that is still going. */
  const steerRun = useCallback((runId: string, text: string) => {
    if (!text.trim()) return;
    void api(`/api/runs/${runId}/steer`, "POST", { text: text.trim() }).catch((error: unknown) => {
      toast({ title: "Could not steer the run", description: (error as Error).message, kind: "error" });
    });
  }, [toast]);

  const cancelRun = useCallback((runId: string) => {
    aborts.current[runId]?.abort();
    void api(`/api/runs/${runId}/cancel`, "POST").catch(() => {});
    setState((s) => {
      const run = s.runs.find((r) => r.id === runId);
      return {
        ...s,
        runs: s.runs.map((r) => (r.id === runId ? { ...r, status: "cancelled", endedAt: Date.now(), events: r.events.map((e) => (e.status === "running" ? { ...e, status: "error" as const, detail: "Cancelled" } : e)) } : r)),
        agents: s.agents.map((a) => (a.id === run?.agentId ? { ...a, status: "idle" } : a)),
      };
    });
  }, []);
  const removeRun = useCallback((runId: string) => {
    setState((s) => ({ ...s, runs: s.runs.filter((r) => r.id !== runId) }));
    void api(`/api/runs/${runId}`, "DELETE").catch(() => {});
  }, []);
  const clearRuns = useCallback(() => {
    for (const run of runsRef.current) {
      if (run.status !== "running" && /^[0-9a-f-]{36}$/i.test(run.id)) {
        void api(`/api/runs/${run.id}`, "DELETE").catch(() => {});
      }
    }
    patch((s) => ({ runs: s.runs.filter((r) => r.status === "running") }));
  }, [patch]);

  const markSeen = useCallback(() => {
    setState((s) => ({ ...s, runs: s.runs.map((r) => (r.seen === false ? { ...r, seen: true } : r)) }));
    void api("/api/runs/seen", "POST", {}).catch(() => {});
  }, []);
  const addFiles = useCallback(
    (fs: File[]) => {
      fs.forEach((file) => {
        const set = (patchFile: Partial<WorkFile>) => setState((s) => ({ ...s, files: s.files.map((f) => (f.id === file.name ? { ...f, ...patchFile } : f)) }));
        setState((s) => ({ ...s, files: [{ id: file.name, name: file.name, size: file.size, type: file.type || "application/octet-stream", modified: Date.now(), uploading: 0 }, ...s.files.filter((f) => f.name !== file.name)] }));
        upload(file, (p) => set({ uploading: p }))
          .catch((e) => {
            setState((s) => ({ ...s, files: s.files.filter((f) => f.id !== file.name) }));
            fail(`Could not upload ${file.name}`, e);
          })
          .then(() => (set({ uploading: undefined }), reload()))
          .catch(() => {});
      });
    },
    [fail, reload],
  );
  const createFile = useCallback(
    (name: string, content: string) =>
      void toBase64(new Blob([content]))
        .then((data) => api("/api/files", "PUT", { name, data }))
        .then(reload)
        .catch((e) => fail(`Could not save ${name}`, e)),
    [fail, reload],
  );
  const removeFile = useCallback(
    (id: string) => {
      patch((s) => ({ files: s.files.filter((f) => f.id !== id), projects: s.projects.map((p) => ({ ...p, fileIds: p.fileIds.filter((x) => x !== id) })) }));
      void api(`/api/files?name=${encodeURIComponent(id)}`, "DELETE").catch((e) => (fail("Could not delete the file", e), reload()));
    },
    [patch, fail, reload],
  );
  const renameFile = useCallback(
    (id: string, name: string) =>
      void api("/api/files/rename", "POST", { from: id, to: name })
        .then(() => patch((s) => ({ projects: s.projects.map((p) => ({ ...p, fileIds: p.fileIds.map((x) => (x === id ? name : x)) })) })))
        .then(reload)
        .catch((e) => fail("Could not rename the file", (e as { code?: string }).code === "file_exists" ? new Error("A file with that name already exists.") : e)),
    [patch, fail, reload],
  );

  const value = useMemo<Ctx>(
    () => ({ ...state, addProject, updateProject, removeProject, addAgent, updateAgent, removeAgent, startRun, cancelRun, removeRun, clearRuns, markSeen, steerRun, addFiles, createFile, removeFile, renameFile }),
    [state, addProject, updateProject, removeProject, addAgent, updateAgent, removeAgent, startRun, cancelRun, removeRun, clearRuns, markSeen, steerRun, addFiles, createFile, removeFile, renameFile],
  );
  return <WsCtx.Provider value={value}>{children}</WsCtx.Provider>;
}
