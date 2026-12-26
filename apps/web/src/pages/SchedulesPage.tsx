/** Schedules: run an agent on a timer. Each one keeps its own permissions and never asks. */
import { useCallback, useEffect, useState } from "react";
import { CalendarClock, Clock, MoreHorizontal, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { PageBody, PageHeader } from "@/components/layout/PageHeader";
import { Button, IconButton } from "@/components/ui/Button";
import { Badge, EmptyState, Field, Input, Select, Switch, Textarea } from "@/components/ui/Controls";
import { ConfirmDialog, Dialog } from "@/components/ui/Dialog";
import { DropdownMenu } from "@/components/ui/Menu";
import { useToast } from "@/components/ui/Toast";
import { api } from "@/lib/api";
import { useSettings } from "@/lib/settings";
import { useWorkspace, runRequest } from "@/lib/workspace";
import { navigate } from "@/lib/router";
import { timeAgo } from "@/lib/format";

export type ScheduleKind = "once" | "daily" | "weekly" | "cron";

export interface Schedule {
  id: string;
  agentId: string;
  agentName: string;
  name: string;
  timing: { kind: ScheduleKind; at?: string; timeOfDay?: string; weekday?: number; cron?: string; timezone: string };
  task: string;
  allow: { fileRead: boolean; fileWrite: boolean; network: boolean; terminal: boolean };
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunId: string | null;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const ALLOW: { key: keyof Schedule["allow"]; label: string; desc: string }[] = [
  { key: "fileRead", label: "Read files", desc: "Read the workspace and the agent's folder" },
  { key: "fileWrite", label: "Write files", desc: "Create and change files in the workspace" },
  { key: "network", label: "Web search", desc: "Search the web and read pages" },
  { key: "terminal", label: "Terminal", desc: "Run commands in the sandbox" },
];

const describeTiming = (t: Schedule["timing"]) =>
  t.kind === "once" ? `Once, ${new Date(t.at ?? "").toLocaleString()}`
  : t.kind === "daily" ? `Daily at ${t.timeOfDay}`
  : t.kind === "weekly" ? `Every ${WEEKDAYS[t.weekday ?? 0]} at ${t.timeOfDay}`
  : `Cron ${t.cron}`;

function ScheduleDialog({ open, onClose, initial, onSaved }: { open: boolean; onClose: () => void; initial?: Schedule; onSaved: () => void }) {
  const { agents } = useWorkspace();
  const { settings } = useSettings();
  const { toast } = useToast();
  const [agentId, setAgentId] = useState(initial?.agentId ?? agents[0]?.id ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [task, setTask] = useState(initial?.task ?? "");
  const [kind, setKind] = useState<ScheduleKind>(initial?.timing.kind ?? "daily");
  const [at, setAt] = useState(initial?.timing.at?.slice(0, 16) ?? "");
  const [timeOfDay, setTimeOfDay] = useState(initial?.timing.timeOfDay ?? "09:00");
  const [weekday, setWeekday] = useState(initial?.timing.weekday ?? 1);
  const [cron, setCron] = useState(initial?.timing.cron ?? "0 9 * * *");
  const [timezone, setTimezone] = useState(initial?.timing.timezone ?? localTimezone());
  const [allow, setAllow] = useState(initial?.allow ?? { fileRead: true, fileWrite: false, network: false, terminal: false });
  const [busy, setBusy] = useState(false);

  const timing = () =>
    kind === "once" ? { kind, at: new Date(at).toISOString(), timezone }
    : kind === "cron" ? { kind, cron, timezone }
    : kind === "weekly" ? { kind, timeOfDay, weekday, timezone }
    : { kind, timeOfDay, timezone };

  const save = async () => {
    const agent = agents.find((a) => a.id === agentId);
    if (!agent || !task.trim()) return;
    setBusy(true);
    try {
      if (initial) {
        await api(`/api/schedules/${initial.id}`, "PATCH", { name: name.trim(), task: task.trim(), timing: timing(), allow });
      } else {
        const request = runRequest(agent, task.trim(), settings, agents);
        await api("/api/schedules", "POST", { agentId, name: name.trim(), task: task.trim(), timing: timing(), allow, request });
      }
      toast({ title: initial ? "Schedule updated" : "Schedule created" });
      onSaved();
      onClose();
    } catch (error) {
      toast({ title: "Could not save the schedule", description: (error as Error).message, kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={initial ? "Edit schedule" : "New schedule"} description="The run uses only the permissions you allow here. It never asks for approval." size="lg"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !task.trim() || !agentId} onClick={save}>{initial ? "Save changes" : "Create schedule"}</Button></>}>
      <div className="space-y-4 pt-1">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Agent"><Select value={agentId} onChange={(e) => setAgentId(e.target.value)} disabled={!!initial}>{agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>
          <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Morning check" /></Field>
        </div>
        <Field label="Task"><Textarea value={task} onChange={(e) => setTask(e.target.value)} placeholder="What should the agent do each time?" /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Repeat"><Select value={kind} onChange={(e) => setKind(e.target.value as ScheduleKind)}>
            <option value="daily">Daily</option><option value="weekly">Weekly</option><option value="cron">Cron</option><option value="once">Once</option>
          </Select></Field>
          {kind === "once" ? <Field label="At"><Input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></Field>
            : kind === "cron" ? <Field label="Cron (5 fields)" hint="minute hour day month weekday"><Input value={cron} onChange={(e) => setCron(e.target.value)} /></Field>
            : <Field label="Time"><Input type="time" value={timeOfDay} onChange={(e) => setTimeOfDay(e.target.value)} /></Field>}
        </div>
        {kind === "weekly" && (
          <Field label="Day"><Select value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>{WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</Select></Field>
        )}
        <Field label="Timezone"><Input value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Asia/Jakarta" /></Field>
        <div>
          <span className="mb-1.5 block text-xs font-medium text-muted">Allowed without asking</span>
          <div className="divide-y divide-border rounded-lg border border-border">
            {ALLOW.map((t) => (
              <div key={t.key} className="flex items-center gap-3 px-3 py-2.5">
                <div className="min-w-0 flex-1"><div className="text-[13px] font-medium">{t.label}</div><div className="text-xs text-subtle">{t.desc}</div></div>
                <Switch label={t.label} checked={allow[t.key]} onChange={(v) => setAllow({ ...allow, [t.key]: v })} />
              </div>
            ))}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

export function SchedulesPage() {
  const { agents } = useWorkspace();
  const { toast } = useToast();
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [create, setCreate] = useState(false);
  const [edit, setEdit] = useState<Schedule | undefined>();
  const [del, setDel] = useState<Schedule | undefined>();

  const load = useCallback(() => {
    void api<{ schedules: Schedule[] }>("/api/schedules").then(({ schedules: list }) => setSchedules(list)).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const runNow = async (s: Schedule) => {
    try {
      const { id } = await api<{ id: string }>(`/api/schedules/${s.id}/run`, "POST");
      // A full page load picks the new run up from the server's history.
      void id;
      window.location.assign(`/agents/${s.agentId}`);
    } catch (error) {
      toast({ title: "Could not start the schedule", description: (error as Error).message, kind: "error" });
    }
  };
  const toggle = async (s: Schedule) => {
    try {
      await api(`/api/schedules/${s.id}`, "PATCH", { enabled: !s.enabled });
      load();
    } catch (error) {
      toast({ title: "Could not change the schedule", description: (error as Error).message, kind: "error" });
    }
  };

  return (
    <>
      <PageHeader title="Schedules" subtitle={`${schedules.length} saved`} actions={<Button variant="primary" icon={Plus} onClick={() => setCreate(true)} disabled={!agents.length}>New schedule</Button>} />
      <PageBody>
        {schedules.length === 0 ? (
          <EmptyState icon={CalendarClock} title="No schedules yet" description={agents.length ? "Run an agent daily, weekly, on a cron, or once at a set time." : "Create an agent first."} action={agents.length ? <Button variant="primary" icon={Plus} onClick={() => setCreate(true)}>New schedule</Button> : <Button onClick={() => navigate("/agents")}>Go to agents</Button>} />
        ) : (
          <div className="space-y-3">
            {schedules.map((s) => (
              <div key={s.id} className="rounded-xl border border-border bg-surface p-4 shadow-xs">
                <div className="flex flex-wrap items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-text"><Clock size={17} strokeWidth={1.75} aria-hidden /></span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate text-[14px] font-semibold tracking-tight">{s.name}</h3>
                      <Badge tone={s.enabled ? "accent" : "neutral"}>{s.enabled ? "Active" : "Paused"}</Badge>
                    </div>
                    <p className="mt-1 break-words text-[13px] text-muted">{s.task}</p>
                    <p className="mt-2 text-xs text-subtle">
                      {describeTiming(s.timing)} · {s.timing.timezone} · next {s.enabled && s.nextRunAt ? new Date(s.nextRunAt).toLocaleString() : "—"}
                      {s.lastRunAt ? ` · last ${timeAgo(Date.parse(s.lastRunAt))}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Switch label={`${s.name} enabled`} checked={s.enabled} onChange={() => toggle(s)} />
                    <Button size="sm" icon={Play} onClick={() => runNow(s)}>Run now</Button>
                    <DropdownMenu align="end" items={[{ label: "Edit", icon: Pencil, onSelect: () => setEdit(s) }, { type: "separator" }, { label: "Delete schedule", icon: Trash2, danger: true, onSelect: () => setDel(s) }]}>
                      <IconButton icon={MoreHorizontal} label="Schedule options" />
                    </DropdownMenu>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </PageBody>
      {create && <ScheduleDialog open onClose={() => setCreate(false)} onSaved={load} />}
      {edit && <ScheduleDialog open initial={edit} onClose={() => setEdit(undefined)} onSaved={load} />}
      <ConfirmDialog open={!!del} onClose={() => setDel(undefined)} title="Delete schedule?" description="Its stored settings and API key are removed. Runs it already made stay in the activity log." confirmLabel="Delete schedule" danger
        onConfirm={() => { const s = del; setDel(undefined); if (!s) return; void api(`/api/schedules/${s.id}`, "DELETE").then(load).catch(() => {}); }} />
    </>
  );
}
