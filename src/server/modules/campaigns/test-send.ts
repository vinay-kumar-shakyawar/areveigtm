import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/server/db/client";
import { requirePermission, type Ctx } from "@/server/auth/context";
import { ApiError } from "@/server/api/errors";
import { audit, recordActivity } from "@/server/modules/audit/service";
import { normalizeEmail } from "@/lib/normalize";
import { renderTemplate } from "@/server/modules/sequences/schemas";
import { previewMessage } from "@/server/modules/messaging/service";
import { providerForSender } from "@/server/modules/senders/service";
import { unsubscribeFooter } from "@/server/modules/channels/email";
import { toApiError } from "@/server/providers/registry";

/**
 * Campaign test sends: one real email, through the same sender and provider a
 * campaign would use, delivered to a workspace member instead of a prospect.
 * Nothing about the campaign changes: no StepRun, no message status change,
 * no `message.sent` activity, no daily-limit consumption.
 *
 * Three sources:
 *  - `message`  : an existing draft from the Review queue, exactly as written.
 *  - `step`     : a saved sequence step rendered for one enrolled person
 *                 (AI-written steps need a real person to ground the draft).
 *  - `template` : fixed subject/body text (saved or not) rendered with an
 *                 enrolled person's details or a sample persona.
 */
const base = {
  to: z.string().email(),
  senderAccountId: z.string().uuid().nullable().optional(),
};
export const testSendInput = z.discriminatedUnion("source", [
  z.object({ source: z.literal("message"), messageId: z.string().uuid(), ...base }),
  z.object({ source: z.literal("step"), campaignLeadId: z.string().uuid(), stepIndex: z.number().int().min(0).max(29), ...base }),
  z.object({ source: z.literal("template"), subject: z.string().max(200).nullable().optional(), body: z.string().min(1).max(8000), campaignLeadId: z.string().uuid().nullable().optional(), stepIndex: z.number().int().min(0).max(29).optional(), ...base }),
]);
export type TestSendInput = z.infer<typeof testSendInput>;

export const SAMPLE_PERSON = { firstName: "Alex", lastName: "Example", fullName: "Alex Example", company: "Example Co", title: "Head of Operations" } as const;

export interface TestSendResult {
  ok: true;
  providerMessageId: string;
  provider: string;
  from: string;
  to: string;
  subject: string;
  renderedFor: string;
  latencyMs: number;
}

export async function sendCampaignTestEmail(ctx: Ctx, campaignId: string, rawInput: TestSendInput): Promise<TestSendResult> {
  requirePermission(ctx, "campaigns.manage");
  const input = testSendInput.parse(rawInput);
  const campaign = await prisma.campaign.findFirst({ where: { id: campaignId, workspaceId: ctx.workspaceId } });
  if (!campaign) throw ApiError.notFound("campaign");

  const recipient = normalizeEmail(input.to);
  if (!recipient) throw ApiError.invalid("Recipient email is invalid");
  const members = await prisma.workspaceMember.findMany({ where: { workspaceId: ctx.workspaceId }, select: { user: { select: { email: true } } } });
  if (!members.some((m) => normalizeEmail(m.user.email) === recipient)) {
    throw ApiError.invalid("Test emails can only be sent to a workspace member's address. Prospects are reached by enrolling them in the campaign.");
  }

  // Content.
  let subject: string | null;
  let body: string;
  let renderedFor: string;
  let preferredSenderId: string | null = input.senderAccountId ?? null;
  let stepIndex: number | null = null;
  let messageId: string | null = null;

  if (input.source === "message") {
    const message = await prisma.message.findFirst({
      where: { id: input.messageId, workspaceId: ctx.workspaceId, direction: "outbound", campaignLead: { campaignId } },
      include: { lead: { include: { contact: { select: { fullName: true } } } }, stepRuns: { select: { stepIndex: true }, take: 1 } },
    });
    if (!message) throw ApiError.notFound("message");
    if (message.channel !== "email") throw ApiError.invalid("Only email drafts can be sent as a test email.");
    subject = message.subject;
    body = message.body;
    renderedFor = message.lead?.contact.fullName ?? "the enrolled person";
    preferredSenderId ??= message.senderAccountId;
    stepIndex = message.stepRuns[0]?.stepIndex ?? null;
    messageId = message.id;
  } else {
    const cl = input.campaignLeadId
      ? await prisma.campaignLead.findFirst({ where: { id: input.campaignLeadId, workspaceId: ctx.workspaceId, campaignId }, include: { lead: { include: { contact: true, account: { select: { name: true } } } }, senderAccount: { select: { id: true, displayName: true } } } })
      : null;
    if (input.campaignLeadId && !cl) throw ApiError.notFound("enrollment");
    preferredSenderId ??= cl?.senderAccountId ?? null;

    if (input.source === "step") {
      if (!cl) throw ApiError.notFound("enrollment");
      const step = (await prisma.sequenceStep.findFirst({ where: { sequenceId: cl.sequenceId, index: input.stepIndex } })) ?? null;
      if (!step) throw ApiError.invalid(`Step ${input.stepIndex + 1} does not exist in the sequence this person is enrolled in.`);
      if (step.kind !== "email") throw ApiError.invalid(`Step ${input.stepIndex + 1} is not an email step.`);
      // Same generator the scheduler uses; the draft is kept as a `draft` row for traceability and never dispatched.
      const draft = await previewMessage(ctx, cl.id, input.stepIndex);
      subject = draft.subject;
      body = draft.body;
      renderedFor = cl.lead.contact.fullName;
      stepIndex = input.stepIndex;
      messageId = draft.id;
    } else {
      const c = cl?.lead.contact;
      const sender = cl?.senderAccount ?? (preferredSenderId ? await prisma.senderAccount.findFirst({ where: { id: preferredSenderId, workspaceId: ctx.workspaceId }, select: { id: true, displayName: true } }) : null);
      const vars = c
        ? { firstName: c.firstName ?? c.fullName.split(" ")[0], lastName: c.lastName ?? "", fullName: c.fullName, company: cl?.lead.account?.name ?? c.companyNameRaw ?? "", title: c.title ?? "", senderFirstName: sender?.displayName?.split(" ")[0] ?? "" }
        : { ...SAMPLE_PERSON, senderFirstName: sender?.displayName?.split(" ")[0] ?? "" };
      subject = input.subject ? renderTemplate(input.subject, vars) : null;
      body = renderTemplate(input.body, vars);
      renderedFor = c ? c.fullName : `${SAMPLE_PERSON.fullName} (sample person)`;
      stepIndex = input.stepIndex ?? null;
    }
  }

  // Sender: explicit choice → the enrolment's / draft's sender → first connected email sender (the scheduler's default).
  const sender = preferredSenderId
    ? await prisma.senderAccount.findFirst({ where: { id: preferredSenderId, workspaceId: ctx.workspaceId, channel: "email" }, include: { mailbox: true } })
    : await prisma.senderAccount.findFirst({ where: { workspaceId: ctx.workspaceId, channel: "email", status: "connected" }, include: { mailbox: true }, orderBy: { createdAt: "asc" } });
  if (!sender?.mailbox) {
    throw new ApiError("not_configured", "No connected email sender. Add one under Integrations → Sending accounts; until then email steps become manual tasks instead of being sent.");
  }
  if (input.source === "template" && !input.campaignLeadId && sender.displayName && body && !body.includes(sender.displayName)) {
    // Mirror the scheduler, which appends the sender's name as the signature.
    body = `${body.trimEnd()}\n\n${sender.displayName}`;
  }
  const provider = await providerForSender(ctx.workspaceId, sender);
  if (!provider) throw new ApiError("not_configured", `The integration behind ${sender.mailbox.emailAddress} is disabled or missing. Check Integrations.`);

  const settings = await prisma.workspaceSettings.findUnique({ where: { workspaceId: ctx.workspaceId } });
  const footer = unsubscribeFooter(settings?.unsubscribeFooterEnabled !== false, "[unsubscribe link, unique per recipient]");
  const trailer = `\n\n[AREVEI GTM test send · campaign "${campaign.name}"${stepIndex !== null ? ` · step ${stepIndex + 1}` : ""} · rendered for ${renderedFor}]`;
  const text = `${body}${footer}${trailer}`;
  const fullSubject = `[Test] ${subject ?? "(no subject)"}`;
  const started = Date.now();
  try {
    const res = await provider.instance.send({
      from: { email: sender.mailbox.emailAddress, name: sender.mailbox.fromName ?? sender.displayName },
      to: { email: recipient },
      replyTo: sender.mailbox.replyTo ?? undefined,
      subject: fullSubject,
      text,
      headers: { "X-Arevei-Test": "1", "X-Arevei-Campaign": campaignId },
      idempotencyKey: `test:${campaignId}:${randomUUID()}`,
    });
    await recordActivity(ctx, { action: "campaign.test_sent", campaignId, senderAccountId: sender.id, channel: "email", metadata: { to: recipient, source: input.source, stepIndex, messageId, providerMessageId: res.providerMessageId, provider: provider.descriptor.id } });
    await audit(ctx, "campaign.test_sent", { type: "campaign", id: campaignId }, { to: recipient, source: input.source, stepIndex, messageId });
    return { ok: true, providerMessageId: res.providerMessageId, provider: provider.descriptor.id, from: sender.mailbox.emailAddress, to: recipient, subject: fullSubject, renderedFor, latencyMs: Date.now() - started };
  } catch (err) {
    await recordActivity(ctx, { action: "campaign.test_sent", outcome: "failed", campaignId, senderAccountId: sender.id, channel: "email", metadata: { to: recipient, source: input.source, stepIndex, messageId, error: (err as Error).message } });
    throw toApiError(err, provider.descriptor.id);
  }
}
