import { normalizeToolCallId, type SubAgentStatus } from '@cpa/plugin-api'

export const SLOW_STEP_THRESHOLD_MS = 180_000
export const CONSECUTIVE_TOOL_ERRORS_THRESHOLD = 3

export interface SubAgentAnomalySummary {
    hasSlowStep: boolean
    /** Duration in ms of the slowest (or current live slow) step when >= threshold; null otherwise. */
    slowStepMs: number | null
    /** Duration in ms of the current live active step when >= threshold; null otherwise. */
    liveSlowStepMs: number | null
    /** Duration in ms of the slowest completed historical step when >= threshold; null otherwise. */
    historicalSlowStepMs: number | null
    /** True when the subagent is currently running and its latest active step is >= threshold. */
    isLiveSlowStep: boolean
    hasConsecutiveToolErrors: boolean
    /** Maximum consecutive tool error streak observed across the subagent's tool executions. */
    consecutiveToolErrors: number
    /** Current trailing consecutive tool error streak. */
    trailingToolErrors: number
}

const EMPTY_ANOMALIES: SubAgentAnomalySummary = Object.freeze({
    hasSlowStep: false,
    slowStepMs: null,
    liveSlowStepMs: null,
    historicalSlowStepMs: null,
    isLiveSlowStep: false,
    hasConsecutiveToolErrors: false,
    consecutiveToolErrors: 0,
    trailingToolErrors: 0,
})

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeFinite(value: unknown): value is number {
    return isFiniteNumber(value) && value >= 0
}

function safePausedMs(value: unknown): number {
    return isFiniteNumber(value) && value > 0 ? value : 0
}

function collectToolCallIds(entry: any): string[] {
    if (!Array.isArray(entry?.content)) return []
    const ids: string[] = []
    for (const block of entry.content) {
        if (block?.type === 'toolCall' && typeof block.id === 'string' && block.id) {
            ids.push(normalizeToolCallId(block.id))
        }
    }
    return ids
}

function hasPendingToolCallsAfter(
    entries: readonly any[],
    assistantIndex: number,
): boolean {
    const assistant = entries[assistantIndex]
    const expectedIds = collectToolCallIds(assistant)
    if (expectedIds.length === 0) return false
    const fulfilledIds = new Set<string>()
    for (let i = assistantIndex + 1; i < entries.length; i += 1) {
        const item = entries[i]
        if (item?.kind === 'toolResult' && typeof item.toolCallId === 'string') {
            fulfilledIds.add(normalizeToolCallId(item.toolCallId))
        }
    }
    return expectedIds.some((id) => !fulfilledIds.has(id))
}

function detectFromCanonicalEntries(
    entries: readonly any[],
    status: SubAgentStatus,
    now: number,
): SubAgentAnomalySummary {
    let maxCompletedSlowStepMs = 0
    let currentToolErrorStreak = 0
    let maxToolErrorStreak = 0
    let lastAssistant: any = null
    let lastAssistantIndex = -1

    for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        if (!entry || entry.kind === 'compaction') continue

        if (entry.kind === 'user') {
            lastAssistant = null
            lastAssistantIndex = -1
            continue
        }

        if (entry.kind === 'assistant') {
            lastAssistant = entry
            lastAssistantIndex = i
            const isFinished =
                entry.status !== 'streaming' && entry.stopReason !== 'pending'
            if (
                isFinished &&
                isFiniteNumber(entry.createdAt) &&
                isFiniteNumber(entry.completedAt)
            ) {
                const stepMs = Math.max(
                    0,
                    entry.completedAt - entry.createdAt - safePausedMs(entry.pausedMs),
                )
                if (stepMs >= SLOW_STEP_THRESHOLD_MS) {
                    maxCompletedSlowStepMs = Math.max(maxCompletedSlowStepMs, stepMs)
                }
            }
            continue
        }

        if (entry.kind === 'toolResult') {
            let toolMs: number | undefined
            if (isNonNegativeFinite(entry.durationMs)) {
                toolMs = entry.durationMs
            } else if (lastAssistant && isFiniteNumber(entry.createdAt)) {
                const baseStart = isFiniteNumber(lastAssistant.completedAt)
                    ? lastAssistant.completedAt
                    : isFiniteNumber(lastAssistant.createdAt)
                      ? lastAssistant.createdAt
                      : undefined
                if (baseStart !== undefined) {
                    toolMs = Math.max(
                        0,
                        entry.createdAt - baseStart - safePausedMs(lastAssistant.pausedMs),
                    )
                }
            }
            if (toolMs !== undefined && toolMs >= SLOW_STEP_THRESHOLD_MS) {
                maxCompletedSlowStepMs = Math.max(maxCompletedSlowStepMs, toolMs)
            }

            if (entry.isError === true) {
                currentToolErrorStreak += 1
                maxToolErrorStreak = Math.max(maxToolErrorStreak, currentToolErrorStreak)
            } else {
                currentToolErrorStreak = 0
            }
        }
    }

    let liveStepMs: number | null = null
    if (status === 'running') {
        let tailIndex = -1
        for (let i = entries.length - 1; i >= 0; i -= 1) {
            if (entries[i] && entries[i].kind !== 'compaction') {
                tailIndex = i
                break
            }
        }
        if (tailIndex >= 0) {
            const tail = entries[tailIndex]
            if (tail.kind === 'assistant') {
                if (
                    (tail.status === 'streaming' || tail.stopReason === 'pending') &&
                    isFiniteNumber(tail.createdAt)
                ) {
                    liveStepMs = Math.max(
                        0,
                        now - tail.createdAt - safePausedMs(tail.pausedMs),
                    )
                } else if (
                    tail.stopReason === 'toolUse' ||
                    collectToolCallIds(tail).length > 0
                ) {
                    const startAt = isFiniteNumber(tail.completedAt)
                        ? tail.completedAt
                        : tail.createdAt
                    if (isFiniteNumber(startAt)) {
                        liveStepMs = Math.max(
                            0,
                            now - startAt - safePausedMs(tail.pausedMs),
                        )
                    }
                }
            } else if (tail.kind === 'toolResult') {
                if (
                    lastAssistantIndex >= 0 &&
                    hasPendingToolCallsAfter(entries, lastAssistantIndex)
                ) {
                    const startAt = isFiniteNumber(lastAssistant.completedAt)
                        ? lastAssistant.completedAt
                        : lastAssistant.createdAt
                    if (isFiniteNumber(startAt)) {
                        liveStepMs = Math.max(
                            0,
                            now - startAt - safePausedMs(lastAssistant.pausedMs),
                        )
                    }
                } else if (isFiniteNumber(tail.createdAt)) {
                    liveStepMs = Math.max(0, now - tail.createdAt)
                }
            } else if (tail.kind === 'user' && isFiniteNumber(tail.createdAt)) {
                liveStepMs = Math.max(
                    0,
                    now - tail.createdAt - safePausedMs(tail.pausedMs),
                )
            }
        }
    }

    return finalizeSummary(
        maxCompletedSlowStepMs,
        liveStepMs,
        maxToolErrorStreak,
        currentToolErrorStreak,
    )
}

function detectFromDisplayMessages(
    messages: readonly any[],
    status: SubAgentStatus,
    now: number,
): SubAgentAnomalySummary {
    let maxCompletedSlowStepMs = 0
    let currentToolErrorStreak = 0
    let maxToolErrorStreak = 0

    for (const msg of messages) {
        if (!msg || msg.kind === 'compaction') continue
        const isAssistant = msg.role === 'assistant' || msg.kind === 'assistant'
        if (!isAssistant) continue

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const hasToolCallParts = parts.some((part: any) => part?.type === 'tool_call')

        // Use the unaggregated assistantCompletedAt when available. When absent on a
        // message containing tool calls, never infer LLM generation duration from the
        // aggregated completedAt (which includes subsequent tool execution time).
        const assistantEndAt = isFiniteNumber(msg.assistantCompletedAt)
            ? msg.assistantCompletedAt
            : !hasToolCallParts && isFiniteNumber(msg.completedAt)
              ? msg.completedAt
              : undefined

        if (
            msg.status !== 'streaming' &&
            isFiniteNumber(msg.createdAt) &&
            assistantEndAt !== undefined
        ) {
            const stepMs = Math.max(
                0,
                assistantEndAt - msg.createdAt - safePausedMs(msg.pausedMs),
            )
            if (stepMs >= SLOW_STEP_THRESHOLD_MS) {
                maxCompletedSlowStepMs = Math.max(maxCompletedSlowStepMs, stepMs)
            }
        }
        for (const part of parts) {
            if (!part || part.type !== 'tool_call') continue
            if (
                isNonNegativeFinite(part.durationMs) &&
                part.durationMs >= SLOW_STEP_THRESHOLD_MS
            ) {
                maxCompletedSlowStepMs = Math.max(maxCompletedSlowStepMs, part.durationMs)
            }
            if (
                part.status === 'queued' ||
                part.status === 'running' ||
                part.status === 'awaiting_approval'
            ) {
                continue
            }
            if (part.isError === true || part.status === 'error') {
                currentToolErrorStreak += 1
                maxToolErrorStreak = Math.max(maxToolErrorStreak, currentToolErrorStreak)
            } else if (part.status === 'done') {
                currentToolErrorStreak = 0
            }
        }
    }

    let liveStepMs: number | null = null
    if (status === 'running') {
        let tail: any = null
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i] && messages[i].kind !== 'compaction') {
                tail = messages[i]
                break
            }
        }
        if (tail) {
            const isAssistant = tail.role === 'assistant' || tail.kind === 'assistant'
            if (isAssistant) {
                if (tail.status === 'streaming' && isFiniteNumber(tail.createdAt)) {
                    liveStepMs = Math.max(
                        0,
                        now - tail.createdAt - safePausedMs(tail.pausedMs),
                    )
                } else if (
                    Array.isArray(tail.parts) &&
                    tail.parts.some(
                        (part: any) =>
                            part?.type === 'tool_call' &&
                            (part.status === 'running' ||
                                part.status === 'queued' ||
                                part.status === 'awaiting_approval'),
                    )
                ) {
                    const startAt = isFiniteNumber(tail.assistantCompletedAt)
                        ? tail.assistantCompletedAt
                        : isFiniteNumber(tail.completedAt)
                          ? tail.completedAt
                          : tail.createdAt
                    if (isFiniteNumber(startAt)) {
                        liveStepMs = Math.max(
                            0,
                            now - startAt - safePausedMs(tail.pausedMs),
                        )
                    }
                }
            } else if (
                (tail.role === 'user' || tail.kind === 'user') &&
                isFiniteNumber(tail.createdAt)
            ) {
                liveStepMs = Math.max(
                    0,
                    now - tail.createdAt - safePausedMs(tail.pausedMs),
                )
            }
        }
    }

    return finalizeSummary(
        maxCompletedSlowStepMs,
        liveStepMs,
        maxToolErrorStreak,
        currentToolErrorStreak,
    )
}

function finalizeSummary(
    maxCompletedSlowStepMs: number,
    liveStepMs: number | null,
    maxToolErrorStreak: number,
    currentToolErrorStreak: number,
): SubAgentAnomalySummary {
    const historicalSlowStepMs =
        maxCompletedSlowStepMs >= SLOW_STEP_THRESHOLD_MS
            ? maxCompletedSlowStepMs
            : null
    const isLiveSlowStep =
        liveStepMs !== null && liveStepMs >= SLOW_STEP_THRESHOLD_MS
    const liveSlowStepMs = isLiveSlowStep ? liveStepMs : null
    const bestSlowStepMs = Math.max(
        historicalSlowStepMs ?? 0,
        liveSlowStepMs ?? 0,
    )
    const hasSlowStep = bestSlowStepMs >= SLOW_STEP_THRESHOLD_MS
    const hasConsecutiveToolErrors =
        maxToolErrorStreak >= CONSECUTIVE_TOOL_ERRORS_THRESHOLD

    return {
        hasSlowStep,
        slowStepMs: hasSlowStep ? bestSlowStepMs : null,
        liveSlowStepMs,
        historicalSlowStepMs,
        isLiveSlowStep,
        hasConsecutiveToolErrors,
        consecutiveToolErrors: maxToolErrorStreak,
        trailingToolErrors: currentToolErrorStreak,
    }
}

/**
 * Detects slow steps (>= 3 minutes) and consecutive tool error streaks (>= 3)
 * from either canonical ConversationEntry[] or projected DisplayMessage[].
 */
export function detectSubAgentAnomalies(
    items: readonly any[] | undefined | null,
    status: SubAgentStatus,
    now: number = Date.now(),
): SubAgentAnomalySummary {
    if (!Array.isArray(items) || items.length === 0) {
        return EMPTY_ANOMALIES
    }

    const isDisplayShape = items.some(
        (item) => item && (item.kind === 'message' || typeof item.role === 'string'),
    )
    if (isDisplayShape) {
        return detectFromDisplayMessages(items, status, now)
    }
    return detectFromCanonicalEntries(items, status, now)
}
