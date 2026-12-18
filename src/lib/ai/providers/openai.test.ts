import { describe, expect, it } from 'vitest'
import { resolveOpenAiCompatibleHost } from './openai'

describe('resolveOpenAiCompatibleHost', () => {
  it('routes Groq keys to Groq', () => {
    const r = resolveOpenAiCompatibleHost('gsk_abc123')
    expect(r.host).toBe('groq')
    expect(r.url).toBe('https://api.groq.com/openai/v1/chat/completions')
  })
  it('routes Gemini keys to the Gemini OpenAI-compatible endpoint', () => {
    const r = resolveOpenAiCompatibleHost('AIzaSyExample')
    expect(r.host).toBe('gemini')
    expect(r.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  })
  it('keeps OpenAI for every other key and ignores surrounding spaces', () => {
    expect(resolveOpenAiCompatibleHost('sk-proj-123').host).toBe('openai')
    expect(resolveOpenAiCompatibleHost('  gsk_x ').host).toBe('groq')
  })
})
