# Owner WhatsApp alerts and free AI providers

## AI providers (OpenAI, Groq, Gemini, Claude)

AI Agents → Setup. The provider list keeps two entries; the key decides the host:

| Provider box | Key starts with | Used host | Example model |
|---|---|---|---|
| OpenAI / Groq / Gemini | `sk-…` | OpenAI | `gpt-5.4-mini` |
| OpenAI / Groq / Gemini | `gsk_…` | Groq (free tier) | `llama-3.3-70b-versatile` |
| OpenAI / Groq / Gemini | `AIza…` | Google Gemini (free tier) | `gemini-flash-latest` |
| Anthropic (Claude) | `sk-ant-…` | Anthropic | `claude-haiku-4-5-20251001` |

Groq and Gemini are called through their OpenAI-compatible Chat Completions endpoints. Free tiers have
tight per-minute limits; if a reply fails the owner is alerted (see below). Model names change often:
pick the current one from the provider's console and use **Test key** before saving.
No database change is needed.

## WhatsApp alert to the owner

Two ways to say who gets the alert (use either, or both):

1. **In the CRM, no server setting:** add the owner as a contact (Contacts → New contact, with country code)
   and give that contact the tag **`owner_alert`**. Everyone carrying the tag is alerted. Remove the tag to stop.
2. **Environment variable:** `OWNER_ALERT_PHONES` (comma-separated, country code, e.g. `919560186579`).

The template `oot_agent_alert_owner_v2` is tried automatically; to use another, set `OWNER_ALERT_TEMPLATE` (approved template, body `{{1}}` customer name, `{{2}}` customer phone)
for when WhatsApp refuses free text because the owner has not written to the business number in the last 24 h.

An alert is sent (at most one per conversation every 10 minutes) when:

- a customer reaches a **flow handoff** (menu "connect to team", order ID, others, fallback exhausted);
- the **AI hands off** (could not answer, or the customer asked for a human);
- a customer writes and **nobody is answering**: AI auto-reply is off, the AI call failed (bad key, provider
  limit, timeout), or the AI has gone quiet after a handoff / reply cap — unless a human is assigned.

The owner's own number never triggers an alert. Alerts never block message handling.

## What the customer always gets

- **AI hands off** (could not answer / customer asked for a human): the customer receives the model's own short
  line, or a default reassurance, before the chat is paused for the team. Without this the customer would get nothing.
- **AI provider fails** (bad key, rate limit, timeout): the customer receives "our team has been notified", the bot is
  paused on that chat, and the owner is alerted.
- A paused chat shows **"AI assistant is paused here"** with a **Resume AI** button in the Inbox.

## Templates and "already exists"

Bundle import first syncs the template list from Meta, then skips templates that already exist there (showing their real
status). Templates can never be overwritten: to change one, give it a new name in the file.
