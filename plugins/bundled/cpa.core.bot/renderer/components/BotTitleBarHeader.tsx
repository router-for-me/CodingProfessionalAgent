import { useMemo } from 'react'
import { useModelCatalog, useSessions } from '@cpa/plugin-ui'
import { useBotStore } from '../stores/botStore.js'

export interface BotTitleBarHeaderProps {
    sessionId?: string | null
    sessionTitle?: string | null
}

/**
 * Titlebar header contribution for Bot sessions displaying the Bot name
 * followed by its bound model and reasoning effort badge.
 */
export function BotTitleBarHeader({ sessionId, sessionTitle }: BotTitleBarHeaderProps) {
    const bots = useBotStore((s) => s.bots)
    const sessions = useSessions()
    const { models } = useModelCatalog()

    const bot = useMemo(
        () => (sessionId ? bots.find((item) => item.sessionId === sessionId) ?? null : null),
        [bots, sessionId],
    )
    const session = useMemo(
        () => (sessionId ? sessions.find((item) => item.id === sessionId) ?? null : null),
        [sessions, sessionId],
    )

    if (!bot && !session?.botId) {
        return null
    }

    const displayName = bot?.name || sessionTitle || session?.title || ''
    const modelId = bot?.modelId ?? session?.modelId ?? ''
    const reasoningEffort = bot?.reasoningEffort ?? session?.reasoningEffort ?? null
    const modelLabel = modelId
        ? (models.find((m) => m.id === modelId)?.label ?? modelId)
        : ''

    return (
        <div
            data-testid="bot-titlebar-header"
            className="flex min-w-0 items-center gap-2 font-[inherit]"
        >
            {displayName ? (
                <span
                    data-testid="bot-titlebar-name"
                    className="truncate text-[13px] text-[var(--text-secondary)]"
                >
                    {displayName}
                </span>
            ) : null}
            {modelLabel ? (
                <span
                    data-testid="bot-titlebar-model-badge"
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
                >
                    <span>{modelLabel}</span>
                    {reasoningEffort ? (
                        <span className="text-[var(--text-muted)]">· {reasoningEffort}</span>
                    ) : null}
                </span>
            ) : null}
        </div>
    )
}
