import { beforeEach, describe, expect, it } from 'vitest'
import {
  ALERT_COOLDOWN_MS,
  buildAlertText,
  mergeAlertPhones,
  parseAlertPhones,
  resetAlertCooldownForTests,
  shouldSendAlert,
} from './owner-alert'

describe('parseAlertPhones', () => {
  it('keeps digits, dedupes and drops junk', () => {
    expect(parseAlertPhones('+91 95601 86579, 919560186579; abc, 12')).toEqual(['919560186579'])
    expect(parseAlertPhones(undefined)).toEqual([])
    expect(parseAlertPhones('919560186579,447700900123')).toEqual(['919560186579', '447700900123'])
  })
})

describe('buildAlertText', () => {
  it('names the customer, the reason and quotes the last message', () => {
    const t = buildAlertText({ name: 'Rahul', phone: '+919876543210', reason: 'ai_off', lastMessage: 'need   help\nplease' })
    expect(t).toContain('Someone is trying to ask something')
    expect(t).toContain('Rahul (+919876543210)')
    expect(t).toContain('AI agent is switched off')
    expect(t).toContain('“need help please”')
  })
  it('truncates long messages and works without a name or message', () => {
    const long = 'x'.repeat(400)
    expect(buildAlertText({ phone: '+1', reason: 'flow_handoff', lastMessage: long })).toContain('…')
    const t = buildAlertText({ phone: '+1', reason: 'ai_handoff' })
    expect(t).toContain('👤 +1 asked')
    expect(t).not.toContain('💬')
  })
})

describe('shouldSendAlert cool-down', () => {
  beforeEach(() => resetAlertCooldownForTests())
  it('allows one alert per conversation per window', () => {
    expect(shouldSendAlert('c1', 1000)).toBe(true)
    expect(shouldSendAlert('c1', 1000 + 5000)).toBe(false)
    expect(shouldSendAlert('c2', 1000 + 5000)).toBe(true)
    expect(shouldSendAlert('c1', 1000 + ALERT_COOLDOWN_MS + 1)).toBe(true)
  })
})

describe('mergeAlertPhones', () => {
  it('unions env and tagged-contact numbers without duplicates', () => {
    expect(mergeAlertPhones('919560186579', ['+91 95601 86579', '447700900123'])).toEqual([
      '919560186579',
      '447700900123',
    ])
    expect(mergeAlertPhones(undefined, [])).toEqual([])
  })
})
