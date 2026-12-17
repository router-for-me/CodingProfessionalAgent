import {
    isSubAgentCleared,
    normalizeToolCallId,
    type CompactionEntry,
    type ConversationEntry,
    type SubAgentRecord,
} from '@cpa/plugin-api'

const SPAWN_TOOL_NAMES = new Set(['spawn_agent', 'delegate_agent', 'subagent'])

export interface SelectClearablePreCompactionOptions {
    parentSessionId?: string
    isLive?: (agentId: string) => boolean
}

export function isTerminalSubAgentStatus(
    status: SubAgentRecord['status'] | undefined,
): boolean {
    return status === 'completed' || status === 'error' || status === 'aborted'
}

function buildSpawnEntryIndexMap(
    entries: readonly ConversationEntry[],
): Map<string, number> {
    const indexByToolCallId = new Map<string, number>()
    for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        if (!entry || entry.kind !== 'assistant' || !Array.isArray(entry.content)) {
            continue
        }
        for (const block of entry.content) {
            if (!block || typeof block !== 'object') continue
            const raw = block as { type?: unknown; name?: unknown; id?: unknown }
            if (raw.type !== 'toolCall') continue
            if (typeof raw.name !== 'string' || !SPAWN_TOOL_NAMES.has(raw.name)) {
                continue
            }
            if (typeof raw.id !== 'string' || !raw.id) continue
            if (!indexByToolCallId.has(raw.id)) {
                indexByToolCallId.set(raw.id, i)
            }
            const normalized = normalizeToolCallId(raw.id)
            if (normalized && !indexByToolCallId.has(normalized)) {
                indexByToolCallId.set(normalized, i)
            }
        }
    }
    return indexByToolCallId
}

function resolveSpawnEntryIndex(
    agent: SubAgentRecord,
    agentById: ReadonlyMap<string, SubAgentRecord>,
    indexByToolCallId: ReadonlyMap<string, number>,
): number | undefined {
    const visited = new Set<string>()
    let current: SubAgentRecord | undefined = agent
    while (current && !visited.has(current.id)) {
        visited.add(current.id)
        if (current.parentToolCallId) {
            const direct = indexByToolCallId.get(current.parentToolCallId)
            if (direct !== undefined) return direct
            const normalized = normalizeToolCallId(current.parentToolCallId)
            if (normalized) {
                const viaNormalized = indexByToolCallId.get(normalized)
                if (viaNormalized !== undefined) return viaNormalized
            }
        }
        if (!current.parentAgentId) break
        current = agentById.get(current.parentAgentId)
    }
    return undefined
}

/**
 * Selects terminal (completed/error/aborted), not-yet-cleared subagents that were
 * dispatched before the latest compaction entry in the session.
 * Returns an empty array when the session has not been compacted yet.
 */
export function selectClearablePreCompactionSubAgents(
    agents: readonly SubAgentRecord[],
    entries: readonly ConversationEntry[],
    options?: SelectClearablePreCompactionOptions,
): SubAgentRecord[] {
    if (!Array.isArray(agents) || agents.length === 0) return []
    if (!Array.isArray(entries) || entries.length === 0) return []

    let latestCompactionIndex = -1
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.kind === 'compaction') {
            latestCompactionIndex = i
            break
        }
    }
    if (latestCompactionIndex < 0) return []

    const latestCompaction = entries[latestCompactionIndex] as CompactionEntry
    const parentSessionId = options?.parentSessionId
    const scopedAgents = parentSessionId
        ? agents.filter((agent) => agent.parentSessionId === parentSessionId)
        : agents
    if (scopedAgents.length === 0) return []

    const indexByToolCallId = buildSpawnEntryIndexMap(entries)
    const agentById = new Map(scopedAgents.map((agent) => [agent.id, agent]))
    const compactionCreatedAt =
        typeof latestCompaction.createdAt === 'number' &&
        Number.isFinite(latestCompaction.createdAt)
            ? latestCompaction.createdAt
            : null

    return scopedAgents.filter((agent) => {
        if (isSubAgentCleared(agent)) return false
        if (!isTerminalSubAgentStatus(agent.status)) return false
        if (options?.isLive?.(agent.id)) return false

        const spawnEntryIndex = resolveSpawnEntryIndex(
            agent,
            agentById,
            indexByToolCallId,
        )
        if (spawnEntryIndex !== undefined) {
            return spawnEntryIndex < latestCompactionIndex
        }

        return (
            compactionCreatedAt !== null &&
            typeof agent.createdAt === 'number' &&
            Number.isFinite(agent.createdAt) &&
            agent.createdAt < compactionCreatedAt
        )
    })
}

export function getClearablePreCompactionSubAgentIds(
    agents: readonly SubAgentRecord[],
    entries: readonly ConversationEntry[],
    options?: SelectClearablePreCompactionOptions,
): string[] {
    return selectClearablePreCompactionSubAgents(agents, entries, options).map(
        (agent) => agent.id,
    )
}
