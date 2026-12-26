import { useEffect, useState, useSyncExternalStore } from "react";
import { ConfirmDialog, Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { Field, Textarea } from "@/components/ui/Controls";
import { approvals } from "@/lib/approvals";

export function ApprovalHost() {
  const item = useSyncExternalStore(approvals.subscribe, approvals.current);
  const [text, setText] = useState("");
  useEffect(() => { setText(""); }, [item]);
  if (item?.question) {
    const send = () => { if (!text.trim()) return; approvals.settle(item, true); item.reply?.(text.trim()); };
    return (
      <Dialog
        open
        onClose={() => approvals.settle(item, false)}
        title={item.title}
        description={item.description}
        footer={<><Button variant="ghost" onClick={() => approvals.settle(item, false)}>Skip</Button><Button variant="primary" disabled={!text.trim()} onClick={send}>Send answer</Button></>}
      >
        <Field label="Your answer">
          <Textarea data-autofocus value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && send()} placeholder="Type the answer the run is waiting for" />
        </Field>
      </Dialog>
    );
  }
  if (item?.reply) return null;
  return (
    <ConfirmDialog
      open={!!item}
      // Confirming also closes the dialog; the second call is ignored because the question is already settled.
      onClose={() => item && approvals.settle(item, false)}
      onConfirm={() => item && approvals.settle(item, true)}
      title={item?.title ?? ""}
      description={item?.description ?? ""}
      confirmLabel="Allow"
    />
  );
}
