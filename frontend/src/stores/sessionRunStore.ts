import { create } from 'zustand'
import type { ActiveRunInfo } from '@/types/models'
import { useSessionStore } from './sessionStore'

export type SessionRunState = ActiveRunInfo

export interface SessionRunStoreState {
    activeRuns: Record<string, SessionRunState>
    /** Identifies an idle update even when the session was not in activeRuns. */
    lastRemoval?: { sessionId: string }
    setRun: (sessionId: string, state: SessionRunState) => void
    clearRun: (sessionId: string) => void
    hydrate: (runs: SessionRunState[]) => void
}

function isViewingSession(sessionId: string, currentSessionId: string | null): boolean {
    return currentSessionId === sessionId
}

export const useSessionRunStore = create<SessionRunStoreState>((set, get) => ({
    activeRuns: {},
    setRun: (sessionId, runState) => {
        const previousRun = get().activeRuns[sessionId]
        const sessionState = useSessionStore.getState()
        const isViewing = isViewingSession(sessionId, sessionState.currentSessionId)
        // Bot sessions only become unread when the Bot sends new user-visible content,
        // never merely because a background run transitioned to idle or errored silently.
        const isBotSession = Boolean(
            sessionState.sessions.find((session) => session.id === sessionId)?.botId,
        )

        if (runState.status === 'idle') {
            if (!isBotSession && !isViewing && previousRun && previousRun.status !== 'idle') {
                if (previousRun.status === 'error' || runState.error) {
                    useSessionStore.getState().markUnread(sessionId, 'error')
                } else {
                    useSessionStore.getState().markUnread(sessionId, true)
                }
            }
            set((state) => {
                const next = { ...state.activeRuns }
                delete next[sessionId]
                return { activeRuns: next, lastRemoval: { sessionId } }
            })
        } else if (runState.status === 'error') {
            if (!isBotSession && !isViewing) {
                useSessionStore.getState().markUnread(sessionId, 'error')
            }
            set((state) => ({
                activeRuns: {
                    ...state.activeRuns,
                    [sessionId]: runState,
                },
            }))
        } else {
            set((state) => ({
                activeRuns: {
                    ...state.activeRuns,
                    [sessionId]: runState,
                },
            }))
        }
    },
    clearRun: (sessionId) => {
        set((state) => {
            const next = { ...state.activeRuns }
            delete next[sessionId]
            return { activeRuns: next, lastRemoval: { sessionId } }
        })
    },
    hydrate: (runs) => {
        set((state) => {
            const map: Record<string, SessionRunState> = { ...state.activeRuns }
            for (const run of runs) {
                if (run && run.sessionId && run.status !== 'idle') {
                    const existing = map[run.sessionId]
                    // Bootstrap excludes runs changed during the fetch; prompt-build snapshots are authoritative.
                    if (!existing || run.status === 'building-system-prompt' ||
                        existing.status === 'building-system-prompt' ||
                        (run.updatedAt && run.updatedAt >= (existing.updatedAt || 0))) {
                        map[run.sessionId] = run
                    }
                }
            }
            // Prompt builds absent from the snapshot ended; preserve the 2s grace period for other statuses.
            const remoteIds = new Set(runs.map((r) => r?.sessionId).filter(Boolean))
            for (const id of Object.keys(map)) {
                if (!remoteIds.has(id)) {
                    const existing = map[id]
                    if (!existing || existing.status === 'building-system-prompt' ||
                        Date.now() - (existing.updatedAt || 0) > 2000) {
                        delete map[id]
                    }
                }
            }
            return { activeRuns: map }
        })
    },
}))
