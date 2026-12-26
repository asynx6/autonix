/** Task board: what is queued, running, waiting on you, and done — plus workflows and the manager. */
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, CircleAlert, ListTodo, Loader2, Play, Plus, Trash2, Workflow as WorkflowIcon } from "lucide-react";
import { PageBody, PageHeader } from "@/components/layout/PageHeader";
import { Button, IconButton } from "@/components/ui/Button";
import { Badge, EmptyState, Field, Input, Select, Textarea } from "@/components/ui/Controls";
import { ConfirmDialog, Dialog } from "@/components/ui/Dialog";
import { useToast } from "@/components/ui/Toast";
import { api } from "@/lib/api";
import { useSettings } from "@/lib/settings";
import { runRequest, useWorkspace } from "@/lib/workspace";
import { navigate } from "@/lib/router";
import { timeAgo } from "@/lib/format";

interface Task {
  id: string; title: string; task: string; agentId: string; agentName: string;
  status: "queued" | "running" | "needs_you" | "done" | "failed" | "skipped";
  outcome: "pass" | "fail" | null; priority: number; dependsOn: string[];
  runId: string | null; reviewNotes: string | null; result: string | null;
  reviewAgentId: string | null; createdAt: string;
}
interface Workflow { id: string; name: string; steps: { id: string; title: string; agentId: string; needs: string[] }[]; createdAt: string }

const COLUMNS: { status: Task["status"]; label: string; icon: typeof Loader2; tone: "neutral" | "accent" | "warning" | "success" | "danger" }[] = [
  { status: "needs_you", label: "Needs you", icon: CircleAlert, tone: "warning" },
  { status: "running", label: "Running", icon: Loader2, tone: "accent" },
  { status: "queued", label: "Queued", icon: ListTodo, tone: "neutral" },
  { status: "done", label: "Done", icon: CheckCircle2, tone: "success" },
];

function TaskDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const { agents } = useWorkspace();
  const { settings } = useSettings();
  const { toast } = useToast();
  const [title, setTitle] = useState("");
  const [task, setTask] = useState("");
  const [agentId, setAgentId] = useState(agents[0]?.id ?? "");
  const [priority, setPriority] = useState(2);
  const [reviewer, setReviewer] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const agent = agents.find((a) => a.id === agentId);
    if (!agent || !task.trim()) return;
    setBusy(true);
    try {
      await api("/api/tasks", "POST", {
        title: title.trim() || task.trim().slice(0, 60), task: task.trim(), agentId, priority,
        reviewAgentId: reviewer || null, maxRounds: 1, request: runRequest(agent, task.trim(), settings, agents),
      });
      toast({ title: "Task added to the board" });
      onSaved();
      onClose();
    } catch (error) {
      toast({ title: "Could not add the task", description: (error as Error).message, kind: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title="New task" description="It runs when the board reaches it." size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !task.trim() || !agentId} onClick={save}>Add task</Button></>}>
      <div className="space-y-4 pt-1">
        <Field label="Title"><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Write the release notes" /></Field>
        <Field label="Task"><Textarea value={task} onChange={(e) => setTask(e.target.value)} placeholder="What should the agent do?" /></Field>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Agent"><Select value={agentId} onChange={(e) => setAgentId(e.target.value)}>{agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>
          <Field label="Priority"><Select value={priority} onChange={(e) => setPriority(Number(e.target.value))}><option value={1}>High</option><option value={2}>Normal</option><option value={3}>Low</option></Select></Field>
          <Field label="Review by"><Select value={reviewer} onChange={(e) => setReviewer(e.target.value)}><option value="">No review</option>{agents.filter((a) => a.id !== agentId).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>
        </div>
      </div>
    </Dialog>
  );
}

function PlanDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const { agents } = useWorkspace();
  const { settings } = useSettings();
  const { toast } = useToast();
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const go = async () => {
    const agent = agents[0];
    if (!agent || !goal.trim()) return;
    setBusy(true);
    try {
      await api("/api/tasks/plan", "POST", { goal: goal.trim(), request: runRequest(agent, goal.trim(), settings, agents) });
      toast({ title: "Tasks added", description: "The manager split the goal into tasks on the board." });
      onSaved();
      onClose();
    } catch (error) {
      const detail = (error as { detail?: string; message?: string }).detail ?? (error as Error).message;
      toast({ title: "Could not plan the goal", description: detail, kind: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title="Plan a goal" description="The manager splits it into tasks for your agents and adds them to the board." size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !goal.trim()} onClick={go}>Plan it</Button></>}>
      <Field label="Goal"><Textarea data-autofocus value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="e.g. Add a changelog page and check it on mobile" /></Field>
    </Dialog>
  );
}

export function TasksPage() {
  const { agents } = useWorkspace();
  const { toast } = useToast();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [create, setCreate] = useState(false);
  const [plan, setPlan] = useState(false);
  const [del, setDel] = useState<Task | undefined>();

  const load = useCallback(() => {
    void api<{ tasks: Task[] }>("/api/tasks").then(({ tasks: list }) => setTasks(list)).catch(() => {});
    void api<{ workflows: Workflow[] }>("/api/workflows").then(({ workflows: list }) => setWorkflows(list)).catch(() => {});
  }, []);
  useEffect(load, [load]);
  // The board moves while the tab is open; poll while anything is still going.
  useEffect(() => {
    if (!tasks.some((t) => t.status === "queued" || t.status === "running")) return;
    const timer = window.setInterval(load, 2_000);
    return () => window.clearInterval(timer);
  }, [tasks, load]);

  const start = (id: string) => void api(`/api/tasks/${id}/start`, "POST").then(load).catch(() => {});
  const remove = (id: string) => void api(`/api/tasks/${id}`, "DELETE").then(load).catch(() => {});
  const runWorkflow = (id: string) => void api(`/api/workflows/${id}/start`, "POST").then(() => { load(); toast({ title: "Workflow started" }); }).catch(() => {});
  const removeWorkflow = (id: string) => void api(`/api/workflows/${id}`, "DELETE").then(load).catch(() => {});

  return (
    <>
      <PageHeader title="Tasks" subtitle={`${tasks.length} on the board`} actions={<><Button icon={Plus} onClick={() => setPlan(true)} disabled={!agents.length}>Plan a goal</Button><Button variant="primary" icon={Plus} onClick={() => setCreate(true)} disabled={!agents.length}>New task</Button></>} />
      <PageBody wide>
        {tasks.length === 0 ? (
          <EmptyState icon={ListTodo} title="The board is empty" description={agents.length ? "Add a task, or let the manager split a goal into tasks." : "Create an agent first."} action={agents.length ? <Button variant="primary" icon={Plus} onClick={() => setCreate(true)}>New task</Button> : <Button onClick={() => navigate("/agents")}>Go to agents</Button>} />
        ) : (
          <div className="mb-8 grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            {COLUMNS.map((col) => {
              const items = tasks.filter((t) => t.status === col.status);
              return (
                <section key={col.status} aria-label={col.label} className="rounded-xl border border-border bg-surface p-3">
                  <h2 className="mb-2 flex items-center gap-2 text-[13px] font-semibold"><col.icon size={14} className="text-muted" aria-hidden />{col.label}<Badge tone={col.tone}>{items.length}</Badge></h2>
                  <ul className="space-y-2">
                    {items.map((t) => (
                      <li key={t.id} className="rounded-lg border border-border bg-surface-2 p-2.5">
                        <div className="flex items-start gap-2">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-medium">{t.title}</p>
                            <p className="mt-0.5 text-xs text-subtle">{t.agentName} · {timeAgo(Date.parse(t.createdAt))}{t.priority === 1 ? " · high" : t.priority === 3 ? " · low" : ""}</p>
                          </div>
                          {["queued", "failed", "skipped", "needs_you"].includes(t.status) && (
                            <IconButton icon={Play} label="Start this task" size="sm" onClick={() => start(t.id)} />
                          )}
                          <IconButton icon={Trash2} label="Delete this task" size="sm" onClick={() => setDel(t)} />
                        </div>
                        {t.reviewNotes && t.status !== "done" && <p className="mt-1.5 line-clamp-2 text-xs text-muted">{t.reviewNotes}</p>}
                        {t.runId && t.status === "running" && <button onClick={() => navigate(`/agents/${t.agentId}`)} className="mt-1.5 text-xs text-accent-text hover:underline">View run</button>}
                      </li>
                    ))}
                    {items.length === 0 && <li className="px-1 py-2 text-xs text-subtle">Nothing here</li>}
                  </ul>
                </section>
              );
            })}
          </div>
        )}

        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[14px] font-semibold">Workflows</h2>
          {workflows.length > 0 && <span className="text-xs text-subtle">{workflows.length} saved</span>}
        </div>
        {workflows.length === 0 ? (
          <p className="mt-2 text-[13px] text-muted">No workflows saved. A workflow runs several steps in order, in parallel, or only when a step passes.</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {workflows.map((w) => (
              <li key={w.id} className="flex items-center gap-3 rounded-xl border border-border bg-surface px-4 py-3">
                <WorkflowIcon size={15} className="text-muted" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium">{w.name}</p>
                  <p className="text-xs text-subtle">{w.steps.map((s) => s.title).join(" → ")}</p>
                </div>
                <Button size="sm" icon={Play} onClick={() => runWorkflow(w.id)}>Start</Button>
                <IconButton icon={Trash2} label="Delete workflow" size="sm" onClick={() => removeWorkflow(w.id)} />
              </li>
            ))}
          </ul>
        )}
      </PageBody>
      {create && <TaskDialog open onClose={() => setCreate(false)} onSaved={load} />}
      {plan && <PlanDialog open onClose={() => setPlan(false)} onSaved={load} />}
      <ConfirmDialog open={!!del} onClose={() => setDel(undefined)} title="Delete task?" description="Its result and review notes are removed from the board." confirmLabel="Delete task" danger
        onConfirm={() => { const t = del; setDel(undefined); if (t) remove(t.id); }} />
    </>
  );
}
