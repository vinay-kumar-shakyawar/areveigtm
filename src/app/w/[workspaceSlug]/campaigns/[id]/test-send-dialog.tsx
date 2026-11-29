"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export interface EmailSenderOption {
  id: string;
  displayName: string;
  provider: string;
  emailAddress: string | null;
  verificationState: string | null;
}
export interface TestPerson {
  campaignLeadId: string;
  name: string;
  company: string | null;
  senderAccountId: string | null;
}
/** What the dialog is testing: a review-queue draft, or a sequence step (saved or with unsaved template text). */
export type TestSendTarget =
  | { kind: "message"; messageId: string; label: string }
  | {
      kind: "step";
      stepIndex: number;
      aiEnabled: boolean;
      subject: string | null;
      body: string | null;
      dirty: boolean;
    };

const SAMPLE = "__sample__";

export function TestSendDialog({
  slug,
  campaignId,
  target,
  defaultTo,
  senders,
  people,
  onOpenChange,
}: {
  slug: string;
  campaignId: string;
  target: TestSendTarget | null;
  defaultTo: string;
  senders: EmailSenderOption[];
  people: TestPerson[];
  onOpenChange: (open: boolean) => void;
}) {
  // Keyed on the target so every opening starts with fresh form state.
  const key = target
    ? target.kind === "message"
      ? `m:${target.messageId}`
      : `s:${target.stepIndex}:${target.dirty}`
    : "closed";
  return (
    <Dialog open={Boolean(target)} onOpenChange={onOpenChange}>
      <DialogContent>
        {target && (
          <TestSendForm
            key={key}
            slug={slug}
            campaignId={campaignId}
            target={target}
            defaultTo={defaultTo}
            senders={senders}
            people={people}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function TestSendForm({
  slug,
  campaignId,
  target,
  defaultTo,
  senders,
  people,
  onClose,
}: {
  slug: string;
  campaignId: string;
  target: TestSendTarget;
  defaultTo: string;
  senders: EmailSenderOption[];
  people: TestPerson[];
  onClose: () => void;
}) {
  const step = target.kind === "step" ? target : null;
  const needsPerson = Boolean(step?.aiEnabled);
  const blockedUnsaved = Boolean(step?.aiEnabled && step.dirty);
  const initialPerson = needsPerson
    ? (people[0]?.campaignLeadId ?? "")
    : SAMPLE;
  const initialSender = (() => {
    const chosen = people.find((p) => p.campaignLeadId === initialPerson);
    return chosen?.senderAccountId &&
      senders.some((s) => s.id === chosen.senderAccountId)
      ? chosen.senderAccountId
      : (senders[0]?.id ?? "");
  })();
  const [to, setTo] = useState(defaultTo);
  const [senderId, setSenderId] = useState<string>(initialSender);
  const [personId, setPersonId] = useState<string>(initialPerson);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{
    to: string;
    from: string;
    provider: string;
    subject: string;
    renderedFor: string;
  } | null>(null);

  async function submit() {
    setBusy(true);
    try {
      const common = { to, senderAccountId: senderId || null };
      let body: Record<string, unknown>;
      if (target.kind === "message")
        body = { source: "message", messageId: target.messageId, ...common };
      else if (target.aiEnabled)
        body = {
          source: "step",
          campaignLeadId: personId,
          stepIndex: target.stepIndex,
          ...common,
        };
      else
        body = {
          source: "template",
          subject: target.subject || null,
          body: target.body ?? "",
          stepIndex: target.stepIndex,
          campaignLeadId: personId === SAMPLE ? null : personId,
          ...common,
        };
      const res = await fetch(
        `/api/v1/w/${slug}/campaigns/${campaignId}/test-email`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message ?? "Test send failed");
      setResult(data.result);
      toast.success(`Test email accepted by ${data.result.provider}`);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const sender = senders.find((s) => s.id === senderId);
  const canSend =
    Boolean(to) &&
    Boolean(senderId) &&
    !blockedUnsaved &&
    (!needsPerson || Boolean(personId)) &&
    (target.kind !== "step" ||
      target.aiEnabled ||
      Boolean(target.body?.trim()));

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {target.kind === "message"
            ? `Send test: draft for ${target.label}`
            : `Send test: step ${target.stepIndex + 1}`}
        </DialogTitle>
        <DialogDescription>
          Sends one real email through the same sender and provider the campaign
          uses, to a workspace member. The campaign itself is not touched:
          nothing is marked sent and no limits are consumed.
        </DialogDescription>
      </DialogHeader>

      {senders.length === 0 ? (
        <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          No connected email sender. Add one under{" "}
          <a className="underline" href={`/w/${slug}/integrations/senders`}>
            Integrations → Sending accounts
          </a>{" "}
          first.
        </p>
      ) : result ? (
        <div className="space-y-1 rounded-md bg-muted/50 p-3 text-sm">
          <div>
            Sent to <span className="font-medium">{result.to}</span> from{" "}
            {result.from} via {result.provider}.
          </div>
          <div className="text-muted-foreground">Subject: {result.subject}</div>
          <div className="text-muted-foreground">
            Rendered for {result.renderedFor}. Check spam if it does not arrive
            within a minute.
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="test-send-to">Send to (workspace member)</Label>
            <Input
              id="test-send-to"
              type="email"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="test-send-sender">From</Label>
            <select
              id="test-send-sender"
              value={senderId}
              onChange={(e) => setSenderId(e.target.value)}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm"
            >
              {senders.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.emailAddress ?? s.displayName} · {s.provider}
                </option>
              ))}
            </select>
            {sender && sender.verificationState !== "verified" && (
              <p className="text-xs text-amber-700">
                This sender&apos;s domain is not verified yet; deliverability
                may suffer. Run the domain check under Sending accounts.
              </p>
            )}
          </div>
          {step && (
            <div className="space-y-1">
              <Label htmlFor="test-send-person">Personalise for</Label>
              <select
                id="test-send-person"
                value={personId}
                onChange={(e) => setPersonId(e.target.value)}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm"
              >
                {!needsPerson && (
                  <option value={SAMPLE}>
                    Sample person (Alex Example, Example Co)
                  </option>
                )}
                {people.map((p) => (
                  <option key={p.campaignLeadId} value={p.campaignLeadId}>
                    {p.name}
                    {p.company ? ` · ${p.company}` : ""}
                  </option>
                ))}
              </select>
              {needsPerson && people.length === 0 && (
                <p className="text-xs text-amber-700">
                  AI-written steps are grounded in a real person&apos;s research
                  and signals. Add at least one lead to the campaign, or switch
                  this step to fixed text to test it with sample data.
                </p>
              )}
              {blockedUnsaved && (
                <p className="text-xs text-amber-700">
                  Save the sequence first: AI steps are generated from the saved
                  step settings.
                </p>
              )}
              {needsPerson && people.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  Generates a fresh AI draft for this person using the saved
                  step settings. It is kept as a draft and never sent to them.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          {result ? "Close" : "Cancel"}
        </Button>
        {!result && senders.length > 0 && (
          <Button disabled={busy || !canSend} onClick={submit}>
            <Send className="size-4" /> {busy ? "Sending…" : "Send test"}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
