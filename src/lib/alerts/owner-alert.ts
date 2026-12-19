/**
 * WhatsApp alert to the business owner — "someone is trying to ask something".
 *
 * Fired when a customer asks for a human / team (flow handoff, AI handoff)
 * or when a customer writes and nobody is answering (AI switched off,
 * failed, or gone quiet after a handoff). The alert goes from the
 * business's own WhatsApp number to the owner's number(s). Numbers come from
 * either (or both) of:
 *   1. any CRM contact carrying the tag `owner_alert` (no server setting —
 *      add the owner as a contact and tag them), and
 *   2. the optional OWNER_ALERT_PHONES environment variable (comma-separated,
 *      with country code, e.g. "919560186579").
 * No numbers = feature off.
 *
 * Meta only allows free-form text to a number that wrote to the business in
 * the last 24 hours. If the text is refused, an approved template named in
 * OWNER_ALERT_TEMPLATE (default `oot_agent_alert_owner_v2`; body variables:
 * {{1}} customer, {{2}} phone) is sent instead. A per-conversation cool-down stops a waiting customer from
 * flooding the owner. Never throws: alerts must not break message handling.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

import { decrypt } from '@/lib/whatsapp/encryption'
import { sendTemplateMessage, sendTextMessage } from '@/lib/whatsapp/meta-api'
import { isValidE164, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils'

export type OwnerAlertReason =
  | 'flow_handoff' // customer used the menu to reach the team / flow handed off
  | 'ai_handoff' // AI could not answer or customer asked for a human
  | 'ai_off' // AI auto-reply is switched off, nobody is replying
  | 'ai_error' // AI tried to reply and failed
  | 'ai_quiet' // AI stopped replying in this chat (after handoff / cap)

const REASON_TEXT: Record<OwnerAlertReason, string> = {
  flow_handoff: 'wants to talk to the team (asked via the menu)',
  ai_handoff: 'asked something the AI agent could not answer, or asked for a human',
  ai_off: 'sent a message but the AI agent is switched off, so nobody is replying',
  ai_error: 'sent a message but the AI agent failed to reply (check the AI key or limits)',
  ai_quiet: 'is still waiting: the AI agent has stopped replying in this chat',
}

export const OWNER_ALERT_TAG = 'owner_alert'
/** Template tried when WhatsApp refuses free text (owner outside the 24 h window). */
export const DEFAULT_ALERT_TEMPLATE = 'oot_agent_alert_owner_v2'

export const ALERT_COOLDOWN_MS = 10 * 60 * 1000
const lastAlertAt = new Map<string, number>()

/** Digits-only, valid-length phone numbers from a comma/space separated list. */
export function parseAlertPhones(raw: string | undefined | null): string[] {
  if (!raw) return []
  const out = new Set<string>()
  for (const part of raw.split(/[,;\s]+/)) {
    const digits = part.replace(/\D/g, '')
    if (digits.length >= 8 && digits.length <= 15) out.add(digits)
  }
  return [...out]
}

export function buildAlertText(a: {
  name?: string | null
  phone: string
  reason: OwnerAlertReason
  lastMessage?: string | null
}): string {
  const who = a.name?.trim() ? `${a.name.trim()} (${a.phone})` : a.phone
  const lines = [
    '🔔 Someone is trying to ask something!',
    `👤 ${who} ${REASON_TEXT[a.reason]}.`,
  ]
  const last = a.lastMessage?.replace(/\s+/g, ' ').trim()
  if (last) lines.push(`💬 “${last.length > 160 ? `${last.slice(0, 159)}…` : last}”`)
  lines.push('Please open the CRM inbox and reply.')
  return lines.join('\n')
}

/** true = go ahead and alert (and the cool-down clock starts now). */
export function shouldSendAlert(key: string, now = Date.now()): boolean {
  const prev = lastAlertAt.get(key)
  if (prev !== undefined && now - prev < ALERT_COOLDOWN_MS) return false
  lastAlertAt.set(key, now)
  if (lastAlertAt.size > 2000) {
    for (const [k, t] of lastAlertAt) if (now - t > ALERT_COOLDOWN_MS) lastAlertAt.delete(k)
  }
  return true
}

export function resetAlertCooldownForTests() {
  lastAlertAt.clear()
}

/** Union of env numbers and tag numbers, digits only, de-duplicated. */
export function mergeAlertPhones(...lists: Array<string[] | string | undefined | null>): string[] {
  const out = new Set<string>()
  for (const l of lists) {
    const raw = Array.isArray(l) ? l.join(',') : l
    for (const p of parseAlertPhones(raw)) out.add(p)
  }
  return [...out]
}

/** Phones of every contact tagged `owner_alert` in this account. */
async function loadTaggedOwnerPhones(db: SupabaseClient, accountId: string): Promise<string[]> {
  const { data: tag } = await db
    .from('tags')
    .select('id')
    .eq('account_id', accountId)
    .ilike('name', OWNER_ALERT_TAG)
    .limit(1)
    .maybeSingle()
  const tagId = (tag as { id?: string } | null)?.id
  if (!tagId) return []
  const { data: links } = await db.from('contact_tags').select('contact_id').eq('tag_id', tagId)
  const ids = ((links ?? []) as Array<{ contact_id: string }>).map((l) => l.contact_id)
  if (ids.length === 0) return []
  const { data: contacts } = await db
    .from('contacts')
    .select('phone')
    .eq('account_id', accountId)
    .in('id', ids)
  return ((contacts ?? []) as Array<{ phone: string | null }>)
    .map((c) => c.phone ?? '')
    .filter(Boolean)
}

export async function notifyOwnerOnWhatsApp(
  db: SupabaseClient,
  args: {
    accountId: string
    conversationId: string
    contactId?: string | null
    reason: OwnerAlertReason
  },
): Promise<void> {
  try {
    if (!shouldSendAlert(args.conversationId)) return
    const owners = mergeAlertPhones(
      process.env.OWNER_ALERT_PHONES,
      await loadTaggedOwnerPhones(db, args.accountId),
    )
    if (owners.length === 0) return

    let contactId = args.contactId ?? null
    if (!contactId) {
      const { data: conv } = await db
        .from('conversations')
        .select('contact_id')
        .eq('id', args.conversationId)
        .maybeSingle()
      contactId = (conv as { contact_id?: string } | null)?.contact_id ?? null
    }
    if (!contactId) return

    const { data: contact } = await db
      .from('contacts')
      .select('name, phone')
      .eq('id', contactId)
      .eq('account_id', args.accountId)
      .maybeSingle()
    const c = contact as { name: string | null; phone: string | null } | null
    if (!c?.phone) return
    const customerDigits = c.phone.replace(/\D/g, '')
    // Never alert about the owner's own chat (they replying to an alert).
    if (owners.includes(customerDigits)) return

    const { data: last } = await db
      .from('messages')
      .select('content_text')
      .eq('conversation_id', args.conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    const { data: config } = await db
      .from('whatsapp_config')
      .select('phone_number_id, access_token')
      .eq('account_id', args.accountId)
      .maybeSingle()
    const cfg = config as { phone_number_id: string; access_token: string } | null
    if (!cfg) return
    const accessToken = decrypt(cfg.access_token)

    const customerPhone = c.phone.startsWith('+') ? c.phone : `+${customerDigits}`
    const text = buildAlertText({
      name: c.name,
      phone: customerPhone,
      reason: args.reason,
      lastMessage: (last as { content_text?: string | null } | null)?.content_text,
    })
    const templateName = process.env.OWNER_ALERT_TEMPLATE?.trim() || DEFAULT_ALERT_TEMPLATE

    for (const owner of owners) {
      const to = sanitizePhoneForMeta(owner)
      if (!isValidE164(to)) continue
      try {
        await sendTextMessage({ phoneNumberId: cfg.phone_number_id, accessToken, to, text })
      } catch (err) {
        if (!templateName) {
          console.warn('[owner-alert] text refused and no OWNER_ALERT_TEMPLATE set:', err instanceof Error ? err.message : err)
          continue
        }
        try {
          await sendTemplateMessage({
            phoneNumberId: cfg.phone_number_id,
            accessToken,
            to,
            templateName,
            language: process.env.OWNER_ALERT_TEMPLATE_LANG?.trim() || 'en_US',
            params: [c.name?.trim() || customerPhone, customerPhone],
          })
        } catch (err2) {
          console.warn('[owner-alert] template alert failed:', err2 instanceof Error ? err2.message : err2)
        }
      }
    }
  } catch (err) {
    console.error('[owner-alert] failed:', err)
  }
}
