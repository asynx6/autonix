/** Settings > Integrations: chat bots for notifications and approvals, GitHub, API tokens and triggers. */
import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, Plus, Trash2, Webhook } from "lucide-react";
import { Badge, Field, Input, Switch } from "@/components/ui/Controls";
import { Button, IconButton } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/Dialog";
import { useToast } from "@/components/ui/Toast";
import { api } from "@/lib/api";
import { useSettings } from "@/lib/settings";
import { useWorkspace, runRequest } from "@/lib/workspace";

interface Integration { kind: "discord" | "telegram" | "github"; fields: Record<string, string>; linkedChat: string | null }
interface Token { id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null }
interface Trigger {
  id: string; kind: "webhook" | "file"; name: string; path: string | null; agentId: string; agentName: string;
  task: string; enabled: boolean; lastTriggeredAt: string | null;
}

const KINDS = [
  { kind: "telegram", label: "Telegram", fields: [{ key: "botToken", label: "Bot token", secret: true }, { key: "chatId", label: "Chat ID" }], hint: "Create a bot with @BotFather, then send it /start and read your chat id from getUpdates." },
  { kind: "discord", label: "Discord", fields: [{ key: "webhookUrl", label: "Channel webhook URL", secret: true }, { key: "botToken", label: "Bot token (for answering approvals)", secret: true }], hint: "Channel settings > Integrations > Webhooks gives the URL. Replies in the linked channel can approve or deny." },
  { kind: "github", label: "GitHub", fields: [{ key: "token", label: "Personal access token", secret: true }, { key: "apiBase", label: "API base (optional)" }], hint: "Fine-grained token with issues and contents access. Merging and pushing to main always ask first." },
] as const;

export function IntegrationsSettings() {
  const { agents } = useWorkspace();
  const { settings } = useSettings();
  const { toast } = useToast();
  const [list, setList] = useState<Integration[]>([]);
  const [tokens, setTokens] = useState<Token[]>([]);
  const [triggers, setTriggers] = useState<Trigger[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [tokenName, setTokenName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ id: string; secret: string; url: string } | null>(null);
  const [removing, setRemoving] = useState<Trigger | null>(null);

  const load = useCallback(() => {
    void api<{ integrations: Integration[] }>("/api/integrations").then((r) => setList(r.integrations)).catch(() => {});
    void api<{ tokens: Token[] }>("/api/tokens").then((r) => setTokens(r.tokens)).catch(() => {});
    void api<{ triggers: Trigger[] }>("/api/triggers").then((r) => setTriggers(r.triggers)).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const current = (kind: string) => list.find((i) => i.kind === kind);
  const save = async (kind: string, config: Record<string, string>, linkedChat: string | null) => {
    try {
      await api(`/api/integrations/${kind}`, "PUT", { config, linkedChat });
      toast({ title: "Saved" });
      load();
    } catch (error) {
      toast({ title: "Could not save", description: (error as Error).message, kind: "error" });
    }
  };

  const createToken = async () => {
    try {
      const created = await api<Token & { token: string }>("/api/tokens", "POST", { name: tokenName || "API token" });
      setFresh(created.token);
      setTokenName("");
      load();
    } catch (error) {
      toast({ title: "Could not create the token", description: (error as Error).message, kind: "error" });
    }
  };

  const createTrigger = async (kind: "webhook" | "file") => {
    const agent = agents[0];
    if (!agent) { toast({ title: "Create an agent first", kind: "error" }); return; }
    try {
      const task = kind === "webhook" ? "Handle the webhook payload" : "Review the file that changed";
      const created = await api<Trigger & { secret?: string; url?: string }>("/api/triggers", "POST", {
        kind, name: kind === "webhook" ? "Webhook" : "File change", path: kind === "file" ? "notes.md" : undefined,
        agentId: agent.id, task, allow: { fileRead: true, fileWrite: false, network: false, terminal: false },
        request: runRequest(agent, task, settings, agents),
      });
      if (created.secret && created.url) setSecret({ id: created.id, secret: created.secret, url: created.url });
      toast({ title: "Trigger created" });
      load();
    } catch (error) {
      toast({ title: "Could not create the trigger", description: (error as Error).message, kind: "error" });
    }
  };

  const toggle = async (t: Trigger) => {
    try {
      const updated = await api<Trigger & { secret?: string; url?: string }>(`/api/triggers/${t.id}`, "PATCH", { enabled: !t.enabled });
      if (updated.secret && updated.url) setSecret({ id: t.id, secret: updated.secret, url: updated.url });
      load();
    } catch { /* the list stays as it was */ }
  };

  return (
    <>
      <p className="mb-4 text-[13px] text-muted">Send results to a chat, answer approvals from it, let agents use GitHub, and start runs from a webhook, a file change, or another program with an API token. Every secret is encrypted on your server and never shown again.</p>

      <section className="mb-8 space-y-3">
        <h3 className="text-[13px] font-semibold">Chat and GitHub</h3>
        {KINDS.map(({ kind, label, fields, hint }) => {
          const saved = current(kind);
          const values = drafts[kind] ?? saved?.fields ?? {};
          const set = (key: string, value: string) => setDrafts((d) => ({ ...d, [kind]: { ...values, [key]: value } }));
          return (
            <div key={kind} className="rounded-xl border border-border bg-surface p-4">
              <div className="mb-2 flex items-center gap-2">
                <span className="text-[13px] font-medium">{label}</span>
                {saved ? <Badge tone="success">Connected</Badge> : <Badge>Not set up</Badge>}
              </div>
              <p className="mb-3 text-xs text-muted">{hint}</p>
              <div className="grid gap-3 sm:grid-cols-2">
                {fields.map((f) => (
                  <Field key={f.key} label={f.label}>
                    <Input type={"secret" in f && f.secret ? "password" : "text"} autoComplete="off" aria-label={`${label} ${f.label}`} value={values[f.key] ?? ""} onChange={(e) => set(f.key, e.target.value)} placeholder={saved && "secret" in f && f.secret ? "stored — type to replace" : ""} />
                  </Field>
                ))}
                {kind !== "github" && (
                  <Field label="Linked chat (approvals from here)">
                    <Input aria-label={`${label} linked chat`} value={drafts[`${kind}:chat`]?.["x"] ?? saved?.linkedChat ?? ""} onChange={(e) => setDrafts((d) => ({ ...d, [`${kind}:chat`]: { x: e.target.value } }))} placeholder="Telegram chat id or Discord channel id" />
                  </Field>
                )}
              </div>
              <div className="mt-3 flex gap-2">
                <Button variant="primary" onClick={() => save(kind, values, kind === "github" ? null : (drafts[`${kind}:chat`]?.["x"] ?? saved?.linkedChat ?? null))}>{saved ? "Save changes" : "Connect"}</Button>
                {saved && kind !== "github" && (
                  <Button onClick={() => void api(`/api/integrations/${kind}/test`, "POST").then(() => toast({ title: "Test message sent" })).catch((e: Error) => toast({ title: "Test failed", description: e.message, kind: "error" }))}>Send test</Button>
                )}
                {saved && <Button variant="ghost" onClick={() => void api(`/api/integrations/${kind}`, "DELETE").then(load)}>Disconnect</Button>}
              </div>
            </div>
          );
        })}
      </section>

      <section className="mb-8 space-y-3">
        <h3 className="text-[13px] font-semibold">API tokens</h3>
        <p className="text-xs text-muted">A token acts as your account from scripts: <code>curl -H &quot;Authorization: Bearer ax_…&quot; -H &quot;x-requested-with: asynxchat&quot; …</code>. Revoking it stops it at once.</p>
        <div className="flex gap-2">
          <Input aria-label="Token name" value={tokenName} onChange={(e) => setTokenName(e.target.value)} placeholder="e.g. CI script" />
          <Button icon={KeyRound} onClick={createToken}>Create token</Button>
        </div>
        {fresh && (
          <div className="rounded-lg border border-accent/40 bg-surface-2 p-3">
            <p className="mb-1 text-xs text-muted">Copy this token now. It is not shown again.</p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate font-mono text-[12px]">{fresh}</code>
              <IconButton icon={Copy} label="Copy token" onClick={() => void navigator.clipboard?.writeText(fresh)} />
              <Button size="sm" variant="ghost" onClick={() => setFresh(null)}>Done</Button>
            </div>
          </div>
        )}
        <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
          {tokens.map((t) => (
            <li key={t.id} className="flex items-center gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1"><p className="text-[13px] font-medium">{t.name || "API token"}</p><p className="text-xs text-subtle"><code>{t.prefix}…</code> · created {new Date(t.createdAt).toLocaleDateString()}{t.lastUsedAt ? ` · last used ${new Date(t.lastUsedAt).toLocaleDateString()}` : " · never used"}</p></div>
              <IconButton icon={Trash2} label="Revoke token" onClick={() => void api(`/api/tokens/${t.id}`, "DELETE").then(load)} />
            </li>
          ))}
          {tokens.length === 0 && <li className="px-4 py-3 text-xs text-subtle">No tokens yet.</li>}
        </ul>
      </section>

      <section className="space-y-3">
        <h3 className="text-[13px] font-semibold">Triggers</h3>
        <p className="text-xs text-muted">A webhook needs its signature (<code>x-autonix-signature: sha256=…</code>) and is rate limited. A file trigger runs after a workspace file changes. Both never ask for approval: only the permissions allowed here are used.</p>
        <div className="flex gap-2">
          <Button icon={Webhook} onClick={() => createTrigger("webhook")}>New webhook</Button>
          <Button icon={Plus} onClick={() => createTrigger("file")}>New file trigger</Button>
        </div>
        {secret && (
          <div className="rounded-lg border border-accent/40 bg-surface-2 p-3 text-[12px]">
            <p className="mb-1 text-muted">Shown once. Send it as the signature: <code>sha256=hmac(body, secret)</code>.</p>
            <code className="block break-all font-mono">{secret.secret}</code>
            <code className="mt-1 block break-all font-mono text-muted">POST {typeof window !== "undefined" ? window.location.origin : ""}{secret.url}</code>
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => setSecret(null)}>Done</Button>
          </div>
        )}
        <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
          {triggers.map((t) => (
            <li key={t.id} className="flex items-center gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium">{t.name || t.kind} <Badge>{t.kind}</Badge></p>
                <p className="text-xs text-subtle">{t.agentName} · {t.kind === "webhook" ? "POST when signed" : `when ${t.path} changes`}{t.lastTriggeredAt ? ` · last ${new Date(t.lastTriggeredAt).toLocaleString()}` : ""}</p>
              </div>
              <Switch label={`Enable ${t.name || t.kind}`} checked={t.enabled} onChange={() => toggle(t)} />
              <IconButton icon={Trash2} label="Delete trigger" onClick={() => setRemoving(t)} />
            </li>
          ))}
          {triggers.length === 0 && <li className="px-4 py-3 text-xs text-subtle">No triggers yet.</li>}
        </ul>
      </section>

      <ConfirmDialog open={!!removing} onClose={() => setRemoving(null)} title="Delete trigger?" description="Its webhook URL or file watch stops working at once." confirmLabel="Delete trigger" danger
        onConfirm={() => { const t = removing; setRemoving(null); if (t) void api(`/api/triggers/${t.id}`, "DELETE").then(load); }} />
    </>
  );
}
