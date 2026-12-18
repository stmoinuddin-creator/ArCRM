/**
 * Portable "owner" token.
 *
 * Conversation assignment targets a team member by UUID, which only
 * exists inside one account. A bundle can instead say `"owner"` and the
 * importer substitutes the account owner's user id. Assigning a
 * conversation is also what raises the in-app notification
 * ("New conversation assigned"), so this is how a bundle can make sure
 * a handoff alerts someone. Export maps the owner's id back to the token.
 *
 * Pure — no I/O.
 */
import type { BundleStep } from './schema'

export const OWNER_TOKEN = 'owner'

interface NodeLike {
  node_type: string
  config: Record<string, unknown>
}

export function flowNodesUseOwner(nodes: NodeLike[]): boolean {
  return nodes.some((n) => n.node_type === 'handoff' && n.config.assign_to === OWNER_TOKEN)
}

export function resolveOwnerInNodes<T extends NodeLike>(nodes: T[], ownerId: string): T[] {
  return nodes.map((n) =>
    n.node_type === 'handoff' && n.config.assign_to === OWNER_TOKEN
      ? { ...n, config: { ...n.config, assign_to: ownerId } }
      : n,
  )
}

export function ownerizeNodes<T extends NodeLike>(nodes: T[], ownerId: string | null): T[] {
  if (!ownerId) return nodes
  return nodes.map((n) =>
    n.node_type === 'handoff' && n.config.assign_to === ownerId
      ? { ...n, config: { ...n.config, assign_to: OWNER_TOKEN } }
      : n,
  )
}

export function stepsUseOwner(steps: BundleStep[]): boolean {
  return steps.some(
    (s) =>
      (s.step_type === 'assign_conversation' && s.step_config.agent_id === OWNER_TOKEN) ||
      stepsUseOwner(s.branches?.yes ?? []) ||
      stepsUseOwner(s.branches?.no ?? []),
  )
}

export function resolveOwnerInSteps(steps: BundleStep[], ownerId: string): BundleStep[] {
  return steps.map((s) => {
    const out: BundleStep = {
      ...s,
      step_config:
        s.step_type === 'assign_conversation' && s.step_config.agent_id === OWNER_TOKEN
          ? { ...s.step_config, agent_id: ownerId }
          : s.step_config,
    }
    if (s.branches) {
      out.branches = {
        yes: resolveOwnerInSteps(s.branches.yes ?? [], ownerId),
        no: resolveOwnerInSteps(s.branches.no ?? [], ownerId),
      }
    }
    return out
  })
}

export function ownerizeSteps(
  steps: Array<Record<string, unknown>>,
  ownerId: string | null,
): Array<Record<string, unknown>> {
  if (!ownerId) return steps
  return steps.map((s) => {
    const out = { ...s }
    const cfg = s.step_config as Record<string, unknown> | undefined
    if (s.step_type === 'assign_conversation' && cfg && cfg.agent_id === ownerId) {
      out.step_config = { ...cfg, agent_id: OWNER_TOKEN }
    }
    const br = s.branches as
      | { yes?: Array<Record<string, unknown>>; no?: Array<Record<string, unknown>> }
      | undefined
    if (br) {
      out.branches = {
        yes: ownerizeSteps(br.yes ?? [], ownerId),
        no: ownerizeSteps(br.no ?? [], ownerId),
      }
    }
    return out
  })
}
