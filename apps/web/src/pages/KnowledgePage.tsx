/** Knowledge: what agents have written down, with their sources, and skill proposals waiting for you. */
import { useCallback, useEffect, useState } from "react";
import { BookOpen, Check, ExternalLink, Sparkles, Trash2, X } from "lucide-react";
import { PageBody, PageHeader } from "@/components/layout/PageHeader";
import { Button, IconButton } from "@/components/ui/Button";
import { Badge, EmptyState, Select, Tabs } from "@/components/ui/Controls";
import { ConfirmDialog } from "@/components/ui/Dialog";
import { useToast } from "@/components/ui/Toast";
import { api } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { timeAgo } from "@/lib/format";

interface Note { id: string; agentId: string; title: string; body: string; sourceUrl: string | null; createdAt: string }
interface Proposal { id: string; agentId: string; name: string; description: string; body: string; status: "pending" | "accepted" | "rejected"; packId: string | null; createdAt: string }

export function KnowledgePage() {
  const { agents } = useWorkspace();
  const { toast } = useToast();
  const [tab, setTab] = useState<"notes" | "proposals">("notes");
  const [agentId, setAgentId] = useState("");
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Note | null>(null);

  const load = useCallback(() => {
    void api<{ notes: Note[] }>(`/api/knowledge${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ""}`).then((r) => setNotes(r.notes)).catch(() => setNotes([]));
    void api<{ proposals: Proposal[] }>("/api/knowledge/proposals").then((r) => setProposals(r.proposals)).catch(() => {});
  }, [agentId]);
  useEffect(load, [load]);

  const pending = proposals.filter((p) => p.status === "pending");
  const decide = async (p: Proposal, accept: boolean) => {
    try {
      await api(`/api/knowledge/proposals/${p.id}/${accept ? "accept" : "reject"}`, "POST");
      toast({ title: accept ? `"${p.name}" can be used now` : `"${p.name}" rejected`, description: accept ? "It is installed as a skill; type / in a chat to use it." : "Nothing was installed." });
      load();
    } catch (error) {
      toast({ title: "Could not update the proposal", description: (error as Error).message, kind: "error" });
    }
  };
  const remove = (n: Note) => void api(`/api/knowledge/${n.id}`, "DELETE").then(() => { load(); toast({ title: "Note deleted" }); }).catch(() => {});

  return (
    <>
      <PageHeader title="Knowledge" subtitle={`${notes?.length ?? 0} notes · ${pending.length} skill proposal${pending.length === 1 ? "" : "s"} waiting`} />
      <PageBody>
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <Tabs value={tab} onChange={setTab} options={[{ value: "notes", label: "Notes" }, { value: "proposals", label: `Proposals${pending.length ? ` (${pending.length})` : ""}` }]} />
          {tab === "notes" && (
            <Select aria-label="Filter by agent" className="w-52" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              <option value="">All agents</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          )}
        </div>

        {tab === "notes" && (notes === null ? null : notes.length === 0 ? (
          <EmptyState icon={BookOpen} title="No notes yet" description="When an agent uses remember, what it saves appears here with the source it came from." />
        ) : (
          <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
            {notes.map((n) => (
              <li key={n.id} className="px-4 py-3">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium">{n.title}</p>
                    <p className="mt-0.5 text-xs text-subtle">{agents.find((a) => a.id === n.agentId)?.name ?? n.agentId} · {timeAgo(Date.parse(n.createdAt))}{n.sourceUrl ? " · cited" : " · no source"}</p>
                    <button onClick={() => setOpen(open === n.id ? null : n.id)} className="mt-1 text-xs text-accent-text hover:underline">{open === n.id ? "Hide" : "Show note"}</button>
                    {open === n.id && <p className="mt-2 whitespace-pre-wrap text-[13px] text-muted">{n.body}</p>}
                    {n.sourceUrl && (
                      <a href={n.sourceUrl} target="_blank" rel="noreferrer" className="mt-1.5 inline-flex items-center gap-1 break-all text-xs text-accent-text hover:underline">
                        <ExternalLink size={12} aria-hidden />{n.sourceUrl.slice(0, 90)}
                      </a>
                    )}
                  </div>
                  <IconButton icon={Trash2} label="Delete note" size="sm" onClick={() => setRemoving(n)} />
                </div>
              </li>
            ))}
          </ul>
        ))}

        {tab === "proposals" && (proposals.length === 0 ? (
          <EmptyState icon={Sparkles} title="No skill proposals" description="An agent can propose a reusable procedure with propose_skill; it becomes a skill only after you accept it." />
        ) : (
          <ul className="space-y-3">
            {proposals.map((p) => (
              <li key={p.id} className="rounded-xl border border-border bg-surface p-4">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2 text-[13px] font-medium">{p.name}<Badge tone={p.status === "pending" ? "warning" : p.status === "accepted" ? "success" : "neutral"}>{p.status === "pending" ? "Waiting for you" : p.status === "accepted" ? "Installed" : "Rejected"}</Badge></p>
                    <p className="mt-0.5 text-xs text-muted">{p.description}</p>
                    <p className="mt-0.5 text-xs text-subtle">{agents.find((a) => a.id === p.agentId)?.name ?? p.agentId} · {timeAgo(Date.parse(p.createdAt))}{p.packId ? ` · pack ${p.packId}` : ""}</p>
                    <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-surface-2 p-2.5 font-mono text-[12px] text-muted">{p.body}</pre>
                  </div>
                  {p.status === "pending" && (
                    <div className="flex shrink-0 gap-2">
                      <Button size="sm" variant="primary" icon={Check} onClick={() => decide(p, true)}>Accept</Button>
                      <Button size="sm" variant="ghost" icon={X} onClick={() => decide(p, false)}>Reject</Button>
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ))}
      </PageBody>
      <ConfirmDialog open={!!removing} onClose={() => setRemoving(null)} title="Delete note?" description="The agent will no longer find this note." confirmLabel="Delete note" danger
        onConfirm={() => { const n = removing; setRemoving(null); if (n) remove(n); }} />
    </>
  );
}
