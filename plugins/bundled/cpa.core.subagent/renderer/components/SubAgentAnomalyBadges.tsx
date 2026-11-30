import { useEffect, useMemo, useState } from 'react'
import {
    AlertTriangle,
    Clock,
    cn,
    useHostServices,
    useTranslation,
} from '@cpa/plugin-ui'
import type { SubAgentRecord } from '@cpa/plugin-api'
import { detectSubAgentAnomalies } from '../utils/anomalies.js'
import { formatElapsed } from '../utils/elapsed.js'

const EMPTY_ITEMS: readonly any[] = Object.freeze([])

function translateWithFallback(
    t: (key: string, options?: any) => unknown,
    key: string,
    options: Record<string, unknown>,
    fallback: string,
): string {
    const translated = t(key, { ...options, defaultValue: fallback })
    return typeof translated === 'string' && translated !== key
        ? translated
        : fallback
}

function readAgentHistory(
    services: ReturnType<typeof useHostServices>,
    sessionKey: string,
): readonly any[] {
    const chatMessages = services?.chatMessages
    if (!chatMessages || !sessionKey) return EMPTY_ITEMS
    if (typeof chatMessages.getEntries === 'function') {
        const entries = chatMessages.getEntries(sessionKey)
        if (Array.isArray(entries) && entries.length > 0) {
            return entries
        }
    }
    if (typeof chatMessages.getDisplayMessages === 'function') {
        const display = chatMessages.getDisplayMessages(sessionKey)
        if (Array.isArray(display) && display.length > 0) {
            return display
        }
    }
    return EMPTY_ITEMS
}

export interface SubAgentAnomalyBadgesProps {
    agent: Pick<SubAgentRecord, 'id' | 'sessionId' | 'status'> & {
        updatedAt?: number
    }
    fallbackMessages?: readonly any[]
    className?: string
}

export function SubAgentAnomalyBadges({
    agent,
    fallbackMessages,
    className,
}: SubAgentAnomalyBadgesProps) {
    const { t, i18n } = useTranslation()
    const services = useHostServices()
    const sessionKey = agent.sessionId || agent.id
    const isRunning = agent.status === 'running'

    const [historyItems, setHistoryItems] = useState<readonly any[]>(() =>
        readAgentHistory(services, sessionKey),
    )
    const [now, setNow] = useState<number>(() => Date.now())

    useEffect(() => {
        const update = () => {
            setHistoryItems(readAgentHistory(services, sessionKey))
        }
        update()
        if (sessionKey && services?.chatMessages?.subscribeMessages) {
            return services.chatMessages.subscribeMessages(sessionKey, update)
        }
        return undefined
    }, [services, sessionKey, agent.status, agent.updatedAt])

    useEffect(() => {
        if (!isRunning) return
        setNow(Date.now())
        const timer = window.setInterval(() => {
            setNow(Date.now())
        }, 1000)
        return () => window.clearInterval(timer)
    }, [isRunning])

    const sourceItems =
        historyItems.length > 0
            ? historyItems
            : (fallbackMessages && fallbackMessages.length > 0
                  ? fallbackMessages
                  : EMPTY_ITEMS)

    const anomalies = useMemo(
        () => detectSubAgentAnomalies(sourceItems, agent.status, now),
        [sourceItems, agent.status, now],
    )

    if (!anomalies.hasSlowStep && !anomalies.hasConsecutiveToolErrors) {
        return null
    }

    const displayedSlowStepMs = anomalies.isLiveSlowStep
        ? anomalies.liveSlowStepMs
        : (anomalies.historicalSlowStepMs ?? anomalies.slowStepMs)
    const slowTime =
        displayedSlowStepMs !== null
            ? formatElapsed(displayedSlowStepMs, i18n?.resolvedLanguage)
            : ''
    const slowTooltip = anomalies.hasSlowStep
        ? anomalies.isLiveSlowStep
            ? translateWithFallback(
                  t,
                  'subagent.anomaly.slowStepLiveTooltip',
                  { time: slowTime },
                  `Slow step in progress (${slowTime})`,
              )
            : translateWithFallback(
                  t,
                  'subagent.anomaly.slowStepTooltip',
                  { time: slowTime },
                  `Slow step detected (${slowTime})`,
              )
        : ''
    const slowLabel = anomalies.hasSlowStep
        ? translateWithFallback(
              t,
              'subagent.anomaly.slowStepBadge',
              { time: slowTime },
              slowTime,
          )
        : ''

    const errorCount = anomalies.consecutiveToolErrors
    const errorsTooltip = anomalies.hasConsecutiveToolErrors
        ? translateWithFallback(
              t,
              'subagent.anomaly.toolErrorsTooltip',
              { count: errorCount },
              `${errorCount} consecutive tool errors`,
          )
        : ''
    const errorsLabel = anomalies.hasConsecutiveToolErrors
        ? translateWithFallback(
              t,
              'subagent.anomaly.toolErrorsBadge',
              { count: errorCount },
              `${errorCount} err`,
          )
        : ''

    return (
        <span
            data-testid="subagent-anomaly-badges"
            className={cn('inline-flex shrink-0 items-center gap-1', className)}
        >
            {anomalies.hasSlowStep ? (
                <span
                    data-testid="subagent-anomaly-slow-step"
                    data-live={anomalies.isLiveSlowStep ? 'true' : 'false'}
                    role="status"
                    title={slowTooltip}
                    aria-label={slowTooltip}
                    className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-[inherit]',
                        'border-[var(--accent-orange)]/30 bg-[var(--accent-orange)]/10 text-[var(--accent-orange)]',
                    )}
                >
                    <Clock className="size-2.5 shrink-0" aria-hidden />
                    <span>{slowLabel}</span>
                </span>
            ) : null}
            {anomalies.hasConsecutiveToolErrors ? (
                <span
                    data-testid="subagent-anomaly-tool-errors"
                    role="status"
                    title={errorsTooltip}
                    aria-label={errorsTooltip}
                    className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-[inherit]',
                        'border-[var(--accent-red)]/30 bg-[var(--accent-red)]/10 text-[var(--accent-red)]',
                    )}
                >
                    <AlertTriangle className="size-2.5 shrink-0" aria-hidden />
                    <span>{errorsLabel}</span>
                </span>
            ) : null}
        </span>
    )
}
