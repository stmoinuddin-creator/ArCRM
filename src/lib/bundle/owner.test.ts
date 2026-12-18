import { describe, expect, it } from 'vitest'
import {
  flowNodesUseOwner,
  ownerizeNodes,
  ownerizeSteps,
  resolveOwnerInNodes,
  resolveOwnerInSteps,
  stepsUseOwner,
} from './owner'
import { buildFlowExport } from '@/lib/flows/import'
import { parseBundle } from './schema'

const handoff = (assign_to?: string) => ({ node_type: 'handoff', config: { note: 'x', ...(assign_to ? { assign_to } : {}) } })

describe('owner token in flows', () => {
  it('detects and resolves only handoff nodes that ask for the owner', () => {
    const nodes = [handoff('owner'), handoff(), { node_type: 'send_message', config: { assign_to: 'owner' } }]
    expect(flowNodesUseOwner(nodes)).toBe(true)
    const out = resolveOwnerInNodes(nodes, 'u-1')
    expect(out[0].config.assign_to).toBe('u-1')
    expect(out[1].config.assign_to).toBeUndefined()
    expect(out[2].config.assign_to).toBe('owner') // not a handoff node: untouched
  })

  it('maps the owner id back to the token on export', () => {
    const out = ownerizeNodes([handoff('u-1'), handoff('someone-else')], 'u-1')
    expect(out[0].config.assign_to).toBe('owner')
    expect(out[1].config.assign_to).toBe('someone-else')
    expect(ownerizeNodes([handoff('u-1')], null)[0].config.assign_to).toBe('u-1')
  })

  it('buildFlowExport applies the mapping', () => {
    const doc = buildFlowExport(
      { name: 'f', description: null, trigger_type: 'manual', trigger_config: {}, fallback_policy: {}, entry_node_id: 'h' },
      [{ node_key: 'h', node_type: 'handoff', config: { assign_to: 'u-1' } }],
      new Map(),
      'u-1',
    )
    expect(doc.nodes[0].config.assign_to).toBe('owner')
  })
})

describe('owner token in automation steps', () => {
  const steps = [
    {
      step_type: 'condition',
      step_config: {},
      branches: { yes: [{ step_type: 'assign_conversation', step_config: { mode: 'specific', agent_id: 'owner' } }], no: [] },
    },
  ]
  it('resolves nested assign steps and maps back on export', () => {
    expect(stepsUseOwner(steps)).toBe(true)
    const resolved = resolveOwnerInSteps(steps, 'u-1')
    expect(resolved[0].branches?.yes?.[0].step_config.agent_id).toBe('u-1')
    const back = ownerizeSteps(resolved as never, 'u-1')
    const yes = (back[0].branches as { yes: Array<{ step_config: { agent_id: string } }> }).yes
    expect(yes[0].step_config.agent_id).toBe('owner')
  })
})

describe('ai.config.handoff_agent', () => {
  it('accepts "owner" and rejects anything else', () => {
    const ok = parseBundle({ ai: { config: { handoff_agent: 'owner' } } })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.bundle.ai?.config?.handoff_agent).toBe('owner')
    expect(parseBundle({ ai: { config: { handoff_agent: 'abc' } } }).ok).toBe(false)
  })
})
