import type { ReactElement } from 'react'
import { useHostServices, useSessions } from '@cpa/plugin-ui'
import {
    ContextUsageRing as BaseContextUsageRing,
    type ContextUsageRingProps,
} from '@cpa/context-usage'

/**
 * Composer-scoped ContextUsageRing that hides the ring for Bot sessions,
 * matching ModelSelect behavior.
 */
export function ContextUsageRing(props: ContextUsageRingProps): ReactElement | null {
    const services = useHostServices()
    const sessions = useSessions()
    const targetSessionId =
        props.agent?.sessionId ||
        props.agent?.id ||
        (props.sessionId !== undefined
            ? props.sessionId || null
            : (services?.sessions?.getCurrentSessionId?.() ?? null))
    const targetSession =
        !props.agent && targetSessionId
            ? sessions.find((session: any) => session.id === targetSessionId)
            : undefined

    if (targetSession?.botId) {
        return null
    }

    return <BaseContextUsageRing {...props} />
}

export {
    computeContextUsageBreakdown,
    computeSessionTotalUsageBreakdown,
    estimateContextTokens,
    estimateTokens,
    thresholdRatioFromPercent,
    DEFAULT_CONTEXT_WINDOW,
    DEFAULT_COMPACTION_THRESHOLD_PERCENT,
    ESTIMATED_IMAGE_CHARS,
    type ContextUsageBreakdown,
    type ContextUsageRingProps,
} from '@cpa/context-usage'
