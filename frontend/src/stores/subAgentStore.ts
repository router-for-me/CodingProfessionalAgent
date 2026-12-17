import { create } from 'zustand'
import type {
  SubAgentRecord,
  SubAgentStatus,
} from '@cpa/plugin-api'

function isClearedRecord(
  agent: Pick<SubAgentRecord, 'status' | 'clearedAt'>,
): boolean {
  if (agent.status === 'running' || agent.status === 'queued') return false
  return typeof agent.clearedAt === 'number' && Number.isFinite(agent.clearedAt)
}

interface SubAgentState {
  agents: SubAgentRecord[]
  openTabIdsByParent: Record<string, string[]>
  focusedIdByParent: Record<string, string | null>
  replaceAll: (agents: readonly SubAgentRecord[]) => void
  mergeHostAgents: (hostAgents: readonly SubAgentRecord[]) => void
  mergeAgentsForParent: (
    parentSessionId: string,
    parentAgents: readonly SubAgentRecord[],
  ) => void
  setAgentsForParent: (
    parentSessionId: string,
    parentAgents: readonly SubAgentRecord[],
  ) => void
  removeAgentsForParent: (parentSessionId: string) => void
  markAgentsCleared: (
    parentSessionId: string,
    agentIds: readonly string[],
    clearedAt: number,
  ) => SubAgentRecord[]
  openTab: (parentSessionId: string, agentId: string) => void
  closeTab: (parentSessionId: string, agentId: string) => void
  focusTab: (parentSessionId: string, agentId: string | null) => void
  hydrate: (data: {
    agents?: SubAgentRecord[]
    openTabIdsByParent?: Record<string, string[]>
    focusedIdByParent?: Record<string, string | null>
  }) => void
}

function persistableStatus(status: SubAgentStatus): SubAgentStatus {
  if (status === 'running' || status === 'queued') return 'aborted'
  return status
}

export function agentsForParent(
  agents: readonly SubAgentRecord[],
  parentSessionId: string,
): SubAgentRecord[] {
  return agents.filter((agent) => agent.parentSessionId === parentSessionId)
}

function sameAgentList(
  left: readonly SubAgentRecord[],
  right: readonly SubAgentRecord[],
): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (!a || !b) return false
    if (
      a.id !== b.id ||
      a.status !== b.status ||
      a.lastMessage !== b.lastMessage ||
      a.updatedAt !== b.updatedAt ||
      a.name !== b.name ||
      a.parentSessionId !== b.parentSessionId ||
      a.modelId !== b.modelId ||
      a.reasoningEffort !== b.reasoningEffort ||
      a.speed !== b.speed ||
      a.executionMode !== b.executionMode ||
      a.triggerOrigin !== b.triggerOrigin ||
      a.startHookState !== b.startHookState ||
      a.completedAt !== b.completedAt ||
      a.pausedMs !== b.pausedMs ||
      a.clearedAt !== b.clearedAt
    ) {
      return false
    }
  }
  return true
}

function mergeClearedAt(
  existing: SubAgentRecord | undefined,
  incoming: SubAgentRecord,
): SubAgentRecord {
  if (incoming.status === 'running' || incoming.status === 'queued') {
    if (!('clearedAt' in incoming)) return { ...incoming }
    const next = { ...incoming }
    delete next.clearedAt
    return next
  }
  const clearedAt =
    typeof incoming.clearedAt === 'number' && Number.isFinite(incoming.clearedAt)
      ? incoming.clearedAt
      : typeof existing?.clearedAt === 'number' && Number.isFinite(existing.clearedAt)
        ? existing.clearedAt
        : undefined
  if (clearedAt !== undefined) {
    return { ...incoming, clearedAt }
  }
  if (!('clearedAt' in incoming)) return { ...incoming }
  const next = { ...incoming }
  delete next.clearedAt
  return next
}

function pruneClearedTabs(
  agents: readonly SubAgentRecord[],
  openTabIdsByParent: Record<string, string[]>,
  focusedIdByParent: Record<string, string | null>,
): {
  changed: boolean
  openTabIdsByParent: Record<string, string[]>
  focusedIdByParent: Record<string, string | null>
} {
  const clearedByParent = new Map<string, Set<string>>()
  for (const agent of agents) {
    if (!isClearedRecord(agent)) continue
    let setForParent = clearedByParent.get(agent.parentSessionId)
    if (!setForParent) {
      setForParent = new Set<string>()
      clearedByParent.set(agent.parentSessionId, setForParent)
    }
    setForParent.add(agent.id)
  }
  if (clearedByParent.size === 0) {
    return { changed: false, openTabIdsByParent, focusedIdByParent }
  }

  let changed = false
  let nextOpenTabs = openTabIdsByParent
  let nextFocused = focusedIdByParent

  for (const [parentId, clearedIds] of clearedByParent) {
    const currentTabs = openTabIdsByParent[parentId]
    const currentFocused = focusedIdByParent[parentId]
    const filteredTabs = currentTabs
      ? currentTabs.filter((id) => !clearedIds.has(id))
      : undefined
    const tabsChanged = Boolean(
      currentTabs && filteredTabs && filteredTabs.length !== currentTabs.length,
    )
    const focusedCleared = Boolean(
      currentFocused && clearedIds.has(currentFocused),
    )

    if (!tabsChanged && !focusedCleared) continue
    if (!changed) {
      changed = true
      nextOpenTabs = { ...openTabIdsByParent }
      nextFocused = { ...focusedIdByParent }
    }
    if (tabsChanged && filteredTabs) {
      nextOpenTabs[parentId] = filteredTabs
    }
    if (focusedCleared) {
      const remaining = filteredTabs ?? currentTabs ?? []
      nextFocused[parentId] = remaining[remaining.length - 1] ?? null
    }
  }

  return {
    changed,
    openTabIdsByParent: nextOpenTabs,
    focusedIdByParent: nextFocused,
  }
}

export const useSubAgentStore = create<SubAgentState>((set, get) => ({
  agents: [],
  openTabIdsByParent: {},
  focusedIdByParent: {},

  replaceAll: (agents) => {
    const state = get()
    const normalized = agents.map((agent) => mergeClearedAt(undefined, agent))
    const pruned = pruneClearedTabs(
      normalized,
      state.openTabIdsByParent,
      state.focusedIdByParent,
    )
    if (sameAgentList(state.agents, normalized) && !pruned.changed) return
    set({
      agents: normalized,
      ...(pruned.changed
        ? {
            openTabIdsByParent: pruned.openTabIdsByParent,
            focusedIdByParent: pruned.focusedIdByParent,
          }
        : {}),
    })
  },

  mergeHostAgents: (hostAgents) => {
    const state = get()
    const current = state.agents
    const hostById = new Map(hostAgents.map((a) => [a.id, a]))
    const merged: SubAgentRecord[] = []
    const seenIds = new Set<string>()

    for (const agent of current) {
      seenIds.add(agent.id)
      const updated = hostById.get(agent.id)
      if (updated) {
        merged.push(mergeClearedAt(agent, updated))
      } else {
        merged.push({ ...agent })
      }
    }

    for (const agent of hostAgents) {
      if (!seenIds.has(agent.id)) {
        merged.push(mergeClearedAt(undefined, agent))
        seenIds.add(agent.id)
      }
    }

    const pruned = pruneClearedTabs(
      merged,
      state.openTabIdsByParent,
      state.focusedIdByParent,
    )
    if (sameAgentList(current, merged) && !pruned.changed) return
    set({
      agents: merged,
      ...(pruned.changed
        ? {
            openTabIdsByParent: pruned.openTabIdsByParent,
            focusedIdByParent: pruned.focusedIdByParent,
          }
        : {}),
    })
  },

  mergeAgentsForParent: (parentSessionId, parentAgents) => {
    const state = get()
    const current = state.agents
    const currentMap = new Map(current.map((a) => [a.id, a]))
    const normalized = parentAgents.map((agent) => ({
      ...agent,
      parentSessionId,
    }))
    for (const agent of normalized) {
      const existing = currentMap.get(agent.id)
      if (!existing) {
        currentMap.set(agent.id, mergeClearedAt(undefined, agent))
      } else if (existing.status !== 'running' && existing.status !== 'queued') {
        currentMap.set(
          agent.id,
          mergeClearedAt(existing, {
            ...existing,
            ...agent,
          }),
        )
      }
    }
    const merged = Array.from(currentMap.values())
    const pruned = pruneClearedTabs(
      merged,
      state.openTabIdsByParent,
      state.focusedIdByParent,
    )
    if (sameAgentList(current, merged) && !pruned.changed) return
    set({
      agents: merged,
      ...(pruned.changed
        ? {
            openTabIdsByParent: pruned.openTabIdsByParent,
            focusedIdByParent: pruned.focusedIdByParent,
          }
        : {}),
    })
  },

  setAgentsForParent: (parentSessionId, parentAgents) => {
    const state = get()
    const current = state.agents
    const otherAgents = current.filter(
      (agent) => agent.parentSessionId !== parentSessionId,
    )
    const currentParentAgents = current.filter(
      (agent) => agent.parentSessionId === parentSessionId,
    )
    const currentParentMap = new Map(
      currentParentAgents.map((agent) => [agent.id, agent]),
    )
    const seenIds = new Set<string>()
    const normalizedParentAgents = parentAgents.map((agent) => {
      seenIds.add(agent.id)
      const existing = currentParentMap.get(agent.id)
      if (
        existing &&
        (existing.status === 'running' || existing.status === 'queued')
      ) {
        return mergeClearedAt(undefined, {
          ...agent,
          ...existing,
          parentSessionId,
        })
      }
      return mergeClearedAt(existing, {
        ...agent,
        parentSessionId,
      })
    })
    for (const existing of currentParentAgents) {
      if (
        !seenIds.has(existing.id) &&
        (existing.status === 'running' || existing.status === 'queued')
      ) {
        normalizedParentAgents.push(existing)
      }
    }
    const merged = [...otherAgents, ...normalizedParentAgents]
    const pruned = pruneClearedTabs(
      merged,
      state.openTabIdsByParent,
      state.focusedIdByParent,
    )
    if (sameAgentList(current, merged) && !pruned.changed) return
    set({
      agents: merged,
      ...(pruned.changed
        ? {
            openTabIdsByParent: pruned.openTabIdsByParent,
            focusedIdByParent: pruned.focusedIdByParent,
          }
        : {}),
    })
  },

  markAgentsCleared: (parentSessionId, agentIds, clearedAt) => {
    if (!parentSessionId || agentIds.length === 0) return []
    const state = get()
    const targetIds = new Set(agentIds)
    const updatedRecords: SubAgentRecord[] = []
    let changed = false

    const nextAgents = state.agents.map((agent) => {
      if (
        agent.parentSessionId !== parentSessionId ||
        !targetIds.has(agent.id) ||
        agent.status === 'running' ||
        agent.status === 'queued'
      ) {
        return agent
      }
      if (typeof agent.clearedAt === 'number' && Number.isFinite(agent.clearedAt)) {
        return agent
      }
      changed = true
      const next: SubAgentRecord = {
        ...agent,
        clearedAt,
      }
      updatedRecords.push(next)
      return next
    })

    const pruned = pruneClearedTabs(
      nextAgents,
      state.openTabIdsByParent,
      state.focusedIdByParent,
    )
    if (!changed && !pruned.changed) return updatedRecords
    set({
      agents: nextAgents,
      ...(pruned.changed
        ? {
            openTabIdsByParent: pruned.openTabIdsByParent,
            focusedIdByParent: pruned.focusedIdByParent,
          }
        : {}),
    })
    return updatedRecords
  },

  removeAgentsForParent: (parentSessionId) => {
    const state = get()
    const remaining = state.agents.filter(
      (agent) => agent.parentSessionId !== parentSessionId,
    )
    const nextOpenTabs = { ...state.openTabIdsByParent }
    delete nextOpenTabs[parentSessionId]
    const nextFocused = { ...state.focusedIdByParent }
    delete nextFocused[parentSessionId]
    set({
      agents: remaining,
      openTabIdsByParent: nextOpenTabs,
      focusedIdByParent: nextFocused,
    })
  },

  openTab: (parentSessionId, agentId) => {
    const state = get()
    const current = state.openTabIdsByParent[parentSessionId] ?? []
    const nextTabs = current.includes(agentId) ? current : [...current, agentId]
    set({
      openTabIdsByParent: {
        ...state.openTabIdsByParent,
        [parentSessionId]: nextTabs,
      },
      focusedIdByParent: {
        ...state.focusedIdByParent,
        [parentSessionId]: agentId,
      },
    })
  },

  closeTab: (parentSessionId, agentId) => {
    const state = get()
    const current = state.openTabIdsByParent[parentSessionId] ?? []
    const nextTabs = current.filter((id) => id !== agentId)
    const focused = state.focusedIdByParent[parentSessionId]
    set({
      openTabIdsByParent: {
        ...state.openTabIdsByParent,
        [parentSessionId]: nextTabs,
      },
      focusedIdByParent: {
        ...state.focusedIdByParent,
        [parentSessionId]:
          focused === agentId ? (nextTabs[nextTabs.length - 1] ?? null) : focused,
      },
    })
  },

  focusTab: (parentSessionId, agentId) =>
    set((state) => ({
      focusedIdByParent: {
        ...state.focusedIdByParent,
        [parentSessionId]: agentId,
      },
    })),

  hydrate: (data) => {
    const agents = (data.agents ?? []).map((agent) =>
      mergeClearedAt(undefined, {
        ...agent,
        status: persistableStatus(agent.status),
      }),
    )
    const pruned = pruneClearedTabs(
      agents,
      data.openTabIdsByParent ?? {},
      data.focusedIdByParent ?? {},
    )
    set({
      agents,
      openTabIdsByParent: pruned.openTabIdsByParent,
      focusedIdByParent: pruned.focusedIdByParent,
    })
  },
}))
