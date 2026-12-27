/** Usage: tokens, duration and success rate per agent, today's budget, and checkpoints to roll back to. */
import { useCallback, useEffect, useState } from "react";
import { BarChart3, RotateCcw, Trash2 } from "lucide-react";
import { PageBody, PageHeader } from "@/components/layout/PageHeader";
import { Button, IconButton } from "@/components/ui/Button";
import { Badge, EmptyState, Progress, Select } from "@/components/ui/Controls";
import { ConfirmDialog } from "@/components/ui/Dialog";
import { useToast } from "@/components/ui/Toast";
import { api } from "@/lib/api";
import { duration, timeAgo } from "@/lib/format";
import { useWorkspace } from "@/lib/workspace";
import { FILES_CHANGED } from "@/lib/events";

interface Usage {
  days: number;
  totals: { runs: number; input_tokens: number; output_tokens: number; ms: number; done: number };
  tokensUsedToday: number;
  maxDailyTokens: number;
  agents: { agentId: string; name: string; runs: number; inputTokens: number; outputTokens: number; ms: number }[];
}
interface Checkpoint {
  id: string; runId: string | null; label: string; files: number; bytes: number;
  diff: { added: string[]; changed: string[]; removed: string[] } | null; createdAt: string; rolledBackAt: string | null;
}

const n = (value: number) => (value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${(value / 1_000).toFixed(1)}k` : String(value));

export function UsagePage() {
  const { agents } = useWorkspace();
  const { toast } = useToast();
  const [days, setDays] = useState(30);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [rollback, setRollback] = useState<Checkpoint | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void api<Usage>(`/api/usage?days=${days}`).then(setUsage).catch(() => {});
    void api<{ checkpoints: Checkpoint[] }>("/api/checkpoints").then((r) => setCheckpoints(r.checkpoints)).catch(() => {});
  }, [days]);
  useEffect(load, [load]);

  const rollBack = async (cp: Checkpoint) => {
    setBusy(true);
    try {
      const result = await api<{ restored: string[]; removed: string[] }>(`/api/checkpoints/${cp.id}/rollback`, "POST");
      toast({ title: "Rolled back", description: `${result.restored.length} restored, ${result.removed.length} removed.` });
      window.dispatchEvent(new Event(FILES_CHANGED));
      load();
    } catch (error) {
      toast({ title: "Could not roll back", description: (error as Error).message, kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  const remove = (cp: Checkpoint) => void api(`/api/checkpoints/${cp.id}`, "DELETE").then(load).catch(() => {});
  const todayPct = usage && usage.maxDailyTokens > 0 ? Math.min(100, Math.round((usage.tokensUsedToday / usage.maxDailyTokens) * 100)) : 0;

  return (
    <>
      <PageHeader title="Usage" subtitle="Tokens, time and success per agent" actions={
        <Select aria-label="Period" className="w-32" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={7}>7 days</option><option value={30}>30 days</option><option value={90}>90 days</option>
        </Select>
      } />
      <PageBody>
        {usage && (
          <>
            <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat label="Runs" value={String(usage.totals.runs)} />
              <Stat label="Tokens" value={n(usage.totals.input_tokens + usage.totals.output_tokens)} />
              <Stat label="Agent time" value={duration(usage.totals.ms)} />
              <Stat label="Succeeded" value={usage.totals.runs ? `${Math.round((usage.totals.done / usage.totals.runs) * 100)}%` : "—"} />
            </div>
            <section className="mb-8 rounded-xl border border-border bg-surface p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-[13px] font-semibold">Today's token budget</h2>
                <span className="text-xs text-subtle">{n(usage.tokensUsedToday)} / {n(usage.maxDailyTokens)} tokens · {todayPct}%</span>
              </div>
              <Progress value={todayPct} tone={todayPct >= 90 ? "danger" : "accent"} className="mt-3" />
              <p className="mt-2 text-xs text-muted">New runs stop once the day's budget is used. Raise it in Settings &gt; Limits.</p>
            </section>

            <h2 className="mb-3 text-[13px] font-semibold">Per agent</h2>
            {usage.agents.length === 0 ? (
              <EmptyState icon={BarChart3} title="No runs yet" description="Start an agent run and its token use, time and success show up here." />
            ) : (
              <ul className="divide-y divide-border rounded-xl border border-border bg-surface text-[13px]">
                {usage.agents.map((a) => (
                  <li key={a.agentId} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
                    <span className="min-w-0 flex-1 truncate font-medium">{agents.find((x) => x.id === a.agentId)?.name ?? (a.name || a.agentId)}</span>
                    <span className="text-xs text-subtle">{a.runs} run{a.runs === 1 ? "" : "s"}</span>
                    <span className="font-mono text-xs text-muted">{n(a.inputTokens + a.outputTokens)} tokens</span>
                    <span className="font-mono text-xs text-muted">{duration(a.ms)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        <h2 className="mb-3 mt-8 text-[13px] font-semibold">Checkpoints</h2>
        <p className="mb-3 text-[13px] text-muted">A copy of the workspace is made before each agent run. Roll back to undo what a run changed.</p>
        {checkpoints.length === 0 ? (
          <p className="text-[13px] text-muted">No checkpoints yet.</p>
        ) : (
          <ul className="divide-y divide-border rounded-xl border border-border bg-surface text-[13px]">
            {checkpoints.map((cp) => {
              const changed = cp.diff ? cp.diff.added.length + cp.diff.changed.length + cp.diff.removed.length : null;
              return (
                <li key={cp.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                  <span className="min-w-0 flex-1 truncate">{cp.label || "Checkpoint"}</span>
                  {cp.rolledBackAt && <Badge tone="neutral">Rolled back</Badge>}
                  {changed !== null && changed > 0 && <Badge tone="warning">{changed} file{changed === 1 ? "" : "s"} changed</Badge>}
                  <span className="text-xs text-subtle">{cp.files} files · {timeAgo(Date.parse(cp.createdAt))}</span>
                  <Button size="sm" variant="ghost" icon={RotateCcw} onClick={() => setRollback(cp)}>Roll back</Button>
                  <IconButton icon={Trash2} label="Delete checkpoint" size="sm" onClick={() => remove(cp)} />
                </li>
              );
            })}
          </ul>
        )}
      </PageBody>
      <ConfirmDialog open={!!rollback} onClose={() => setRollback(null)} title="Roll the workspace back?" danger
        description="Files changed since this checkpoint are restored to the copy. Files the run added are removed." confirmLabel={busy ? "Rolling back…" : "Roll back"}
        onConfirm={() => { const cp = rollback; setRollback(null); if (cp) void rollBack(cp); }} />
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border bg-surface px-4 py-3 shadow-xs">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{value}</div>
    </div>
  );
}
