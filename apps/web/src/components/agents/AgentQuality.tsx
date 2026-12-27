/** Agent quality: instruction versions with a diff and restore, and scored test runs. */
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, GitCompare, History, Play, RotateCcw, Trash2 } from "lucide-react";
import { Button, IconButton } from "@/components/ui/Button";
import { Badge, EmptyState, Field, Select, Textarea } from "@/components/ui/Controls";
import { ConfirmDialog, Dialog } from "@/components/ui/Dialog";
import { useToast } from "@/components/ui/Toast";
import { api } from "@/lib/api";
import { timeAgo } from "@/lib/format";
import { listModels, useSettings } from "@/lib/settings";
import type { Agent } from "@/lib/types";

interface Version {
  id: string; agentId: string; version: number; name: string; description: string; instructions: string;
  tools: string[]; model: string; fallbackModel: string; createdAt: string;
}
interface Line { kind: "same" | "added" | "removed"; text: string }
interface Eval {
  id: string; agentId: string; version: number; model: string; task: string; rubric: string; answer: string;
  score: number; notes: string; inputTokens: number; outputTokens: number; createdAt: string;
}

const scoreTone = (score: number) => (score >= 80 ? "success" : score >= 50 ? "warning" : "danger") as "success" | "warning" | "danger";

export function AgentQuality({ agent }: { agent: Agent }) {
  const { settings } = useSettings();
  const { toast } = useToast();
  const [versions, setVersions] = useState<Version[]>([]);
  const [evals, setEvals] = useState<Eval[]>([]);
  const [diff, setDiff] = useState<{ from: number; to: number; lines: Line[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [restore, setRestore] = useState<Version | null>(null);
  const [test, setTest] = useState(false);
  const [task, setTask] = useState("");
  const [rubric, setRubric] = useState("");
  const [version, setVersion] = useState("");
  const [model, setModel] = useState("");
  const [running, setRunning] = useState(false);
  const models = listModels(settings.providers);

  const load = useCallback(() => {
    void api<{ versions: Version[] }>(`/api/agents/${agent.id}/versions`).then((r) => setVersions(r.versions)).catch(() => {});
    void api<{ evals: Eval[] }>(`/api/agents/${agent.id}/evals`).then((r) => setEvals(r.evals)).catch(() => {});
  }, [agent.id]);
  useEffect(load, [load]);
  // A save in the dialog adds a version; the list refreshes without leaving the page.
  useEffect(() => {
    const on = (event: Event) => { if ((event as CustomEvent<{ id: string }>).detail?.id === agent.id) load(); };
    window.addEventListener("autonix:agent-saved", on);
    return () => window.removeEventListener("autonix:agent-saved", on);
  }, [agent.id, load]);
  useEffect(() => {
    if (!model) setModel(agent.model || settings.model);
  }, [agent.model, model, settings.model]);

  const showDiff = async (to?: number) => {
    try {
      const result = await api<{ from: number; to: number; lines: Line[] }>(`/api/agents/${agent.id}/versions/diff${to ? `?to=${to}` : ""}`);
      setDiff(result);
    } catch (error) {
      toast({ title: "Need two versions to compare", description: (error as Error).message, kind: "error" });
    }
  };

  const restoreVersion = (v: Version) => {
    const { name, description, instructions, tools, model: m, fallbackModel } = v;
    void api(`/api/agents/${agent.id}/versions`, "POST", { name, description, instructions, tools, model: m, fallbackModel })
      .then(() => {
        // The browser copy is what runs; keep it in step with the version restored.
        window.dispatchEvent(new CustomEvent("autonix:restore-version", { detail: { id: agent.id, name, description, instructions, tools, model: m, fallbackModel } }));
        toast({ title: `Restored version ${v.version}`, description: "It was saved as the newest version." });
        load();
      })
      .catch((error: Error) => toast({ title: "Could not restore", description: error.message, kind: "error" }));
  };

  const runTest = async () => {
    if (!task.trim()) return;
    setRunning(true);
    try {
      const result = await api<Eval>(`/api/agents/${agent.id}/evals`, "POST", {
        provider: { name: "", baseUrl: models.find((m) => m.value === model)?.provider.baseUrl ?? "", apiKey: models.find((m) => m.value === model)?.provider.apiKey ?? "" },
        model: models.find((m) => m.value === model)?.id ?? model, task: task.trim(), rubric: rubric.trim(),
        ...(version ? { version: Number(version) } : {}),
      });
      toast({ title: `Score ${result.score}/100`, description: result.notes.slice(0, 180) });
      setTest(false);
      setTask("");
      load();
    } catch (error) {
      toast({ title: "The test did not finish", description: (error as Error).message, kind: "error" });
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <div className="mb-3 mt-8 flex items-center justify-between gap-3">
        <h2 className="text-[14px] font-semibold">Versions and tests</h2>
        <div className="flex gap-2">
          {versions.length > 1 && <Button size="sm" variant="ghost" icon={GitCompare} onClick={() => void showDiff()}>Compare latest two</Button>}
          <Button size="sm" icon={Play} onClick={() => setTest(true)}>Test</Button>
        </div>
      </div>

      {diff && (
        <div className="mb-4 rounded-xl border border-border bg-surface">
          <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
            <span className="text-[13px] font-medium">v{diff.from} to v{diff.to}</span>
            <Button size="sm" variant="ghost" onClick={() => setDiff(null)}>Close</Button>
          </div>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap p-3 font-mono text-[12px]">
            {diff.lines.map((line, i) => (
              <div key={i} className={line.kind === "added" ? "bg-success-soft text-success" : line.kind === "removed" ? "bg-danger-soft text-danger" : "text-muted"}>
                {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}{line.text}
              </div>
            ))}
          </pre>
        </div>
      )}

      {versions.length === 0 ? (
        <p className="text-[13px] text-muted">No versions yet. Save the agent once and its instructions are kept here.</p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border bg-surface text-[13px]">
          {versions.map((v, index) => (
            <li key={v.id} className="px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">v{v.version}</span>
                {index === 0 && <Badge tone="accent">Current</Badge>}
                <span className="min-w-0 flex-1 truncate text-muted">{v.name}</span>
                <span className="text-xs text-subtle">{timeAgo(Date.parse(v.createdAt))}</span>
                {index > 0 && <IconButton icon={RotateCcw} label={`Restore version ${v.version}`} size="sm" onClick={() => setRestore(v)} />}
                <button className="text-xs text-accent-text hover:underline" onClick={() => setOpen(open === v.id ? null : v.id)}>{open === v.id ? "Hide" : "Show"}</button>
              </div>
              {open === v.id && <p className="mt-2 whitespace-pre-wrap text-[13px] text-muted">{v.instructions || "No instructions."}</p>}
            </li>
          ))}
        </ul>
      )}

      <h2 className="mb-3 mt-8 text-[14px] font-semibold">Test results</h2>
      {evals.length === 0 ? (
        <EmptyState icon={CheckCircle2} title="No test runs yet" description="Test runs the agent on a task and a model scores the answer 0–100. Compare two versions or two models side by side." />
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border bg-surface text-[13px]">
          {evals.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
              <Badge tone={scoreTone(e.score)}>{e.score}</Badge>
              <span className="min-w-0 flex-1 truncate">{e.task}</span>
              <span className="text-xs text-subtle">v{e.version} · {e.model}</span>
              <span className="text-xs text-subtle">{timeAgo(Date.parse(e.createdAt))}</span>
              <button className="text-xs text-accent-text hover:underline" onClick={() => setOpen(open === e.id ? null : e.id)}>{open === e.id ? "Hide" : "Notes"}</button>
              <IconButton icon={Trash2} label="Delete test run" size="sm" onClick={() => void api(`/api/agents/${agent.id}/evals/${e.id}`, "DELETE").then(load).catch(() => {})} />
              {open === e.id && <p className="w-full whitespace-pre-wrap pt-1 text-muted">{e.notes}</p>}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={test} onClose={() => setTest(false)} title={`Test ${agent.name}`} description="The agent answers once with no tools; a model then scores the answer against your rubric."
        footer={<><Button variant="ghost" onClick={() => setTest(false)}>Cancel</Button><Button variant="primary" icon={Play} loading={running} disabled={!task.trim() || !model} onClick={() => void runTest()}>Run test</Button></>}>
        <div className="space-y-3 pt-1">
          <Field label="Task"><Textarea data-autofocus value={task} onChange={(e) => setTask(e.target.value)} placeholder="What should the agent be asked?" /></Field>
          <Field label="Rubric" hint="What a good answer must contain. Leave empty for a general quality check."><Textarea value={rubric} onChange={(e) => setRubric(e.target.value)} placeholder="Names the three risks and cites the README…" /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Version">
              <Select value={version} onChange={(e) => setVersion(e.target.value)}>
                <option value="">Current (v{versions[0]?.version ?? 1})</option>
                {versions.map((v) => <option key={v.id} value={v.version}>v{v.version}</option>)}
              </Select>
            </Field>
            <Field label="Model">
              <Select value={model} onChange={(e) => setModel(e.target.value)}>{models.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</Select>
            </Field>
          </div>
        </div>
      </Dialog>

      <ConfirmDialog open={!!restore} onClose={() => setRestore(null)} title={`Restore version ${restore?.version ?? ""}?`}
        description="Its instructions and settings become the newest version. Nothing is deleted." confirmLabel="Restore"
        onConfirm={() => { const v = restore; setRestore(null); if (v) restoreVersion(v); }} />
      <History className="hidden" aria-hidden />
    </>
  );
}
