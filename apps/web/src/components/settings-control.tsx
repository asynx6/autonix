/** Settings > Control: the audit log, the secret vault, and a stop-all button. */
import { useCallback, useEffect, useState } from "react";
import { Plus, ShieldAlert, Trash2 } from "lucide-react";
import { Field, Input } from "@/components/ui/Controls";
import { Button, IconButton } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/Dialog";
import { useToast } from "@/components/ui/Toast";
import { api } from "@/lib/api";
import { timeAgo } from "@/lib/format";

interface Entry { id: string; action: string; detail: string; runId: string | null; createdAt: string }
interface Secret { name: string; createdAt: string; updatedAt: string }

export function ControlSettings() {
  const { toast } = useToast();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);

  const load = useCallback(() => {
    void api<{ entries: Entry[] }>("/api/audit?limit=100").then((r) => setEntries(r.entries)).catch(() => {});
    void api<{ secrets: Secret[] }>("/api/vault").then((r) => setSecrets(r.secrets)).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const addSecret = async () => {
    if (!name.trim() || !value) return;
    try {
      await api(`/api/vault/${encodeURIComponent(name.trim())}`, "PUT", { value });
      setName("");
      setValue("");
      toast({ title: "Secret saved", description: "Its value is never shown again." });
      load();
    } catch (error) {
      toast({ title: "Could not save the secret", description: (error as Error).message, kind: "error" });
    }
  };

  const stopAll = async () => {
    setStopping(true);
    try {
      const result = await api<{ stopped: number }>("/api/runs/stop-all", "POST");
      toast({ title: result.stopped ? `Stopped ${result.stopped} run${result.stopped === 1 ? "" : "s"}` : "Nothing was running" });
      load();
    } catch (error) {
      toast({ title: "Could not stop the runs", description: (error as Error).message, kind: "error" });
    } finally {
      setStopping(false);
    }
  };

  return (
    <>
      <section className="mb-8">
        <h3 className="text-[13px] font-semibold">Emergency stop</h3>
        <p className="mt-0.5 text-[13px] text-muted">Stops every agent run of this account that is going right now.</p>
        <div className="mt-3">
          <Button variant="danger" icon={ShieldAlert} loading={stopping} onClick={() => void stopAll()}>Stop all agents</Button>
        </div>
      </section>

      <section className="mb-8">
        <h3 className="text-[13px] font-semibold">Secret vault</h3>
        <p className="mt-0.5 text-[13px] text-muted">Store a value once here; it is encrypted, never sent back to the browser, and never written to the audit log.</p>
        <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <Field label="Name"><Input aria-label="Secret name" value={name} onChange={(e) => setName(e.target.value)} placeholder="STRIPE_KEY" /></Field>
          <Field label="Value"><Input aria-label="Secret value" type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="••••••" /></Field>
          <Button icon={Plus} disabled={!name.trim() || !value} onClick={() => void addSecret()}>Save</Button>
        </div>
        {secrets.length > 0 && (
          <ul className="mt-3 divide-y divide-border rounded-xl border border-border bg-surface text-[13px]">
            {secrets.map((s) => (
              <li key={s.name} className="flex items-center gap-3 px-4 py-2.5">
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{s.name}</span>
                <span className="text-xs text-subtle">{timeAgo(Date.parse(s.updatedAt))}</span>
                <IconButton icon={Trash2} label={`Delete ${s.name}`} size="sm" onClick={() => setRemoving(s.name)} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h3 className="text-[13px] font-semibold">Audit log</h3>
        <p className="mt-0.5 text-[13px] text-muted">Every action an agent or you took on this account, newest first.</p>
        {entries.length === 0 ? (
          <p className="mt-3 text-[13px] text-muted">Nothing yet.</p>
        ) : (
          <ul className="mt-3 divide-y divide-border rounded-xl border border-border bg-surface text-[13px]">
            {entries.map((e) => (
              <li key={e.id} className="flex flex-wrap items-baseline gap-x-2 px-4 py-2">
                <span className="font-mono text-xs text-accent-text">{e.action}</span>
                <span className="min-w-0 flex-1 truncate text-muted">{e.detail}</span>
                <span className="text-xs text-subtle">{timeAgo(Date.parse(e.createdAt))}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ConfirmDialog open={!!removing} onClose={() => setRemoving(null)} title="Delete this secret?" description="Agents will no longer be able to read it." confirmLabel="Delete secret" danger
        onConfirm={() => { const name = removing; setRemoving(null); if (name) void api(`/api/vault/${encodeURIComponent(name)}`, "DELETE").then(() => { toast({ title: "Secret deleted" }); load(); }).catch(() => {}); }} />
    </>
  );
}
