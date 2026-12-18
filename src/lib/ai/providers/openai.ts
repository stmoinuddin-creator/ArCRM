import { AiError, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions'
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions'
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'

export type OpenAiCompatibleHost = 'openai' | 'groq' | 'gemini'

/**
 * The "openai" provider speaks the Chat Completions protocol, which Groq
 * and Google Gemini also implement. The host is picked from the key's own
 * prefix so no extra setting (or database column) is needed:
 *   gsk_…  -> Groq      AIza…  -> Google Gemini      anything else -> OpenAI
 */
export function resolveOpenAiCompatibleHost(apiKey: string): {
  host: OpenAiCompatibleHost
  url: string
  label: string
} {
  const key = apiKey.trim()
  if (key.startsWith('gsk_')) return { host: 'groq', url: GROQ_URL, label: 'Groq' }
  if (key.startsWith('AIza')) return { host: 'gemini', url: GEMINI_URL, label: 'Gemini' }
  return { host: 'openai', url: OPENAI_URL, label: 'OpenAI' }
}

interface OpenAiResponse {
  choices?: { message?: { content?: string } }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
}

/**
 * Call OpenAI's Chat Completions endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateOpenAi(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args
  const target = resolveOpenAiCompatibleHost(apiKey)

  let res: Response
  try {
    res = await fetch(target.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...mergeConsecutive(messages),
        ],
        // OpenAI's newer models want max_completion_tokens; Groq and Gemini
        // take max_tokens. Gemini "thinking" models also spend output tokens
        // on reasoning, so give them room and ask for low effort.
        ...(target.host === 'openai'
          ? { max_completion_tokens: MAX_OUTPUT_TOKENS }
          : target.host === 'gemini'
            ? { max_tokens: MAX_OUTPUT_TOKENS * 2, reasoning_effort: 'low' }
            : { max_tokens: MAX_OUTPUT_TOKENS }),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError(target.label, res)
  }

  const data = (await res.json().catch(() => null)) as OpenAiResponse | null
  const text = data?.choices?.[0]?.message?.content
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new AiError(`${target.label} returned an empty response.`, {
      code: 'empty_response',
    })
  }
  const usage = normalizeUsage({
    prompt: data?.usage?.prompt_tokens,
    completion: data?.usage?.completion_tokens,
    total: data?.usage?.total_tokens,
  })
  return { text, usage }
}
