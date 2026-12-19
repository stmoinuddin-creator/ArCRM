import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary } from './handoff'
import { notifyOwnerOnWhatsApp, type OwnerAlertReason } from '@/lib/alerts/owner-alert'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import { engineSendText } from '@/lib/flows/meta-send'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { AiError } from './types'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
}

/**
 * Sent when the AI hands the chat to the team without writing anything itself
 * (the system prompt tells models to answer a handoff with the bare marker).
 * Without it the customer would get no reply at all.
 */
export const DEFAULT_HANDOFF_REPLY =
  "Sure 🙏 I've passed your request to our team. Someone will message you here shortly. (Aapki request hamari team ko bhej di gayi hai, jaldi hi yahin reply milega.)"

/** Sent when the AI provider failed (bad key, rate limit, timeout) so the customer is not left hanging. */
export const DEFAULT_ERROR_REPLY =
  "Thanks for your message 🙏 Our team has been notified and will reply here shortly. (Aapka message hamari team ko mil gaya hai, jaldi hi reply milega.)"

/**
 * The customer wrote and the AI is NOT going to answer. Unless a human is
 * already assigned to the thread (they own it), alert the owner on WhatsApp.
 * Never throws.
 */
async function alertUnanswered(
  db: ReturnType<typeof supabaseAdmin>,
  args: DispatchArgs,
  reason: OwnerAlertReason,
): Promise<void> {
  try {
    const { data: conv } = await db
      .from('conversations')
      .select('assigned_agent_id')
      .eq('id', args.conversationId)
      .maybeSingle()
    if ((conv as { assigned_agent_id?: string | null } | null)?.assigned_agent_id) return
    await notifyOwnerOnWhatsApp(db, {
      accountId: args.accountId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      reason,
    })
  } catch (err) {
    console.error('[ai auto-reply] owner alert failed:', err)
  }
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) {
      await alertUnanswered(db, args, 'ai_off')
      return
    }

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread
    if (conv.ai_autoreply_disabled) {
      // handed off / turned off here: the customer is still waiting
      await alertUnanswered(db, args, 'ai_quiet')
      return
    }
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      await alertUnanswered(db, args, 'ai_quiet')
      return
    }

    const messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0) return

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Ground the reply in the account's knowledge base (best-effort).
    const knowledge = await retrieveKnowledge(
      db,
      accountId,
      config,
      latestUserMessage(messages),
    )

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
    })

    const { text, handoff, usage } = await generateReply({
      config,
      systemPrompt,
      messages,
    })

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    if (handoff || !text) {
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      })
      const update: Record<string, unknown> = {
        ai_autoreply_disabled: true,
        ai_handoff_summary: summary,
      }
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId && !conv.assigned_agent_id) {
        update.assigned_agent_id = config.handoffAgentId
      }
      await db.from('conversations').update(update).eq('id', conversationId)
      // Always tell the customer something: whatever partial reply the model
      // wrote before the marker, otherwise the default reassurance.
      try {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: text || DEFAULT_HANDOFF_REPLY,
          aiGenerated: true,
        })
      } catch (err) {
        console.error('[ai auto-reply] handoff reassurance failed:', err)
      }
      await notifyOwnerOnWhatsApp(db, {
        accountId,
        conversationId,
        contactId,
        reason: 'ai_handoff',
      })
      return
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) return // lost the per-conversation cap race

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    })
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
    // The AI could not answer (bad key, provider limit, timeout…): the
    // customer is waiting, so tell the owner.
    try {
      const adminDb = supabaseAdmin()
      if (err instanceof AiError) {
        // Connect the customer to the team: pause the bot on this thread,
        // leave a note, and tell the customer someone will reply.
        const { data: conv } = await adminDb
          .from('conversations')
          .select('assigned_agent_id')
          .eq('id', args.conversationId)
          .maybeSingle()
        if (!(conv as { assigned_agent_id?: string | null } | null)?.assigned_agent_id) {
          await adminDb
            .from('conversations')
            .update({
              ai_autoreply_disabled: true,
              ai_handoff_summary: `AI agent could not reply (${err.message}). Check the AI key and limits in AI Agents.`,
            })
            .eq('id', args.conversationId)
          await engineSendText({
            accountId: args.accountId,
            userId: args.configOwnerUserId,
            conversationId: args.conversationId,
            contactId: args.contactId,
            text: DEFAULT_ERROR_REPLY,
            aiGenerated: true,
          })
        }
      }
      await alertUnanswered(adminDb, args, 'ai_error')
    } catch {
      /* alerts never break message handling */
    }
  }
}
