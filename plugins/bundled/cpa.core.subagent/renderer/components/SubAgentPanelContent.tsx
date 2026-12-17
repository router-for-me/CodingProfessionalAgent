import React, { useMemo, useState } from 'react'
import { isSubAgentCleared } from '@cpa/plugin-api'
import {
    useTranslation,
    useHostServices,
    useSessions,
    useSubAgents,
    useSubAgentFocusedId,
    useClearablePreCompactionSubAgentCount,
    cn,
} from '@cpa/plugin-ui'
import { SubAgentConversation } from './SubAgentConversation.js'
import { SubAgentList } from './SubAgentList.js'

export interface SubAgentPanelContentProps {
    sessionId?: string
}

/**
 * Subagent list or conversation view rendered inside the right panel slot.
 */
export function SubAgentPanelContent({
    sessionId = '',
}: SubAgentPanelContentProps): React.ReactNode {
    const { t } = useTranslation()
    const services = useHostServices()
    const sessions = useSessions()
    const agents = useSubAgents(sessionId)
    const focusedId = useSubAgentFocusedId(sessionId)
    const [clearing, setClearing] = useState(false)

    const visibleAgents = useMemo(
        () => agents.filter((agent) => !isSubAgentCleared(agent)),
        [agents],
    )
    const currentSession = useMemo(
        () => (sessionId ? sessions.find((item) => item.id === sessionId) ?? null : null),
        [sessions, sessionId],
    )
    const isBotSession = Boolean(currentSession?.botId)
    const clearableCount = useClearablePreCompactionSubAgentCount(
        isBotSession && sessionId ? sessionId : undefined,
    )

    const focused = focusedId
        ? visibleAgents.find((agent) => agent.id === focusedId)
        : undefined

    const handleClear = async () => {
        if (!isBotSession || !sessionId || clearing || clearableCount === 0) return
        if (typeof services?.subAgents?.clearPreCompactionCompleted !== 'function') return
        setClearing(true)
        try {
            await services.subAgents.clearPreCompactionCompleted(sessionId)
        } catch (error) {
            console.error('[SubAgentPanelContent] Failed to clear pre-compaction subagents:', error)
        } finally {
            setClearing(false)
        }
    }

    if (focused) {
        return (
            <SubAgentConversation
                sessionId={sessionId}
                agent={focused}
                onBack={() => services?.subAgents?.focusTab?.(sessionId, null)}
            />
        )
    }

    const clearDisabled = clearing || clearableCount === 0

    return (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
            <div className="mb-2 flex items-center justify-between gap-2 px-2">
                <p className="min-w-0 truncate text-[12px] font-medium text-[var(--text-secondary)]">
                    {t('subagent.title')}
                </p>
                {isBotSession ? (
                    <button
                        type="button"
                        data-testid="subagent-clear-button"
                        disabled={clearDisabled}
                        onClick={() => void handleClear()}
                        title={
                            clearableCount > 0
                                ? t('subagent.clearPreCompactionTooltip')
                                : t('subagent.clearPreCompactionEmptyTooltip')
                        }
                        className={cn(
                            'shrink-0 rounded px-1.5 py-0.5 font-[inherit] text-[12px] transition-colors select-none',
                            clearDisabled
                                ? 'cursor-not-allowed text-[var(--text-muted)] opacity-50'
                                : 'cursor-pointer text-[var(--text-secondary)] hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]',
                        )}
                    >
                        {t('subagent.clear')}
                    </button>
                ) : null}
            </div>
            <SubAgentList
                agents={visibleAgents}
                onSelect={(agentId) => services?.subAgents?.openTab?.(sessionId, agentId)}
            />
        </div>
    )
}
