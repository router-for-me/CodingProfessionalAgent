import { useMemo } from 'react'
import { cn, useModelCatalog, useSessions, useTranslation } from '@cpa/plugin-ui'
import { hasBotConnectionError } from '../../shared/botTypes.js'
import { useBotStore } from '../stores/botStore.js'
import { formatBotReasoningEffortLabel } from '../utils/reasoningLabels.js'

export interface BotTitleBarHeaderProps {
    sessionId?: string | null
    sessionTitle?: string | null
}

/**
 * Titlebar header contribution for Bot sessions displaying the Bot name
 * followed by its bound model, reasoning effort badge, and upstream connection status dot.
 */
export function BotTitleBarHeader({ sessionId, sessionTitle }: BotTitleBarHeaderProps) {
    const { t } = useTranslation()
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
    const matchedModel = modelId ? models.find((m) => m.id === modelId) : undefined
    const modelLabel = modelId ? (matchedModel?.label ?? modelId) : ''
    const reasoningLabel = reasoningEffort
        ? formatBotReasoningEffortLabel(reasoningEffort, matchedModel, t)
        : ''
    const hasConnectionError = hasBotConnectionError(bot)
    const connectionTooltip = hasConnectionError
        ? t('bot.connection.failedWithError', {
              error: bot?.lastError ?? '',
              defaultValue: bot?.lastError
                  ? `Connection failed: ${bot.lastError}`
                  : 'Connection failed',
          })
        : t('bot.connection.connected', {
              defaultValue: 'Connected',
          })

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
                <div className="inline-flex shrink-0 items-center gap-1.5">
                    <span
                        data-testid="bot-titlebar-model-badge"
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
                    >
                        <span>{modelLabel}</span>
                        {reasoningLabel ? (
                            <span className="text-[var(--text-muted)]">· {reasoningLabel}</span>
                        ) : null}
                    </span>
                    <span
                        data-testid="bot-titlebar-connection-dot"
                        data-status={hasConnectionError ? 'error' : 'connected'}
                        data-no-drag
                        role="status"
                        aria-label={connectionTooltip}
                        title={connectionTooltip}
                        className={cn(
                            'inline-block size-2 shrink-0 rounded-full',
                            hasConnectionError
                                ? 'bg-[var(--accent-red,#ef4444)] ring-2 ring-[var(--accent-red,#ef4444)]/20'
                                : 'bg-[var(--accent-green,#22c55e)] ring-2 ring-[var(--accent-green,#22c55e)]/20',
                        )}
                    />
                </div>
            ) : null}
        </div>
    )
}
