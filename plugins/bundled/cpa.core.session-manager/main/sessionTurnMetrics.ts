// The immutable portion of the current turn contributes only scalar totals and
// accounting identities. Never retain prompt text, tool arguments or results.
export interface TurnPrefix {
    id: string
    startedAt: number
    metrics: TurnMetrics
    skills: string[]
    invocationIds: string[]
}

interface TurnMetrics {
    modelId: string | null
    reasoningEffort: string | null
    status: string
    completedAt: number
    tokensInput: number
    tokensOutput: number
    tokensCacheRead: number
    tokensCacheWrite: number
    tokensReasoning: number
    tokensTotal: number
    costInput: number
    costOutput: number
    costCacheRead: number
    costCacheWrite: number
    costTotal: number
}

// Add in history order, including for floating point costs. The previous totals
// must stay immutable until the surrounding SQLite transaction has committed.
export function summarizeTurn(entries: readonly any[], startedAt: number, prefix?: TurnMetrics): TurnMetrics {
    const result: TurnMetrics = prefix ? { ...prefix } : {
        modelId: null, reasoningEffort: null, status: 'done', completedAt: startedAt,
        tokensInput: 0, tokensOutput: 0, tokensCacheRead: 0, tokensCacheWrite: 0,
        tokensReasoning: 0, tokensTotal: 0, costInput: 0, costOutput: 0,
        costCacheRead: 0, costCacheWrite: 0, costTotal: 0,
    }
    for (const entry of entries) {
        if (!entry) continue
        if (entry.kind === 'assistant' || entry.type === 'assistant') {
            result.modelId = entry.model || entry.modelId || null
            result.reasoningEffort = entry.reasoningEffort || entry.reasoning_effort || null
            result.status = (typeof entry.status === 'string' && entry.status) || 'done'
        } else if (entry.kind !== 'compaction' && entry.type !== 'compaction') continue

        const ts = typeof entry.completedAt === 'number' ? entry.completedAt
            : typeof entry.createdAt === 'number' ? entry.createdAt
            : typeof entry.timestamp === 'number' ? entry.timestamp : 0
        if (ts > result.completedAt) result.completedAt = ts
        const usage = entry.usage
        if (!usage || typeof usage !== 'object') continue
        const input = Number(usage.input ?? usage.prompt_tokens ?? usage.inputTokens) || 0
        const output = Number(usage.output ?? usage.completion_tokens ?? usage.outputTokens) || 0
        result.tokensInput += input
        result.tokensOutput += output
        result.tokensCacheRead += Number(usage.cacheRead ?? usage.cache_read ?? usage.cached_tokens ?? usage.cacheReadTokens) || 0
        result.tokensCacheWrite += Number(usage.cacheWrite ?? usage.cache_write ?? usage.cacheWriteTokens) || 0
        result.tokensReasoning += Number(usage.reasoning ?? usage.reasoning_tokens ?? usage.reasoningTokens) || 0
        result.tokensTotal += typeof usage.totalTokens === 'number' ? usage.totalTokens
            : typeof usage.total_tokens === 'number' ? usage.total_tokens : input + output
        const cost = usage.cost
        if (!cost || typeof cost !== 'object') continue
        const costInput = Number(cost.input) || 0
        const costOutput = Number(cost.output) || 0
        const cacheRead = Number(cost.cacheRead ?? cost.cache_read) || 0
        const cacheWrite = Number(cost.cacheWrite ?? cost.cache_write) || 0
        result.costInput += costInput
        result.costOutput += costOutput
        result.costCacheRead += cacheRead
        result.costCacheWrite += cacheWrite
        result.costTotal += typeof cost.total === 'number' ? cost.total : costInput + costOutput + cacheRead + cacheWrite
    }
    return result
}
