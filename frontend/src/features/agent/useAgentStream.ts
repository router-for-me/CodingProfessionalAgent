/**
 * Single-flight agent stream hook.
 * Service is injected via React context (production CLIProxyAPIAgentService).
 * Per-service external store (WeakMap) keeps Home/Chat consumers in sync while
 * isolating multiple AgentServiceProvider trees.
 */

import { isBrowserEnvironment, isMobileBrowser } from '@/lib/platform'
import { getHashRoutePathname } from '@cpa/plugin-ui'
import { subscribeMessageEvents } from '@/application/events/messageEvents'
import { getHostBridge, subscribeHostNativeEvents, onHostReconnect } from '@/application/services/hostTransport'
import { registerHostAgentController } from '@/application/services/createHostServices'
import type { SessionDelegateRunRequest } from '@/features/agent-runtime/native/types'
import { clearForkedSessionPromptState, isForkedSession, waitForForkedSessionPrompt } from '@/features/agent-runtime/session/forkSession'
import {
    createContext,
    createElement,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useSyncExternalStore,
    type ReactNode,
} from 'react'
import { createId } from '@/lib/id'
import { getProjectPaths } from '@/lib/projectPaths'
import { deriveSessionTitle } from '@/lib/title'
import { createAgentEventAdapter } from '@/features/agent-runtime/ui/eventAdapter'
import type { AgentRunEvent } from '@/features/agent-runtime/agent/types'
import { broadcastStreamEvent } from './streamSnapshot'
import {
    collectSpawnAgentToolCallIds,
    isLinkedSubAgent,
    type SubAgentAsyncSettledEvent,
    type SubAgentContextMetrics,
} from '@/features/agent-runtime/host/SubAgentHost'
import type { SessionRunFinishMeta, SessionRunPolicy, SubAgentRecord, SubagentRole } from '@cpa/plugin-api'
import { HookProvider } from '@/features/agent-runtime/providers/HookProvider'
import {
    isSessionResumable,
    isSubAgentUnfinished,
    cleanUnfinishedEntries,
    subAgentParentCallState,
} from '@/features/agent-runtime/session/unfinished'
import type {
    AssistantEntry,
    ContentBlock,
    ConversationEntry,
    UserEntry,
} from '@/features/agent-runtime/session/types'
import type { Skill, PromptTemplate } from '@cpa/plugin-sdk'
import { useMessageStore } from '@/stores/messageStore'
import {
    hasNewVisibleBotReply,
    hasRenderableVisibleBotToolArgs,
    hasVisibleBotAssistantTextOrError,
    isBotInteractiveVisibleToolName,
    snapshotVisibleBotReplies,
} from '@/features/agent-runtime/session/projection'
import {
    allowPreRunSessionFlush,
    deleteSessionEntries,
    ensureSessionSnapshot,
    ensureSessionLoadedStrict,
    flushPendingPersistence,
    flushPendingSettingsSaves,
    hasUnsavedSessionHistory,
    hasPendingSessionMetadata,
    recordDeferredRemoteSessionMetadata,
    schedulePersist,
    syncBotSessionUnreadMeta,
    awaitSessionWakeBarrier,
    withSuppressedPersistence,
} from '@/application/services/persistenceService'
import {
    recoverWorktreeRunPolicy,
    type WorktreeRunPolicy,
} from '@/features/agent-runtime/context/worktreeMode'
import type { ModelCatalogEntry } from '@/features/models/types'
import { useModelCatalogStore } from '@/stores/modelCatalogStore'
import { useProjectStore } from '@/stores/projectStore'
import type { Session } from '@/types/models'
import { useSessionStore } from '@/stores/sessionStore'
import { useSessionRunStore } from '@/stores/sessionRunStore'
import { useSystemPromptBuildStore } from '@/stores/systemPromptBuildStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSubAgentStore } from '@/stores/subAgentStore'
import { useWorktreeSetupStore } from '@/stores/worktreeSetupStore'
import { useUiStore } from '@/stores/uiStore'
import type { AgentRunStatus, ComposerImage, ComposerRunStatus, EntryVisibility } from '@cpa/plugin-api'
import i18n from '@/i18n'
import type { AgentService } from './AgentService'
import {
    AgentPreflightError,
    type PreparedAgentRun,
} from './types'
import type { QuickActionKind } from './templates'

export const AgentServiceContext = createContext<AgentService | null>(null)

export function AgentServiceProvider(props: {
    service: AgentService | null
    children?: ReactNode
}) {
    return createElement(
        AgentServiceContext.Provider,
        { value: props.service },
        props.children,
    )
}

export function useAgentService(): AgentService | null {
    return useContext(AgentServiceContext)
}

export type AgentSendPayload = {
    text: string
    skillReferences?: { start: number; name: string }[]
    images?: readonly ComposerImage[]
    kind?: QuickActionKind
    /** Pending project selection — hook creates session after preflight only. */
    projectId?: string | null
    scheduleId?: string | null
    botId?: string | null
    parentSessionId?: string | null
    branch?: string | null
    workLocation?: 'local' | 'worktree'
    environmentId?: string | null
    /** Explicit session target used when resending an edited history entry. */
    sessionId?: string | null
    /** Existing user entry to replace; all later context is discarded. */
    editMessageId?: string
    userEntryId?: string
    requestId?: string
    queuedUserEntryIds?: string[]
    /** Original retry start time, preserved across worktree setup and delegation. */
    userEntryCreatedAt?: number
    /** Explicit from-0 session creation intent captured prior to browser optimistic writes. */
    isNewSession?: boolean
    followUpMode?: 'steer' | 'queue'
    isQueuedExecution?: boolean
    modelId?: string
    reasoningEffort?: string
    speed?: Session['speed']
    /** Optional active execution lease token (e.g., Bot claimToken). */
    claimToken?: string
    /** Optional standalone working directory enabling tools without project binding. */
    workingDirectory?: string | null
    /** When true, explicitly clear inherited project/worktree/environment draft context. */
    clearProjectContext?: boolean
    /** Optional main-agent tool allowlist. */
    allowedToolNames?: readonly string[]
    /** Optional custom base system prompt replacing default / SYSTEM.md. */
    customSystemPrompt?: string
    /** Optional prompt appended after base system prompt. */
    appendSystemPrompt?: string
    /** Optional revision key for custom system prompts to invalidate cached enhanced prompts. */
    systemPromptRevision?: string
    /** Optional numeric prompt revision verified atomically by SQLite during SessionSetSystemPrompt. */
    expectedPromptRevision?: number
    /** Skip global SYSTEM.md / APPEND_SYSTEM.md while retaining global AGENTS.md. */
    ignoreGlobalSystemFiles?: boolean
    /** Optional explicit approval override (e.g. false for autonomous bots). */
    requestApproval?: boolean
    /** Optional per-run retry delay schedule overriding AgentLoop default. */
    retryDelaysMs?: readonly number[]
    /** When true, retry all non-aborted model/enhancement errors according to retryDelaysMs. */
    retryOnAllErrors?: boolean
    /** Optional visibility tag stamped onto entries created in this turn. */
    turnVisibility?: EntryVisibility
    /** Optional visibility stamped specifically on the created user entry (defaults to turnVisibility). */
    userEntryVisibility?: EntryVisibility
    /** Optional trigger source forwarded to BeforeSessionRun hooks. */
    trigger?: 'user' | 'bot' | 'subagent-callback'
    /** Stable delivery IDs of async subagent callbacks committed into this turn's UserEntry. */
    subagentCallbackDeliveryIds?: string[]
    /** Controls whether subagents execute synchronously or asynchronously in the background. */
    subagentExecutionMode?: 'sync' | 'async'
    /** When true, ensures subagent orchestration remains enabled for this run. */
    ensureSubagentsEnabled?: boolean
    /** Optional session-scoped subagent role presets overriding global subagent roles. */
    subagentRoles?: readonly SubagentRole[]
    /** When true, preserves the session's existing title and keeps the title tool as a no-op for this run. */
    preserveTitle?: boolean
    /** When false, avoids overwriting project entity default workLocation/environmentId. */
    updateProjectDefaults?: boolean
    onSessionAccepted?: (sessionId: string) => void
    onRunFinish?: (succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => void | Promise<void>
}

export type AgentSendOptions = {
    kind?: QuickActionKind
    /** Called after session and user entry creation, before worktree setup completes. */
    onSessionAccepted?: (sessionId: string) => void
}

export type StreamSnapshot = {
    isStreaming: boolean
    runStatus: ComposerRunStatus
    sessionId: string | null
    runId: string | null
    skills: readonly Skill[]
    prompts: readonly PromptTemplate[]
    lastDiagnostics: readonly string[]
}

export type SessionRunFlight = {
    sessionId: string
    runId: string
    runStatus: ComposerRunStatus
    abortController: AbortController
    flightToken: number
    terminal?: { delivery: Promise<void>; succeeded: boolean; errorMessage?: string }
}

type PendingPreflight = {
    token: number
    abortController: AbortController
    targetSessionId: string | null
}

type InitialPromptRetry = NonNullable<SessionDelegateRunRequest['initialPromptRetry']>

type ServiceRuntime = {
    runs: Map<string, SessionRunFlight>
    pendingPreflights: Map<number, PendingPreflight>
    inFlightResumes: Set<string>
    pendingSteers: Map<string, UserEntry[]>
    sessionQueues: Map<string, Array<{ entry: UserEntry; payload: AgentSendPayload; options?: AgentSendOptions }>>
    pendingDelegateRuns: SessionDelegateRunRequest[]
    inFlightDelegateRuns: Set<string>
    completedDelegateRuns: Set<string>
    flightFinishCallbacks: Map<number, Array<(succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => void | Promise<void>>>
    flightToken: number
    listeners: Set<() => void>
    /** True after disposeAgentRuntime — blocks late prepare session submit. */
    disposed: boolean
    hostedRunIds: Set<string>
    pendingTakeoverAborts: Set<string>
    inFlightTakeoverRunIds: Set<string>
    deletedSessionIds: Set<string>
    pendingSteerCallbacks: Map<string, Array<(succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => void | Promise<void>>>
    pendingSteerItems: Map<string, { entry: UserEntry; payload: AgentSendPayload; options?: AgentSendOptions }>
    pendingSubAgentCallbacks: Map<string, SubAgentAsyncSettledEvent[]>
    durablePendingSubAgentCallbacks: Map<string, Map<string, SubAgentAsyncSettledEvent>>
    pendingDurableWriteKeys: Map<string, Set<string>>
    unhydratedSubAgentCallbacks: Map<string, SubAgentAsyncSettledEvent[]>
    inFlightSubAgentCallbacks: Map<string, Map<string, SubAgentAsyncSettledEvent>>
    subAgentCallbackRetryTimers: Map<string, ReturnType<typeof setTimeout>>
    subAgentCallbackRetryAttempts: Map<string, number>
    subAgentCallbackSessionEpoch: Map<string, number>
    subAgentCallbackMicrotaskScheduled: Set<string>
    pendingCallbacksHydrated: boolean
    pendingCallbacksKvLoaded: boolean
    pendingCallbacksKvLoadPromise: Promise<void> | null
    clearedCallbackSessionIdsBeforeLoad: Set<string>
    cancelledSubAgentCallbackKeys: Set<string>
    pendingCallbacksPersistChain: Promise<void>
    pendingCallbacksMutationVersion: number
    pendingCallbacksPersistedVersion: number
    pendingCallbacksPersistRetryTimer?: ReturnType<typeof setTimeout>
    pendingCallbacksPersistRetryAttempt: number
    pendingCallbacksHydrateRetryTimer?: ReturnType<typeof setTimeout>
    pendingCallbacksHydrateRetryAttempt?: number
    pendingCallbacksSessionUnsub?: () => void
    skills: readonly Skill[]
    prompts: readonly PromptTemplate[]
    lastDiagnostics: readonly string[]
    snapshotCache: Map<string, StreamSnapshot>
    sendHandler?: (
        input: string | AgentSendPayload,
        opts?: AgentSendOptions,
    ) => Promise<string | null>
    sendInternalHandler?: (
        payload: AgentSendPayload,
        opts?: AgentSendOptions,
    ) => Promise<string | null>
    compactHandler?: (focus: string, sessionId?: string) => Promise<void>
    resumeHandler?: (
        sessionId?: string,
        onRunFinish?: (succeeded: boolean) => void,
        initialPromptRetry?: InitialPromptRetry,
    ) => Promise<string | null>
}

const IDLE_SNAPSHOT: StreamSnapshot = {
    isStreaming: false,
    runStatus: 'idle',
    sessionId: null,
    runId: null,
    skills: [],
    prompts: [],
    lastDiagnostics: [],
}

const MAX_HOSTED_RUN_IDS = 2048

function rememberHostedRunId(rt: ServiceRuntime, runId: string): void {
    if (!runId) return
    rt.hostedRunIds.delete(runId)
    rt.hostedRunIds.add(runId)
    while (rt.hostedRunIds.size > MAX_HOSTED_RUN_IDS) {
        const oldest = rt.hostedRunIds.values().next().value
        if (typeof oldest !== 'string') break
        rt.hostedRunIds.delete(oldest)
    }
}

function prepareStreamEventForBroadcast(event: AgentRunEvent): AgentRunEvent {
    if (event.type !== 'assistant-update' || !('partial' in event.streamEvent)) {
        return event
    }
    const streamEvent = { ...event.streamEvent } as Record<string, unknown>
    delete streamEvent.partial
    return {
        ...event,
        streamEvent: streamEvent as typeof event.streamEvent,
    }
}

function getCacheKey(scopedSessionId?: string | null): string {
    if (scopedSessionId === null) return '__null__'
    if (typeof scopedSessionId === 'string') return scopedSessionId
    const currentSessionId = useSessionStore.getState().currentSessionId
    return currentSessionId ? `__current__:${currentSessionId}` : '__unscoped__'
}

function getSnapshotForSession(
    rt: ServiceRuntime,
    scopedSessionId?: string | null,
): StreamSnapshot {
    const key = getCacheKey(scopedSessionId)
    const cached = rt.snapshotCache.get(key)
    if (cached) return cached

    let snap: StreamSnapshot

    if (scopedSessionId === null) {
        let hasPending = false
        for (const p of rt.pendingPreflights.values()) {
            if (p.targetSessionId === null) {
                hasPending = true
                break
            }
        }
        snap = {
            isStreaming: hasPending,
            runStatus: hasPending ? 'loading-resources' : 'idle',
            sessionId: null,
            runId: null,
            skills: rt.skills,
            prompts: rt.prompts,
            lastDiagnostics: rt.lastDiagnostics,
        }
    } else if (typeof scopedSessionId === 'string') {
        const flight = rt.runs.get(scopedSessionId)
        if (flight) {
            snap = {
                isStreaming: true,
                runStatus: flight.runStatus,
                sessionId: flight.sessionId,
                runId: flight.runId,
                skills: rt.skills,
                prompts: rt.prompts,
                lastDiagnostics: rt.lastDiagnostics,
            }
        } else {
            let hasPending = rt.inFlightResumes.has(scopedSessionId)
            if (!hasPending) {
                for (const p of rt.pendingPreflights.values()) {
                    if (p.targetSessionId === scopedSessionId) {
                        hasPending = true
                        break
                    }
                }
            }
            snap = {
                isStreaming: hasPending,
                runStatus: hasPending ? 'loading-resources' : 'idle',
                sessionId: scopedSessionId,
                runId: null,
                skills: rt.skills,
                prompts: rt.prompts,
                lastDiagnostics: rt.lastDiagnostics,
            }
        }
    } else {
        // scopedSessionId is undefined (legacy / unscoped hook)
        const currentSessionId = useSessionStore.getState().currentSessionId
        if (currentSessionId) {
            const flight = rt.runs.get(currentSessionId)
            if (flight) {
                snap = {
                    isStreaming: true,
                    runStatus: flight.runStatus,
                    sessionId: flight.sessionId,
                    runId: flight.runId,
                    skills: rt.skills,
                    prompts: rt.prompts,
                    lastDiagnostics: rt.lastDiagnostics,
                }
            } else {
                let hasPending = rt.inFlightResumes.has(currentSessionId)
                if (!hasPending) {
                    for (const p of rt.pendingPreflights.values()) {
                        if (p.targetSessionId === currentSessionId) {
                            hasPending = true
                            break
                        }
                    }
                }
                snap = {
                    isStreaming: hasPending,
                    runStatus: hasPending ? 'loading-resources' : 'idle',
                    sessionId: hasPending ? currentSessionId : null,
                    runId: null,
                    skills: rt.skills,
                    prompts: rt.prompts,
                    lastDiagnostics: rt.lastDiagnostics,
                }
            }
        } else {
            const firstFlight = rt.runs.values().next().value
            if (firstFlight) {
                snap = {
                    isStreaming: true,
                    runStatus: firstFlight.runStatus,
                    sessionId: firstFlight.sessionId,
                    runId: firstFlight.runId,
                    skills: rt.skills,
                    prompts: rt.prompts,
                    lastDiagnostics: rt.lastDiagnostics,
                }
            } else {
                const firstPending = rt.pendingPreflights.values().next().value
                const firstResuming = rt.inFlightResumes.values().next().value as string | undefined
                if (firstPending || firstResuming) {
                    snap = {
                        isStreaming: true,
                        runStatus: 'loading-resources',
                        sessionId: firstPending ? firstPending.targetSessionId : firstResuming!,
                        runId: null,
                        skills: rt.skills,
                        prompts: rt.prompts,
                        lastDiagnostics: rt.lastDiagnostics,
                    }
                } else {
                    snap = {
                        isStreaming: false,
                        runStatus: 'idle',
                        sessionId: null,
                        runId: null,
                        skills: rt.skills,
                        prompts: rt.prompts,
                        lastDiagnostics: rt.lastDiagnostics,
                    }
                }
            }
        }
    }

    rt.snapshotCache.set(key, snap)
    return snap
}

/** Per-service runtime store — never module-global across providers. */
const runtimes = new WeakMap<AgentService, ServiceRuntime>()

/** One host subscription per service so Home/Chat/AppShell do not double-apply. */
const hostBindings = new WeakSet<AgentService>()
const nativeBindings = new WeakSet<AgentService>()
const nativeUnsubscribes = new WeakMap<AgentService, () => void>()

function isActivelyViewingSession(sessionId: string): boolean {
    if (useSessionStore.getState().currentSessionId === sessionId) return true
    return typeof window !== 'undefined' && getHashRoutePathname() === `/chat/${sessionId}`
}

interface BotReplyBaselineTracker {
    refreshIfViewing: () => void
    hasUnreadReply: (entries: readonly ConversationEntry[]) => boolean
    dispose: () => void
}

function createBotReplyBaselineTracker(sessionId: string): BotReplyBaselineTracker {
    let baseline = useMessageStore.getState().getEntriesSnapshot(sessionId)
    let prevCurrentId = useSessionStore.getState().currentSessionId
    const refresh = () => {
        baseline = useMessageStore.getState().getEntriesSnapshot(sessionId)
    }
    const refreshIfViewing = () => {
        if (isActivelyViewingSession(sessionId)) {
            refresh()
        }
    }
    const unsubscribe = useSessionStore.subscribe((state) => {
        const nextCurrentId = state.currentSessionId
        if (nextCurrentId !== prevCurrentId) {
            // Capture everything the user saw upon entering or right before leaving the Bot session.
            if (nextCurrentId === sessionId || prevCurrentId === sessionId) {
                refresh()
            }
            prevCurrentId = nextCurrentId
        }
    })
    return {
        refreshIfViewing,
        hasUnreadReply: (entries) => entries !== baseline && hasNewVisibleBotReply(snapshotVisibleBotReplies(baseline), entries),
        dispose: () => {
            unsubscribe()
        },
    }
}

function bindNativeSync(service: AgentService): void {
    if (nativeBindings.has(service)) return
    nativeBindings.add(service)

    const adapter = createAgentEventAdapter(useMessageStore)
    const rt = getRuntime(service)
    // Tracks interactive Bot tool calls (e.g. ask) that provisionally marked an unread
    // session so an immediate validation/execution error rolls back the local unread flag.
    const provisionalRemoteUnreadTools = new Map<string, Set<string>>()

    const unsubscribe = subscribeHostNativeEvents((nativeEvent) => {
        if (!nativeEvent || !nativeEvent.kind || !nativeEvent.data) return

        if (nativeEvent.kind === 'session:run-status') {
            try {
                const { sessionId, runId, status } = JSON.parse(nativeEvent.data)
                if (status === 'idle' && sessionId && runId && !rt.hostedRunIds.has(runId)) {
                    adapter.releaseIdleRun(sessionId, runId)
                }
            } catch {
                // Ignore malformed status updates.
            }
        } else if (nativeEvent.kind === 'session:stream-event') {
            try {
                const parsed = JSON.parse(nativeEvent.data) as {
                    sessionId?: string
                    runId?: string
                    event?: AgentRunEvent
                }
                if (!parsed.sessionId || !parsed.event || !parsed.runId) return

                if (rt.hostedRunIds.has(parsed.runId)) {
                    return // Ignore self-echo from runs hosted by this client (even after flight is released)
                }

                const event = parsed.event
                const eventSessionId =
                    'sessionId' in event && typeof event.sessionId === 'string' && event.sessionId
                        ? event.sessionId
                        : parsed.sessionId
                if (rt.deletedSessionIds.has(parsed.sessionId) || rt.deletedSessionIds.has(eventSessionId)) {
                    return
                }
                const currentSessionId = useSessionStore.getState().currentSessionId
                const isCurrentSession = currentSessionId === parsed.sessionId
                if (event.type === 'error' && isEnhancementFailure(event.preflightCode)) {
                    withSuppressedPersistence(() => {
                        adapter.apply(event)
                        recordEnhancementFailure(event)
                        if (!isCurrentSession) {
                            const targetSession = useSessionStore
                                .getState()
                                .sessions.find((s) => s.id === parsed.sessionId)
                            if (targetSession?.botId) {
                                useSessionStore.getState().markUnread(parsed.sessionId!, 'error')
                            }
                        }
                    })
                    const activeRun = useSessionRunStore.getState().activeRuns[parsed.sessionId]
                    if (activeRun?.clientId === 'browser-local' && activeRun.runId.startsWith('delegated-')) {
                        useSessionRunStore.getState().clearRun(parsed.sessionId)
                    }
                    useUiStore.getState().pushToast(String(i18n.t(`agent.preflight.${event.preflightCode}`, { defaultValue: event.message })))
                    return
                }
                if (!isCurrentSession) {
                    const targetSession = useSessionStore
                        .getState()
                        .sessions.find((s) => s.id === parsed.sessionId)
                    if (targetSession?.botId) {
                        if (
                            event.type === 'assistant-end' &&
                            hasVisibleBotAssistantTextOrError(event.entry)
                        ) {
                            provisionalRemoteUnreadTools.delete(parsed.sessionId)
                            const isVisibleError =
                                event.entry.status === 'error' ||
                                Boolean(
                                    typeof event.entry.errorMessage === 'string' &&
                                        event.entry.errorMessage.trim().length > 0,
                                )
                            if (isVisibleError) {
                                withSuppressedPersistence(() => {
                                    useSessionStore.getState().markUnread(parsed.sessionId!, 'error')
                                })
                            } else if (targetSession.unread !== 'error') {
                                withSuppressedPersistence(() => {
                                    useSessionStore.getState().markUnread(parsed.sessionId!, true)
                                })
                            }
                        } else if (
                            event.type === 'tool-start' &&
                            isBotInteractiveVisibleToolName(event.toolName) &&
                            hasRenderableVisibleBotToolArgs(event.toolName, event.args) &&
                            targetSession.unread !== 'error'
                        ) {
                            if (!targetSession.unread && event.toolCallId) {
                                let pending = provisionalRemoteUnreadTools.get(parsed.sessionId)
                                if (!pending) {
                                    pending = new Set()
                                    provisionalRemoteUnreadTools.set(parsed.sessionId, pending)
                                }
                                pending.add(event.toolCallId)
                            }
                            withSuppressedPersistence(() => {
                                useSessionStore.getState().markUnread(parsed.sessionId!, true)
                            })
                        } else if (event.type === 'tool-end') {
                            const failed = Boolean(
                                event.isError ||
                                    event.result?.isError ||
                                    event.entry?.isError,
                            )
                            const pending = provisionalRemoteUnreadTools.get(parsed.sessionId)
                            if (failed) {
                                if (pending && event.toolCallId && pending.delete(event.toolCallId)) {
                                    if (pending.size === 0) {
                                        provisionalRemoteUnreadTools.delete(parsed.sessionId)
                                        const manuallyUnread = useSessionStore
                                            .getState()
                                            .manuallyMarkedUnreadSessionIds.includes(parsed.sessionId)
                                        if (targetSession.unread === true && !manuallyUnread) {
                                            withSuppressedPersistence(() => {
                                                useSessionStore.getState().markRead(parsed.sessionId!)
                                            })
                                        }
                                    }
                                }
                            } else {
                                if (pending && event.toolCallId && pending.has(event.toolCallId)) {
                                    // Provisional interactive tool succeeded; clear tracking so a later failed call can roll back cleanly.
                                    provisionalRemoteUnreadTools.delete(parsed.sessionId)
                                }
                                const deliveredDetails =
                                    event.result?.displayMetadata ??
                                    event.entry?.displayMetadata ??
                                    event.result?.details
                                if (
                                    hasRenderableVisibleBotToolArgs(
                                        event.toolName,
                                        undefined,
                                        deliveredDetails,
                                    )
                                ) {
                                    provisionalRemoteUnreadTools.delete(parsed.sessionId)
                                    if (targetSession.unread !== 'error') {
                                        withSuppressedPersistence(() => {
                                            useSessionStore.getState().markUnread(parsed.sessionId!, true)
                                        })
                                    }
                                }
                            }
                        } else if (event.type === 'agent-end') {
                            provisionalRemoteUnreadTools.delete(parsed.sessionId)
                        }
                    }
                } else {
                    provisionalRemoteUnreadTools.delete(parsed.sessionId)
                }
                const isKnownSubAgent = useSubAgentStore
                    .getState()
                    .agents.some(
                        (a) =>
                            a.sessionId === parsed.sessionId ||
                            a.id === parsed.sessionId,
                    )
                const isSubAgentOfCurrent =
                    Boolean(currentSessionId) &&
                    useSubAgentStore
                        .getState()
                        .agents.some(
                            (a) =>
                                (a.sessionId === parsed.sessionId ||
                                    a.id === parsed.sessionId) &&
                                a.parentSessionId === currentSessionId,
                        )

                if (!isCurrentSession && !isKnownSubAgent && !isSubAgentOfCurrent) {
                    return
                }

                withSuppressedPersistence(() => {
                    adapter.apply(parsed.event!)
                })
            } catch {
                // Ignore JSON parse error
            }
        } else if (nativeEvent.kind === 'session:meta-updated') {
            try {
                const sessionItem = JSON.parse(nativeEvent.data) as Session
                if (sessionItem && sessionItem.id) {
                    if (rt.deletedSessionIds.has(sessionItem.id)) {
                        return
                    }
                    const isViewingUnreadBot = Boolean(
                        sessionItem.botId &&
                            sessionItem.unread &&
                            isActivelyViewingSession(sessionItem.id) &&
                            !useSessionStore
                                .getState()
                                .manuallyMarkedUnreadSessionIds.includes(sessionItem.id),
                    )
                    if (!hasPendingSessionMetadata(sessionItem.id)) {
                        withSuppressedPersistence(() => {
                            useSessionStore.getState().upsertRemoteSession(sessionItem)
                        })
                    } else {
                        recordDeferredRemoteSessionMetadata(sessionItem)
                    }
                    if (isViewingUnreadBot) {
                        syncBotSessionUnreadMeta(sessionItem.id, false)
                    }
                }
            } catch {
                // Ignore JSON parse error
            }
        } else if (nativeEvent.kind === 'session:subagent-state') {
            try {
                const parsed = JSON.parse(nativeEvent.data) as {
                    parentSessionId?: string
                    agents?: SubAgentRecord[]
                }
                if (parsed.agents && Array.isArray(parsed.agents)) {
                    service.subAgents?.syncClearedFromRemote?.(parsed.agents)
                    withSuppressedPersistence(() => useSubAgentStore.getState().mergeHostAgents(parsed.agents!))
                }
            } catch {
                // Ignore JSON parse error
            }
        } else if (nativeEvent.kind === 'session:abort-run') {
            try {
                const parsed = JSON.parse(nativeEvent.data) as {
                    sessionId?: string
                }
                if (!parsed.sessionId) return

                // Swallow exactly the first abort-run after this client initiated a takeover
                if (rt.pendingTakeoverAborts.delete(parsed.sessionId)) {
                    return
                }

                handleSessionAbort(rt, service, parsed.sessionId)
            } catch {
                // Ignore JSON parse error
            }
        } else if (nativeEvent.kind === 'session:deleted') {
            try {
                const parsed = JSON.parse(nativeEvent.data) as {
                    sessionId?: string
                }
                if (parsed.sessionId) {
                    handleSessionDeleted(rt, service, parsed.sessionId)
                }
            } catch {
                // Ignore JSON parse error
            }
        } else if (nativeEvent.kind === 'session:delegate-run') {
            if (!isBrowserEnvironment()) {
                try {
                    const req = JSON.parse(
                        nativeEvent.data,
                    ) as SessionDelegateRunRequest
                    if (
                        req &&
                        (req.action === 'compact' ||
                            req.action === 'resume' ||
                            req.text?.trim() ||
                            (req.images && req.images.length > 0))
                    ) {
                        if (!rt.sendHandler) {
                            rt.pendingDelegateRuns.push(req)
                        } else {
                            void queueDelegateRun(rt, req)
                        }
                    }
                } catch {
                    // Ignore JSON parse error
                }
            }
        }
    })

    let prevSessionIds = new Set(useSessionStore.getState().sessions.map((s) => s.id))
    const unsubscribeSessionStore = useSessionStore.subscribe((state) => {
        const currentIds = new Set(state.sessions.map((s) => s.id))
        for (const prevId of prevSessionIds) {
            if (!currentIds.has(prevId) && !rt.deletedSessionIds.has(prevId)) {
                if (rt.runs.has(prevId)) {
                    handleSessionDeleted(rt, service, prevId)
                } else {
                    rt.deletedSessionIds.add(prevId)
                    while (rt.deletedSessionIds.size > 1000) {
                        const oldest = rt.deletedSessionIds.values().next().value
                        if (oldest) rt.deletedSessionIds.delete(oldest)
                        else break
                    }
                    useSystemPromptBuildStore.getState().clearSession(prevId)
                    useUiStore.getState().clearSessionComposerDraft(prevId)
                }
            }
        }
        for (const id of currentIds) {
            if (!prevSessionIds.has(id)) {
                rt.deletedSessionIds.delete(id)
            }
        }
        prevSessionIds = currentIds
    })

    const unsubscribeEvictions = subscribeMessageEvents((event) => {
        if (event.type === 'session-evicted' && !hasUnsavedSessionHistory(event.sessionId)) {
            service.subAgents?.evictIdleSession(event.sessionId)
        }
    })
    nativeUnsubscribes.set(service, () => {
        if (typeof unsubscribe === 'function') {
            unsubscribe()
        }
        unsubscribeSessionStore()
        unsubscribeEvictions()
    })
}

function pruneHistoricalSubAgents(
    service: AgentService,
    parentSessionId: string,
    keptEntries: readonly ConversationEntry[],
): void {
    const keepIds = collectSpawnAgentToolCallIds(keptEntries)
    const current = useSubAgentStore.getState().agents
    const removedFromStore = current.filter(
        (agent) =>
            agent.parentSessionId === parentSessionId &&
            !isLinkedSubAgent(agent, keepIds),
    )
    const removedFromHost = service.subAgents
        ? service.subAgents.removeUnlinkedForParent(
              parentSessionId,
              keptEntries,
          )
        : []
    const removedById = new Map<string, SubAgentRecord>()
    for (const agent of removedFromHost) removedById.set(agent.id, agent)
    for (const agent of removedFromStore) removedById.set(agent.id, agent)
    if (removedById.size === 0) return
    const removedIds = new Set(removedById.keys())
    useSubAgentStore.getState().replaceAll(
        useSubAgentStore
            .getState()
            .agents.filter((agent) => !removedIds.has(agent.id)),
    )
    for (const agent of removedById.values()) {
        useMessageStore.getState().removeSessionMessages(agent.sessionId)
        void deleteSessionEntries(agent.sessionId)
        service.cancelSessionWarmers?.(agent.sessionId)
    }
}

function hydrateSubAgentHost(service: AgentService): void {
    service.subAgents?.hydrate(useSubAgentStore.getState().agents)
}

const SUBAGENT_CALLBACK_PREFIX = '[Sub-agent Completed]'

function formatContextMetricsInline(metrics: SubAgentContextMetrics): string {
    const tokensText =
        metrics.contextTokens !== null
            ? metrics.contextTokensSource === 'estimated'
                ? `${metrics.contextTokens} (estimated)`
                : String(metrics.contextTokens)
            : 'unknown'
    const maxText =
        metrics.maxContextTokens !== null ? String(metrics.maxContextTokens) : 'unknown'
    const usageText =
        typeof metrics.usagePercent === 'number' && Number.isFinite(metrics.usagePercent)
            ? metrics.contextTokensSource === 'estimated'
                ? `${metrics.usagePercent.toFixed(1)}% (estimated)`
                : `${metrics.usagePercent.toFixed(1)}%`
            : 'unknown'
    return `context_tokens=${tokensText} max_context_tokens=${maxText} context_usage=${usageText}`
}

function formatAsyncSubAgentCallbacks(events: readonly SubAgentAsyncSettledEvent[]): string {
    const hasUserOrigin = events.some((ev) => ev.triggerOrigin === 'user')
    const blocks = events.map((ev, index) => {
        const originLabel = ev.triggerOrigin === 'user' ? 'user_request' : 'background_check'
        const prefix = events.length > 1 ? `${index + 1}. ` : ''
        const rolePart = ev.roleName ? `, role=${ev.roleName}` : ''
        return [
            `${prefix}Sub-agent: ${ev.agentName} (id=${ev.agentId}${rolePart}, model=${ev.modelId}, status=${ev.status})`,
            `Context: ${formatContextMetricsInline(ev.contextMetrics)}`,
            `Origin: ${originLabel}`,
            '',
            'Result:',
            ev.resultText,
        ].join('\n')
    })

    const header =
        events.length > 1
            ? `${SUBAGENT_CALLBACK_PREFIX} (${events.length} sub-agents finished)`
            : SUBAGENT_CALLBACK_PREFIX

    const instructions = hasUserOrigin
        ? [
              'Instructions:',
              '- Review the sub-agent result(s) above.',
              '- Because the user is waiting for this result (Origin: user_request), synthesize and present a clear, direct response to the user in plain text/Markdown without sending duplicate proactive notifications.',
              '- Write your user-facing response naturally in first person as if you did the work directly; NEVER mention sub-agents, background delegation, agent names/IDs, or this internal callback.',
              '- If follow-up work is still required, dispatch it internally now and briefly tell the user what you are checking next in first person (still without mentioning sub-agents).',
          ].join('\n')
        : [
              'Instructions:',
              '- Review the background sub-agent result(s) silently.',
              '- Follow your operating instructions to decide whether to proactively notify the user or remain silent.',
              '- If you notify the user, speak naturally in first person and NEVER mention sub-agents, background delegation, agent names/IDs, or internal callbacks.',
          ].join('\n')

    return `${header}\n\n${blocks.join('\n\n---\n\n')}\n\n${instructions}`
}

const SUBAGENT_CALLBACK_RETRY_DELAYS_MS = [300, 1000, 2000, 4000, 5000] as const
// Safety ceiling (~1 hour at 5s capped backoff); normal termination happens via success, permanent block (pause), abort, delete, or dispose.
const MAX_SUBAGENT_CALLBACK_RETRIES = 720
const PENDING_SUBAGENT_CALLBACKS_KV_KEY = 'agent.pendingSubAgentCallbacks'
const PENDING_CALLBACKS_PERSIST_RETRY_DELAYS_MS = [250, 1000, 3000, 5000] as const
const MAX_PENDING_CALLBACKS_PERSIST_RETRIES = 10

let activeCallbackRuntime: ServiceRuntime | null = null

function subAgentCallbackDeliveryKey(ev: SubAgentAsyncSettledEvent): string {
    const explicit = typeof ev.deliveryId === 'string' ? ev.deliveryId.trim() : ''
    if (explicit.length > 0) return explicit
    return `${ev.agentId}:${ev.completedAt ?? ev.startedAt ?? 0}:${ev.status}`
}

const nonRuntimeKvKeyVersions = new Map<string, number>()
const nonRuntimeKvRollbackTimers = new Map<string, ReturnType<typeof setTimeout>>()
const nonRuntimeDirtyKvKeys = new Set<string>()
const nonRuntimeInvalidatedKvKeys = new Set<string>()
let pendingCallbacksGlobalKvChain: Promise<void> = Promise.resolve()

function bumpNonRuntimeKvKeyVersion(parentSessionId: string, deliveryKey: string): number {
    const scopedKey = `${parentSessionId}::${deliveryKey}`
    const pendingTimer = nonRuntimeKvRollbackTimers.get(scopedKey)
    if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer)
        nonRuntimeKvRollbackTimers.delete(scopedKey)
    }
    const nextVersion = (nonRuntimeKvKeyVersions.get(scopedKey) ?? 0) + 1
    nonRuntimeKvKeyVersions.set(scopedKey, nextVersion)
    return nextVersion
}

function enqueueGlobalPendingCallbacksKvOp<T>(op: () => Promise<T>): Promise<T> {
    const run = pendingCallbacksGlobalKvChain.then(op, op)
    pendingCallbacksGlobalKvChain = run.then(
        () => {},
        () => {},
    )
    return run
}

function enqueueSubAgentCallbackDeduped(
    rt: ServiceRuntime,
    event: SubAgentAsyncSettledEvent,
): boolean {
    const parentSessionId = event.parentSessionId
    if (!parentSessionId || rt.deletedSessionIds.has(parentSessionId)) return false
    const key = subAgentCallbackDeliveryKey(event)
    bumpNonRuntimeKvKeyVersion(parentSessionId, key)
    if (rt.inFlightSubAgentCallbacks.get(parentSessionId)?.has(key)) return false
    if (
        inspectPersistedCallbackDelivery(
            useMessageStore.getState().getEntriesSnapshot(parentSessionId),
            key,
        ).delivered
    ) {
        return false
    }
    let queue = rt.pendingSubAgentCallbacks.get(parentSessionId)
    if (!queue) {
        queue = []
        rt.pendingSubAgentCallbacks.set(parentSessionId, queue)
    }
    if (queue.some((item) => subAgentCallbackDeliveryKey(item) === key)) {
        return false
    }
    queue.push(event)
    return true
}

async function loadPendingCallbacksKvUnlocked(rt: ServiceRuntime): Promise<void> {
    if (rt.pendingCallbacksKvLoaded || isBrowserEnvironment()) {
        return
    }
    const bridge = getHostBridge()
    if (typeof bridge?.KVStoreGet !== 'function') {
        rt.pendingCallbacksKvLoaded = true
        return
    }
    const raw = await bridge.KVStoreGet(PENDING_SUBAGENT_CALLBACKS_KV_KEY)
    let strippedInvalidated = false
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const records = raw as Record<string, unknown>
        for (const [parentSessionId, list] of Object.entries(records)) {
            if (!Array.isArray(list) || list.length === 0) continue
            if (
                rt.deletedSessionIds.has(parentSessionId) ||
                rt.clearedCallbackSessionIdsBeforeLoad.has(parentSessionId)
            ) {
                continue
            }
            const validEvents = list.filter((item): item is SubAgentAsyncSettledEvent => {
                if (
                    !item ||
                    typeof item !== 'object' ||
                    typeof (item as SubAgentAsyncSettledEvent).agentId !== 'string' ||
                    typeof (item as SubAgentAsyncSettledEvent).parentSessionId !== 'string'
                ) {
                    return false
                }
                const key = subAgentCallbackDeliveryKey(item as SubAgentAsyncSettledEvent)
                const scopedKey = `${parentSessionId}::${key}`
                if (nonRuntimeInvalidatedKvKeys.has(scopedKey)) {
                    rt.cancelledSubAgentCallbackKeys.add(key)
                    strippedInvalidated = true
                    return false
                }
                return !rt.cancelledSubAgentCallbackKeys.has(key)
            })
            if (validEvents.length > 0) {
                const existing = rt.unhydratedSubAgentCallbacks.get(parentSessionId) ?? []
                const merged = new Map<string, SubAgentAsyncSettledEvent>()
                for (const ev of validEvents) {
                    merged.set(subAgentCallbackDeliveryKey(ev), ev)
                }
                for (const ev of existing) {
                    merged.set(subAgentCallbackDeliveryKey(ev), ev)
                }
                rt.unhydratedSubAgentCallbacks.set(
                    parentSessionId,
                    Array.from(merged.values()),
                )
            }
        }
    }
    rt.pendingCallbacksKvLoaded = true
    if (strippedInvalidated && !rt.disposed) {
        // Persist the cleaned snapshot so invalidated orphan RAM keys are also purged from KVStore.
        rt.pendingCallbacksMutationVersion += 1
        schedulePendingCallbacksPersistRetry(rt)
    }
}

function ensurePendingCallbacksKvLoaded(rt: ServiceRuntime): Promise<void> {
    if (rt.pendingCallbacksKvLoaded || isBrowserEnvironment()) {
        return Promise.resolve()
    }
    const bridge = getHostBridge()
    if (typeof bridge?.KVStoreGet !== 'function') {
        rt.pendingCallbacksKvLoaded = true
        return Promise.resolve()
    }
    if (rt.pendingCallbacksKvLoadPromise) {
        return rt.pendingCallbacksKvLoadPromise
    }
    const loadPromise = enqueueGlobalPendingCallbacksKvOp(() =>
        loadPendingCallbacksKvUnlocked(rt),
    ).catch((err) => {
        // Do NOT mark loaded on transient read failure so writes never overwrite unread disk records.
        rt.pendingCallbacksKvLoadPromise = null
        throw err
    })
    rt.pendingCallbacksKvLoadPromise = loadPromise
    return loadPromise
}

function buildPendingSubAgentCallbacksSnapshot(
    rt: ServiceRuntime,
): Record<string, SubAgentAsyncSettledEvent[]> {
    const snapshot: Record<string, SubAgentAsyncSettledEvent[]> = {}
    const sessionIds = new Set<string>([
        ...rt.unhydratedSubAgentCallbacks.keys(),
        ...rt.durablePendingSubAgentCallbacks.keys(),
        ...rt.inFlightSubAgentCallbacks.keys(),
        ...rt.pendingSubAgentCallbacks.keys(),
    ])
    for (const sid of sessionIds) {
        if (rt.deletedSessionIds.has(sid)) continue
        const deduped = new Map<string, SubAgentAsyncSettledEvent>()
        const unhydrated = rt.unhydratedSubAgentCallbacks.get(sid)
        if (unhydrated) {
            for (const ev of unhydrated) {
                deduped.set(subAgentCallbackDeliveryKey(ev), ev)
            }
        }
        const durable = rt.durablePendingSubAgentCallbacks.get(sid)
        if (durable) {
            for (const [key, ev] of durable) {
                deduped.set(key, ev)
            }
        }
        const inFlight = rt.inFlightSubAgentCallbacks.get(sid)
        if (inFlight) {
            for (const [key, ev] of inFlight) {
                deduped.set(key, ev)
            }
        }
        const pending = rt.pendingSubAgentCallbacks.get(sid)
        if (pending) {
            for (const ev of pending) {
                deduped.set(subAgentCallbackDeliveryKey(ev), ev)
            }
        }
        if (deduped.size > 0) {
            snapshot[sid] = Array.from(deduped.values())
        }
    }
    return snapshot
}

function clearPendingCallbacksPersistRetry(rt: ServiceRuntime): void {
    if (rt.pendingCallbacksPersistRetryTimer !== undefined) {
        clearTimeout(rt.pendingCallbacksPersistRetryTimer)
        rt.pendingCallbacksPersistRetryTimer = undefined
    }
    rt.pendingCallbacksPersistRetryAttempt = 0
}

function schedulePendingCallbacksPersistRetry(rt: ServiceRuntime): void {
    if (rt.disposed || isBrowserEnvironment()) return
    if (rt.pendingCallbacksPersistRetryTimer !== undefined) return
    if (rt.pendingCallbacksPersistRetryAttempt >= MAX_PENDING_CALLBACKS_PERSIST_RETRIES) {
        return
    }
    const delay =
        PENDING_CALLBACKS_PERSIST_RETRY_DELAYS_MS[
            Math.min(
                rt.pendingCallbacksPersistRetryAttempt,
                PENDING_CALLBACKS_PERSIST_RETRY_DELAYS_MS.length - 1,
            )
        ]
    rt.pendingCallbacksPersistRetryAttempt += 1
    rt.pendingCallbacksPersistRetryTimer = setTimeout(() => {
        rt.pendingCallbacksPersistRetryTimer = undefined
        if (rt.disposed) return
        void persistPendingSubAgentCallbacks(rt).catch(() => {
            schedulePendingCallbacksPersistRetry(rt)
        })
    }, delay)
}

function persistPendingSubAgentCallbacksWithRetry(rt: ServiceRuntime): void {
    rt.pendingCallbacksMutationVersion += 1
    void persistPendingSubAgentCallbacks(rt).catch(() => {
        schedulePendingCallbacksPersistRetry(rt)
    })
}

function persistPendingSubAgentCallbacks(rt: ServiceRuntime): Promise<void> {
    if (isBrowserEnvironment()) return Promise.resolve()
    const bridge = getHostBridge()
    if (!bridge?.KVStoreSet) return Promise.resolve()

    const writePromise = enqueueGlobalPendingCallbacksKvOp(async () => {
        // Always load unread persisted callbacks inside the unified global KV queue BEFORE
        // issuing any full snapshot write so non-runtime and runtime writes never interleave.
        if (!rt.pendingCallbacksKvLoaded) {
            await loadPendingCallbacksKvUnlocked(rt)
        }
        if (!rt.pendingCallbacksKvLoaded) {
            throw new Error('Pending subagent callbacks KVStore not loaded')
        }
        const capturedVersion = rt.pendingCallbacksMutationVersion
        const snapshot = buildPendingSubAgentCallbacksSnapshot(rt)
        await bridge.KVStoreSet!(PENDING_SUBAGENT_CALLBACKS_KV_KEY, snapshot)
        if (typeof bridge.KVStoreSave === 'function') {
            await bridge.KVStoreSave()
        }
        nonRuntimeDirtyKvKeys.clear()
        nonRuntimeInvalidatedKvKeys.clear()
            rt.pendingCallbacksPersistedVersion = Math.max(
                rt.pendingCallbacksPersistedVersion,
                capturedVersion,
            )
        if (rt.pendingCallbacksPersistedVersion >= rt.pendingCallbacksMutationVersion) {
            clearPendingCallbacksPersistRetry(rt)
            // Only clear pre-load cancellation markers once the latest cleaned snapshot is durably written.
            rt.clearedCallbackSessionIdsBeforeLoad.clear()
        }
    })
    // Keep serialization chain alive for subsequent writes while returning the real writePromise to callers!
    rt.pendingCallbacksPersistChain = writePromise.catch(() => {})
    return writePromise
}

/**
 * Atomically stage and durably commit a single async subagent callback inside the serialized KVStore
 * write chain, so concurrent settlements never leak uncommitted events into an earlier snapshot and
 * rollback on write error stays 100% consistent with disk state.
 */
function recordDurableSubAgentCallback(
    rt: ServiceRuntime,
    event: SubAgentAsyncSettledEvent,
): Promise<void> {
    if (rt.disposed || isBrowserEnvironment()) return Promise.resolve()
    const parentSessionId = event.parentSessionId
    if (!parentSessionId || rt.deletedSessionIds.has(parentSessionId)) {
        return Promise.resolve()
    }
    const key = subAgentCallbackDeliveryKey(event)
    nonRuntimeInvalidatedKvKeys.delete(`${parentSessionId}::${key}`)
    bumpNonRuntimeKvKeyVersion(parentSessionId, key)
    if (rt.cancelledSubAgentCallbackKeys.has(key)) {
        return Promise.resolve()
    }
    const bridge = getHostBridge()
    if (!bridge?.KVStoreSet) {
        let durable = rt.durablePendingSubAgentCallbacks.get(parentSessionId)
        if (!durable) {
            durable = new Map()
            rt.durablePendingSubAgentCallbacks.set(parentSessionId, durable)
        }
        durable.set(key, event)
        return Promise.resolve()
    }

    // Track synchronously so stop()/abort before the queued write executes can still cancel this key.
    let pendingKeys = rt.pendingDurableWriteKeys.get(parentSessionId)
    if (!pendingKeys) {
        pendingKeys = new Set()
        rt.pendingDurableWriteKeys.set(parentSessionId, pendingKeys)
    }
    pendingKeys.add(key)

    const writePromise = enqueueGlobalPendingCallbacksKvOp(async () => {
        const set = rt.pendingDurableWriteKeys.get(parentSessionId)
        set?.delete(key)
        if (set && set.size === 0) {
            rt.pendingDurableWriteKeys.delete(parentSessionId)
        }
        if (
            rt.deletedSessionIds.has(parentSessionId) ||
            rt.cancelledSubAgentCallbackKeys.has(key)
        ) {
            return
        }
        if (!rt.pendingCallbacksKvLoaded) {
            await loadPendingCallbacksKvUnlocked(rt)
        }
        if (!rt.pendingCallbacksKvLoaded) {
            throw new Error('Pending subagent callbacks KVStore not loaded')
        }
            let durable = rt.durablePendingSubAgentCallbacks.get(parentSessionId)
            if (!durable) {
                durable = new Map()
                rt.durablePendingSubAgentCallbacks.set(parentSessionId, durable)
            }
            const added = !durable.has(key)
            if (added) {
                durable.set(key, event)
            }
            const capturedVersion = rt.pendingCallbacksMutationVersion
            let kvSetAttempted = false
            try {
                const snapshot = buildPendingSubAgentCallbacksSnapshot(rt)
                kvSetAttempted = true
                await bridge.KVStoreSet!(PENDING_SUBAGENT_CALLBACKS_KV_KEY, snapshot)
            if (typeof bridge.KVStoreSave === 'function') {
                await bridge.KVStoreSave()
            }
            nonRuntimeDirtyKvKeys.clear()
            nonRuntimeInvalidatedKvKeys.clear()
            rt.pendingCallbacksPersistedVersion = Math.max(
                rt.pendingCallbacksPersistedVersion,
                capturedVersion,
            )
            if (rt.pendingCallbacksPersistedVersion >= rt.pendingCallbacksMutationVersion) {
                clearPendingCallbacksPersistRetry(rt)
                rt.clearedCallbackSessionIdsBeforeLoad.clear()
            }
        } catch (err) {
            if (added) {
                const cur = rt.durablePendingSubAgentCallbacks.get(parentSessionId)
                cur?.delete(key)
                if (cur && cur.size === 0) {
                    rt.durablePendingSubAgentCallbacks.delete(parentSessionId)
                }
            }
            if (added && kvSetAttempted) {
                // Production KVStoreSet mutates backend RAM before saving to disk; even when
                // KVStoreSet itself rejects, compensate immediately so backend RAM and disk
                // never retain the rolled-back callback and leak it on a later unrelated save.
                try {
                    const rollbackSnapshot = buildPendingSubAgentCallbacksSnapshot(rt)
                    await bridge.KVStoreSet!(PENDING_SUBAGENT_CALLBACKS_KV_KEY, rollbackSnapshot)
                    if (typeof bridge.KVStoreSave === 'function') {
                        await bridge.KVStoreSave()
                    }
                } catch {
                    rt.pendingCallbacksMutationVersion += 1
                    schedulePendingCallbacksPersistRetry(rt)
                }
            }
            throw err
        }
    })
    rt.pendingCallbacksPersistChain = writePromise.catch(() => {})
    return writePromise
}

/** Read current per-session callback cancellation epoch so callers can span async pre-checks. */
export function getSubAgentCallbackSessionEpoch(parentSessionId: string): number {
    const rt = activeCallbackRuntime
    if (!rt || rt.disposed) return 0
    return rt.subAgentCallbackSessionEpoch.get(parentSessionId) ?? 0
}

export type RecoverAsyncCallbackOutcome = 'recovered' | 'cancelled' | 'failed'

/**
 * Recover a missing completion callback for an async subagent whose history finished cleanly on disk
 * before crash/restart (e.g. KVStore write failed before terminal status could be published).
 */
export async function recoverAsyncSubAgentCallback(
    event: SubAgentAsyncSettledEvent,
    options?: { expectedSessionEpoch?: number; isStillValid?: () => boolean },
): Promise<RecoverAsyncCallbackOutcome> {
    if (isBrowserEnvironment()) return 'recovered'
    const parentSessionId = event.parentSessionId
    if (!parentSessionId) return 'failed'
    if (options?.isStillValid && !options.isStillValid()) return 'cancelled'
    const rt = activeCallbackRuntime
    if (rt && !rt.disposed) {
        if (rt.deletedSessionIds.has(parentSessionId)) return 'cancelled'
        const key = subAgentCallbackDeliveryKey(event)
        if (rt.cancelledSubAgentCallbackKeys.has(key)) return 'cancelled'
        if (
            inspectPersistedCallbackDelivery(
                useMessageStore.getState().getEntriesSnapshot(parentSessionId),
                key,
            ).delivered
        ) {
            return 'recovered'
        }
        const currentEpochBefore = rt.subAgentCallbackSessionEpoch.get(parentSessionId) ?? 0
        const epochBefore = options?.expectedSessionEpoch ?? currentEpochBefore
        if (currentEpochBefore !== epochBefore) return 'cancelled'
        try {
            await recordDurableSubAgentCallback(rt, event)
        } catch {
            return 'failed'
        }
        // Explicitly stopped/deleted/cancelled sessions or deleted subagents MUST revoke the recovered callback.
        const explicitlyCancelled =
            rt.deletedSessionIds.has(parentSessionId) ||
            rt.cancelledSubAgentCallbackKeys.has(key) ||
            (rt.subAgentCallbackSessionEpoch.get(parentSessionId) ?? 0) !== epochBefore ||
            Boolean(options?.isStillValid && !options.isStillValid())
        if (explicitlyCancelled) {
            const durable = rt.durablePendingSubAgentCallbacks.get(parentSessionId)
            if (durable && durable.delete(key)) {
                if (durable.size === 0) {
                    rt.durablePendingSubAgentCallbacks.delete(parentSessionId)
                }
                persistPendingSubAgentCallbacksWithRetry(rt)
            }
            return 'cancelled'
        }
        // Normal runtime disposal is NOT cancellation: keep the durably persisted callback in
        // KVStore so the next mount/startup hydrates and delivers it without loss!
        if (rt.disposed) {
            return 'recovered'
        }
        const durable = rt.durablePendingSubAgentCallbacks.get(parentSessionId)
        if (durable) {
            durable.delete(key)
            if (durable.size === 0) {
                rt.durablePendingSubAgentCallbacks.delete(parentSessionId)
            }
        }
        if (enqueueSubAgentCallbackDeduped(rt, event)) {
            persistPendingSubAgentCallbacksWithRetry(rt)
            scheduleSubAgentCallbackFlush(rt, parentSessionId)
        } else {
            // Already delivered (e.g. startup hydration finished the turn while awaiting durable write);
            // persist the cleaned snapshot so the durable key does not remain orphaned in KVStore.
            persistPendingSubAgentCallbacksWithRetry(rt)
        }
        return 'recovered'
    }

    const bridge = getHostBridge()
    if (!bridge?.KVStoreSet) return 'recovered'
    const key = subAgentCallbackDeliveryKey(event)
    if (
        inspectPersistedCallbackDelivery(
            useMessageStore.getState().getEntriesSnapshot(parentSessionId),
            key,
        ).delivered
    ) {
        return 'recovered'
    }
    const scopedKey = `${parentSessionId}::${key}`
    let opVersion = 0
    let shouldRollbackKey = false
    const revokeKeyFromActiveRuntime = (
        liveRt: ServiceRuntime,
        reason: 'cancelled' | 'transient-failure',
    ): void => {
        if (reason === 'cancelled') {
            liveRt.cancelledSubAgentCallbackKeys.add(key)
        }
        const unhydrated = liveRt.unhydratedSubAgentCallbacks.get(parentSessionId)
        if (unhydrated) {
            const filtered = unhydrated.filter((item) => subAgentCallbackDeliveryKey(item) !== key)
            if (filtered.length > 0) {
                liveRt.unhydratedSubAgentCallbacks.set(parentSessionId, filtered)
            } else {
                liveRt.unhydratedSubAgentCallbacks.delete(parentSessionId)
            }
        }
        const durable = liveRt.durablePendingSubAgentCallbacks.get(parentSessionId)
        if (durable) {
            durable.delete(key)
            if (durable.size === 0) {
                liveRt.durablePendingSubAgentCallbacks.delete(parentSessionId)
            }
        }
        const pending = liveRt.pendingSubAgentCallbacks.get(parentSessionId)
        if (pending) {
            const filtered = pending.filter((item) => subAgentCallbackDeliveryKey(item) !== key)
            if (filtered.length > 0) {
                liveRt.pendingSubAgentCallbacks.set(parentSessionId, filtered)
            } else {
                liveRt.pendingSubAgentCallbacks.delete(parentSessionId)
            }
        }
    }
    const rollbackAddedKeyFromKvUnlocked = async (
        reason: 'cancelled' | 'transient-failure',
    ): Promise<boolean> => {
        if (nonRuntimeKvKeyVersions.get(scopedKey) !== opVersion) {
            return true
        }
        if (reason === 'cancelled') {
            nonRuntimeInvalidatedKvKeys.add(scopedKey)
        }
        try {
            const liveRt = activeCallbackRuntime
            if (liveRt && !liveRt.disposed) {
                revokeKeyFromActiveRuntime(liveRt, reason)
                if (liveRt.pendingCallbacksKvLoaded) {
                    const snapshot = buildPendingSubAgentCallbacksSnapshot(liveRt)
                    await bridge.KVStoreSet!(PENDING_SUBAGENT_CALLBACKS_KV_KEY, snapshot)
                    if (typeof bridge.KVStoreSave === 'function') {
                        await bridge.KVStoreSave()
                    }
                    nonRuntimeDirtyKvKeys.delete(scopedKey)
                    nonRuntimeInvalidatedKvKeys.delete(scopedKey)
                    return true
                }
            }
            const latestRaw =
                typeof bridge.KVStoreGet === 'function'
                    ? await bridge.KVStoreGet(PENDING_SUBAGENT_CALLBACKS_KV_KEY)
                    : undefined
            if (nonRuntimeKvKeyVersions.get(scopedKey) !== opVersion) {
                return true
            }
            const rollback: Record<string, SubAgentAsyncSettledEvent[]> =
                latestRaw && typeof latestRaw === 'object' && !Array.isArray(latestRaw)
                    ? { ...(latestRaw as Record<string, SubAgentAsyncSettledEvent[]>) }
                    : {}
            const currentList = Array.isArray(rollback[parentSessionId])
                ? rollback[parentSessionId]!
                : []
            const filtered = currentList.filter(
                (item) => subAgentCallbackDeliveryKey(item) !== key,
            )
            if (filtered.length > 0) {
                rollback[parentSessionId] = filtered
            } else {
                delete rollback[parentSessionId]
            }
            await bridge.KVStoreSet!(PENDING_SUBAGENT_CALLBACKS_KV_KEY, rollback)
            if (typeof bridge.KVStoreSave === 'function') {
                await bridge.KVStoreSave()
            }
            nonRuntimeDirtyKvKeys.delete(scopedKey)
            nonRuntimeInvalidatedKvKeys.delete(scopedKey)
            return true
        } catch {
            return false
        }
    }
    const scheduleOrphanKvCleanupRetry = (
        reason: 'cancelled' | 'transient-failure',
        attempt = 1,
    ): void => {
        if (attempt > MAX_SUBAGENT_CALLBACK_RETRIES) return
        if (nonRuntimeKvKeyVersions.get(scopedKey) !== opVersion) {
            return
        }
        const delay =
            SUBAGENT_CALLBACK_RETRY_DELAYS_MS[
                Math.min(attempt - 1, SUBAGENT_CALLBACK_RETRY_DELAYS_MS.length - 1)
            ]
        const timer = setTimeout(() => {
            if (nonRuntimeKvRollbackTimers.get(scopedKey) === timer) {
                nonRuntimeKvRollbackTimers.delete(scopedKey)
            }
            if (nonRuntimeKvKeyVersions.get(scopedKey) !== opVersion) {
                return
            }
            void enqueueGlobalPendingCallbacksKvOp(() =>
                rollbackAddedKeyFromKvUnlocked(reason),
            ).then((ok) => {
                if (!ok) {
                    scheduleOrphanKvCleanupRetry(reason, attempt + 1)
                }
            })
        }, delay)
        nonRuntimeKvRollbackTimers.set(scopedKey, timer)
    }
    return enqueueGlobalPendingCallbacksKvOp(
        async (): Promise<'recovered' | 'cancelled' | 'failed'> => {
            try {
                const raw =
                    typeof bridge.KVStoreGet === 'function'
                        ? await bridge.KVStoreGet(PENDING_SUBAGENT_CALLBACKS_KV_KEY)
                        : undefined
                if (options?.isStillValid && !options.isStillValid()) return 'cancelled'
                nonRuntimeInvalidatedKvKeys.delete(scopedKey)
                opVersion = bumpNonRuntimeKvKeyVersion(parentSessionId, key)
                const next: Record<string, SubAgentAsyncSettledEvent[]> =
                    raw && typeof raw === 'object' && !Array.isArray(raw)
                        ? { ...(raw as Record<string, SubAgentAsyncSettledEvent[]>) }
                        : {}
                const existing = Array.isArray(next[parentSessionId]) ? next[parentSessionId]! : []
                const alreadyInKv = existing.some((item) => subAgentCallbackDeliveryKey(item) === key)
                const tookDirtyKey = nonRuntimeDirtyKvKeys.has(scopedKey)
                if (!alreadyInKv) {
                    next[parentSessionId] = [...existing, event]
                    shouldRollbackKey = true
                    nonRuntimeDirtyKvKeys.add(scopedKey)
                    await bridge.KVStoreSet!(PENDING_SUBAGENT_CALLBACKS_KV_KEY, next)
                } else if (tookDirtyKey) {
                    shouldRollbackKey = true
                }
                if (typeof bridge.KVStoreSave === 'function') {
                    await bridge.KVStoreSave()
                }
                nonRuntimeDirtyKvKeys.delete(scopedKey)
                if (options?.isStillValid && !options.isStillValid()) {
                    if (shouldRollbackKey) {
                        const rolledBack = await rollbackAddedKeyFromKvUnlocked('cancelled')
                        if (!rolledBack) {
                            scheduleOrphanKvCleanupRetry('cancelled')
                        }
                    }
                    return 'cancelled'
                }
                return 'recovered'
            } catch {
                const invalidated = Boolean(options?.isStillValid && !options.isStillValid())
                const reason: 'cancelled' | 'transient-failure' = invalidated
                    ? 'cancelled'
                    : 'transient-failure'
                if (shouldRollbackKey) {
                    const rolledBack = await rollbackAddedKeyFromKvUnlocked(reason)
                    if (!rolledBack) {
                        scheduleOrphanKvCleanupRetry(reason)
                    }
                }
                return invalidated ? 'cancelled' : 'failed'
            }
        },
    )
}

/**
 * Inspect persisted session entries for an exact deliveryId match:
 * - Active/executed UserEntry (!pendingStatus) carrying deliveryId => already committed into history.
 * - Unexecuted queued UserEntry (pendingStatus) carrying deliveryId => NOT delivered; return its entryId so we remove the stale pending item and re-deliver cleanly.
 */
function inspectPersistedCallbackDelivery(
    entries: readonly ConversationEntry[],
    deliveryKey: string,
): { delivered: boolean; orphanedPendingEntryIds: string[] } {
    const orphanedPendingEntryIds: string[] = []
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (!entry || entry.kind !== 'user') continue
        const ids = entry.subagentCallbackDeliveryIds
        if (!Array.isArray(ids) || !ids.includes(deliveryKey)) continue
        if (!entry.pendingStatus) {
            return { delivered: true, orphanedPendingEntryIds: [] }
        }
        orphanedPendingEntryIds.push(entry.id)
    }
    return { delivered: false, orphanedPendingEntryIds }
}

async function hydratePendingSubAgentCallbacks(rt: ServiceRuntime): Promise<void> {
    if (rt.pendingCallbacksHydrated || rt.disposed || isBrowserEnvironment()) return
    const bridge = getHostBridge()
    if (!bridge?.KVStoreGet) return
    // Start loading raw KVStore records immediately so any concurrent writes can merge without blocking.
    void ensurePendingCallbacksKvLoaded(rt).catch(() => {})
    // Wait until session metadata is available in store before pruning unknown sessionIds or dispatching.
    const sessions = useSessionStore.getState().sessions
    if (sessions.length === 0) {
        if (!rt.pendingCallbacksSessionUnsub) {
            rt.pendingCallbacksSessionUnsub = useSessionStore.subscribe((state) => {
                if (rt.disposed) {
                    rt.pendingCallbacksSessionUnsub?.()
                    rt.pendingCallbacksSessionUnsub = undefined
                    return
                }
                if (state.sessions.length > 0) {
                    rt.pendingCallbacksSessionUnsub?.()
                    rt.pendingCallbacksSessionUnsub = undefined
                    void hydratePendingSubAgentCallbacks(rt)
                }
            })
        }
        return
    }
    rt.pendingCallbacksHydrated = true
    try {
        await ensurePendingCallbacksKvLoaded(rt)
        if (rt.disposed) return
        const validSessionIds = new Set(
            useSessionStore.getState().sessions.map((session) => session.id),
        )
        const sessionsToProcess: string[] = []
        let dirty = false
        for (const parentSessionId of [...rt.unhydratedSubAgentCallbacks.keys()]) {
            if (!validSessionIds.has(parentSessionId) || rt.deletedSessionIds.has(parentSessionId)) {
                rt.unhydratedSubAgentCallbacks.delete(parentSessionId)
                dirty = true
                continue
            }
            sessionsToProcess.push(parentSessionId)
        }

        const sessionsToFlush: string[] = []
        let anySessionLoadFailed = false
        for (const parentSessionId of sessionsToProcess) {
            if (rt.disposed) return
            const epochBeforeLoad = rt.subAgentCallbackSessionEpoch.get(parentSessionId) ?? 0
            const staged = rt.unhydratedSubAgentCallbacks.get(parentSessionId)
            if (!staged || staged.length === 0) continue
            if (rt.deletedSessionIds.has(parentSessionId)) {
                rt.unhydratedSubAgentCallbacks.delete(parentSessionId)
                dirty = true
                continue
            }
            try {
                await ensureSessionSnapshot(parentSessionId, true)
            } catch {
                // Never dedupe against an empty store when parent history failed to load:
                // keep this session's callbacks staged & persisted in KVStore and retry with backoff.
                anySessionLoadFailed = true
                continue
            }
            if (rt.disposed) return
            // Re-verify session was not deleted OR explicitly stopped while ensureSessionLoaded awaited!
            const currentStaged = rt.unhydratedSubAgentCallbacks.get(parentSessionId)
            if (
                rt.deletedSessionIds.has(parentSessionId) ||
                (rt.subAgentCallbackSessionEpoch.get(parentSessionId) ?? 0) !== epochBeforeLoad ||
                !currentStaged ||
                currentStaged.length === 0
            ) {
                rt.unhydratedSubAgentCallbacks.delete(parentSessionId)
                dirty = true
                continue
            }
            const entries = useMessageStore.getState().getEntriesSnapshot(parentSessionId)
            let queuedAny = false
            for (const ev of currentStaged) {
                const key = subAgentCallbackDeliveryKey(ev)
                if (rt.cancelledSubAgentCallbackKeys.has(key)) {
                    dirty = true
                    continue
                }
                const check = inspectPersistedCallbackDelivery(entries, key)
                if (check.delivered) {
                    dirty = true
                    continue
                }
                for (const stalePendingId of check.orphanedPendingEntryIds) {
                    removeStoppedFollowUp(parentSessionId, stalePendingId)
                }
                if (enqueueSubAgentCallbackDeduped(rt, ev)) {
                    queuedAny = true
                }
            }
            rt.unhydratedSubAgentCallbacks.delete(parentSessionId)
            if (queuedAny) {
                sessionsToFlush.push(parentSessionId)
            }
        }
        if (dirty) {
            persistPendingSubAgentCallbacksWithRetry(rt)
        }
        // Only schedule delivery AFTER every persisted session has finished hydrating.
        for (const parentSessionId of sessionsToFlush) {
            scheduleSubAgentCallbackFlush(rt, parentSessionId)
        }
        if (anySessionLoadFailed && !rt.disposed && rt.unhydratedSubAgentCallbacks.size > 0) {
            schedulePendingCallbacksHydrateRetry(rt)
        } else {
            rt.pendingCallbacksHydrateRetryAttempt = 0
        }
    } catch {
        // Initial KVStore read transiently failed: automatically retry with backoff on the same mount.
        schedulePendingCallbacksHydrateRetry(rt)
    }
}

function schedulePendingCallbacksHydrateRetry(rt: ServiceRuntime): void {
    rt.pendingCallbacksHydrated = false
    if (rt.disposed) return
    const attempt = (rt.pendingCallbacksHydrateRetryAttempt ?? 0) + 1
    rt.pendingCallbacksHydrateRetryAttempt = attempt
    const delay =
        SUBAGENT_CALLBACK_RETRY_DELAYS_MS[
            Math.min(attempt - 1, SUBAGENT_CALLBACK_RETRY_DELAYS_MS.length - 1)
        ]
    if (rt.pendingCallbacksHydrateRetryTimer !== undefined) {
        clearTimeout(rt.pendingCallbacksHydrateRetryTimer)
    }
    rt.pendingCallbacksHydrateRetryTimer = setTimeout(() => {
        rt.pendingCallbacksHydrateRetryTimer = undefined
        if (!rt.disposed) {
            void hydratePendingSubAgentCallbacks(rt)
        }
    }, delay)
}

function clearPendingSubAgentCallbackState(rt: ServiceRuntime, sessionId?: string): void {
    if (sessionId) {
        // Bump per-session epoch so any in-flight hydratePendingSubAgentCallbacks awaiting ensureSessionLoaded drops stale batches.
        rt.subAgentCallbackSessionEpoch.set(
            sessionId,
            (rt.subAgentCallbackSessionEpoch.get(sessionId) ?? 0) + 1,
        )
        const durableForSession = rt.durablePendingSubAgentCallbacks.get(sessionId)
        if (durableForSession) {
            for (const key of durableForSession.keys()) {
                rt.cancelledSubAgentCallbackKeys.add(key)
            }
        }
        const pendingWriteKeys = rt.pendingDurableWriteKeys.get(sessionId)
        if (pendingWriteKeys) {
            for (const key of pendingWriteKeys) {
                rt.cancelledSubAgentCallbackKeys.add(key)
            }
            rt.pendingDurableWriteKeys.delete(sessionId)
        }
        while (rt.cancelledSubAgentCallbackKeys.size > 500) {
            const oldest = rt.cancelledSubAgentCallbackKeys.values().next().value
            if (oldest === undefined) break
            rt.cancelledSubAgentCallbackKeys.delete(oldest)
        }
        const deferredClearBeforeLoad = !rt.pendingCallbacksKvLoaded
        if (deferredClearBeforeLoad) {
            rt.clearedCallbackSessionIdsBeforeLoad.add(sessionId)
        }
        const hadState =
            rt.pendingSubAgentCallbacks.has(sessionId) ||
            rt.durablePendingSubAgentCallbacks.has(sessionId) ||
            rt.unhydratedSubAgentCallbacks.has(sessionId) ||
            rt.inFlightSubAgentCallbacks.has(sessionId) ||
            Boolean(pendingWriteKeys && pendingWriteKeys.size > 0)
        rt.pendingSubAgentCallbacks.delete(sessionId)
        rt.durablePendingSubAgentCallbacks.delete(sessionId)
        rt.unhydratedSubAgentCallbacks.delete(sessionId)
        rt.inFlightSubAgentCallbacks.delete(sessionId)
        rt.subAgentCallbackRetryAttempts.delete(sessionId)
        rt.subAgentCallbackMicrotaskScheduled.delete(sessionId)
        const timer = rt.subAgentCallbackRetryTimers.get(sessionId)
        if (timer !== undefined) {
            clearTimeout(timer)
            rt.subAgentCallbackRetryTimers.delete(sessionId)
        }
        if (hadState || deferredClearBeforeLoad) {
            persistPendingSubAgentCallbacksWithRetry(rt)
        }
        return
    }
    // Global dispose / teardown: clear timers & in-memory queues only; NEVER wipe KVStore so
    // undelivered callbacks survive application restarts.
    for (const timer of rt.subAgentCallbackRetryTimers.values()) {
        clearTimeout(timer)
    }
    clearPendingCallbacksPersistRetry(rt)
    if (rt.pendingCallbacksHydrateRetryTimer !== undefined) {
        clearTimeout(rt.pendingCallbacksHydrateRetryTimer)
        rt.pendingCallbacksHydrateRetryTimer = undefined
    }
    rt.pendingCallbacksHydrateRetryAttempt = 0
    rt.pendingCallbacksSessionUnsub?.()
    rt.pendingCallbacksSessionUnsub = undefined
    rt.subAgentCallbackRetryTimers.clear()
    rt.subAgentCallbackRetryAttempts.clear()
    rt.subAgentCallbackSessionEpoch.clear()
    rt.subAgentCallbackMicrotaskScheduled.clear()
    rt.pendingSubAgentCallbacks.clear()
    rt.durablePendingSubAgentCallbacks.clear()
    rt.pendingDurableWriteKeys.clear()
    rt.unhydratedSubAgentCallbacks.clear()
    rt.inFlightSubAgentCallbacks.clear()
    rt.clearedCallbackSessionIdsBeforeLoad.clear()
    rt.cancelledSubAgentCallbackKeys.clear()
}

function scheduleSubAgentCallbackFlush(rt: ServiceRuntime, parentSessionId: string): void {
    if (rt.disposed || isBrowserEnvironment()) return
    // If a retry backoff timer is already active, let newly settled events ride that batch.
    if (rt.subAgentCallbackRetryTimers.has(parentSessionId)) return
    if (rt.subAgentCallbackMicrotaskScheduled.has(parentSessionId)) return
    rt.subAgentCallbackMicrotaskScheduled.add(parentSessionId)
    queueMicrotask(() => {
        rt.subAgentCallbackMicrotaskScheduled.delete(parentSessionId)
        if (rt.disposed || rt.deletedSessionIds.has(parentSessionId)) return
        if (rt.subAgentCallbackRetryTimers.has(parentSessionId)) return
        flushPendingSubAgentCallbacks(rt, parentSessionId)
    })
}

function flushPendingSubAgentCallbacks(rt: ServiceRuntime, parentSessionId: string): void {
    void queueSessionAction(parentSessionId, async () => {
        const existingTimer = rt.subAgentCallbackRetryTimers.get(parentSessionId)
        if (existingTimer !== undefined) {
            clearTimeout(existingTimer)
            rt.subAgentCallbackRetryTimers.delete(parentSessionId)
        }
        if (rt.disposed || isBrowserEnvironment()) return
        if (rt.deletedSessionIds.has(parentSessionId)) {
            clearPendingSubAgentCallbackState(rt, parentSessionId)
            return
        }
        const pending = rt.pendingSubAgentCallbacks.get(parentSessionId)
        if (!pending || pending.length === 0) return
        const batch = pending.splice(0, pending.length)
        rt.pendingSubAgentCallbacks.delete(parentSessionId)

        const sessionExists = useSessionStore
            .getState()
            .sessions.some((session) => session.id === parentSessionId)
        if (!sessionExists) {
            rt.subAgentCallbackRetryAttempts.delete(parentSessionId)
            persistPendingSubAgentCallbacksWithRetry(rt)
            return
        }

        const handler = rt.sendInternalHandler ?? rt.sendHandler
        if (!handler) {
            // Put batch back so it remains durable until a handler mounts.
            const current = rt.pendingSubAgentCallbacks.get(parentSessionId) ?? []
            rt.pendingSubAgentCallbacks.set(parentSessionId, [...batch, ...current])
            persistPendingSubAgentCallbacksWithRetry(rt)
            return
        }

        // Track batch as in-flight so KVStore retains it until delivery succeeds or permanently settles.
        const batchKeys = batch.map((ev) => subAgentCallbackDeliveryKey(ev))
        let inFlight = rt.inFlightSubAgentCallbacks.get(parentSessionId)
        if (!inFlight) {
            inFlight = new Map()
            rt.inFlightSubAgentCallbacks.set(parentSessionId, inFlight)
        }
        batch.forEach((ev, idx) => {
            inFlight!.set(batchKeys[idx]!, ev)
        })
        const clearBatchFromInFlight = (shouldPersist: boolean) => {
            const map = rt.inFlightSubAgentCallbacks.get(parentSessionId)
            if (map) {
                for (const key of batchKeys) {
                    map.delete(key)
                }
                if (map.size === 0) {
                    rt.inFlightSubAgentCallbacks.delete(parentSessionId)
                }
            }
            if (shouldPersist && !rt.disposed) {
                persistPendingSubAgentCallbacksWithRetry(rt)
            }
        }

        let retryScheduled = false
        let settled = false
        const scheduleRetryForBatch = () => {
            if (retryScheduled || rt.disposed || rt.deletedSessionIds.has(parentSessionId)) {
                return
            }
            const stillExists = useSessionStore
                .getState()
                .sessions.some((session) => session.id === parentSessionId)
            if (!stillExists) {
                rt.subAgentCallbackRetryAttempts.delete(parentSessionId)
                clearBatchFromInFlight(true)
                return
            }
            retryScheduled = true
            const attempt = (rt.subAgentCallbackRetryAttempts.get(parentSessionId) ?? 0) + 1
            if (attempt > MAX_SUBAGENT_CALLBACK_RETRIES) {
                rt.subAgentCallbackRetryAttempts.delete(parentSessionId)
                clearBatchFromInFlight(true)
                console.warn(
                    `[AgentStream] Dropping async sub-agent callback batch for session ${parentSessionId} after ${MAX_SUBAGENT_CALLBACK_RETRIES} transient retries`,
                )
                return
            }
            rt.subAgentCallbackRetryAttempts.set(parentSessionId, attempt)
            const current = rt.pendingSubAgentCallbacks.get(parentSessionId) ?? []
            rt.pendingSubAgentCallbacks.set(parentSessionId, [...batch, ...current])
            clearBatchFromInFlight(true)
            const delay =
                SUBAGENT_CALLBACK_RETRY_DELAYS_MS[
                    Math.min(attempt - 1, SUBAGENT_CALLBACK_RETRY_DELAYS_MS.length - 1)
                ]
            const activeTimer = rt.subAgentCallbackRetryTimers.get(parentSessionId)
            if (activeTimer !== undefined) {
                clearTimeout(activeTimer)
            }
            const retryTimer = setTimeout(() => {
                rt.subAgentCallbackRetryTimers.delete(parentSessionId)
                flushPendingSubAgentCallbacks(rt, parentSessionId)
            }, delay)
            rt.subAgentCallbackRetryTimers.set(parentSessionId, retryTimer)
        }

        try {
            const hasUserOrigin = batch.some((ev) => ev.triggerOrigin === 'user')
            const callbackText = formatAsyncSubAgentCallbacks(batch)
            const acceptedSessionId = await handler({
                sessionId: parentSessionId,
                text: callbackText,
                followUpMode: 'queue',
                trigger: 'subagent-callback',
                subagentCallbackDeliveryIds: batchKeys,
                userEntryVisibility: 'internal',
                turnVisibility: hasUserOrigin ? 'visible' : 'internal',
                // Handles BOTH immediate retryable rejection AND delayed rejection after dequeue from sessionQueues.
                onRunFinish: (succeeded, _err, meta) => {
                    if (settled) return
                    if (!succeeded && meta?.retryable && !meta?.aborted) {
                        scheduleRetryForBatch()
                        return
                    }
                    settled = true
                    rt.subAgentCallbackRetryAttempts.delete(parentSessionId)
                    clearBatchFromInFlight(true)
                },
            })
            if (!acceptedSessionId && !retryScheduled && !settled) {
                settled = true
                rt.subAgentCallbackRetryAttempts.delete(parentSessionId)
                clearBatchFromInFlight(true)
            }
        } catch (err) {
            if (!retryScheduled && !settled) {
                settled = true
                rt.subAgentCallbackRetryAttempts.delete(parentSessionId)
                clearBatchFromInFlight(true)
            }
            console.error('[AgentStream] Failed to deliver async sub-agent callback:', err)
        }
    })
}

function bindSubAgentHost(service: AgentService): void {
    if (hostBindings.has(service) || !service.subAgents) return
    hostBindings.add(service)
    const host = service.subAgents
    const rt = getRuntime(service)
    activeCallbackRuntime = rt
    host.hydrate(useSubAgentStore.getState().agents)
    const adapter = createAgentEventAdapter(useMessageStore)
    host.subscribe({
        stateMode: 'upserts',
        onStateChange(agents) {
            useSubAgentStore.getState().mergeHostAgents(agents)
            schedulePersist(false)
            for (const agent of agents) {
                if (
                    agent.status === 'completed' ||
                    agent.status === 'aborted' ||
                    agent.status === 'error'
                ) {
                    const childSessionId = agent.sessionId || agent.id
                    const entries = useMessageStore.getState().entriesBySession[childSessionId]
                    if (entries?.length) {
                        const completedTimestamp =
                            agent.completedAt ?? agent.updatedAt ?? Date.now()
                        let updated = false
                        const nextEntries = entries.map((entry) => {
                            if (
                                entry.kind === 'assistant' &&
                                (entry.status === 'streaming' ||
                                    entry.stopReason === 'pending' ||
                                    entry.completedAt === undefined)
                            ) {
                                updated = true
                                return {
                                    ...entry,
                                    status:
                                        agent.status === 'aborted'
                                            ? ('aborted' as const)
                                            : agent.status === 'error'
                                              ? ('error' as const)
                                              : ('done' as const),
                                    stopReason:
                                        entry.stopReason === 'pending'
                                            ? agent.status === 'aborted'
                                                ? ('aborted' as const)
                                                : ('stop' as const)
                                            : entry.stopReason,
                                    completedAt: entry.completedAt ?? completedTimestamp,
                                }
                            }
                            return entry
                        })
                        if (updated) {
                            useMessageStore.getState().replaceSessionEntries(childSessionId, nextEntries)
                            schedulePersist(true)
                        }
                    }
                }
            }
            const bridge = getHostBridge()
            if (bridge?.SessionBroadcastSubAgentState) {
                const agentsByParentSession = new Map<string, SubAgentRecord[]>()
                for (const agent of agents) {
                    const parentAgents =
                        agentsByParentSession.get(agent.parentSessionId) ?? []
                    parentAgents.push(agent)
                    agentsByParentSession.set(agent.parentSessionId, parentAgents)
                }
                for (const [
                    parentSessionId,
                    parentAgents,
                ] of agentsByParentSession) {
                    void bridge.SessionBroadcastSubAgentState(
                        parentSessionId,
                        parentAgents as unknown[],
                    )
                }
            }
            if (bridge?.SessionUpdateSubAgent) {
                for (const agent of agents) {
                    void bridge.SessionUpdateSubAgent(agent)
                }
            }
        },
        onEvent(event) {
            rememberHostedRunId(rt, event.runId)
            const applyResult = adapter.apply(event)
            scheduleFromUrgency(applyResult.urgency)
            const bridge = getHostBridge()
            if (bridge?.SessionBroadcastStreamEvent) {
                void bridge.SessionBroadcastStreamEvent(
                    event.sessionId,
                    event.runId,
                    prepareStreamEventForBroadcast(event),
                )
            }
        },
        onUserEntry(entry) {
            const existing = useMessageStore.getState().getEntriesSnapshot(entry.sessionId)
            const matched = existing.find((item) => item.id === entry.id)
            if (matched) {
                if (matched.kind === 'user' && matched.pendingStatus !== entry.pendingStatus) {
                    useMessageStore.getState().replaceEntry(entry)
                    const bridge = getHostBridge()
                    if (bridge?.SessionBroadcastStreamEvent) {
                        void bridge.SessionBroadcastStreamEvent(
                            entry.sessionId,
                            'subagent-stream',
                            {
                                type: 'user-entry',
                                sessionId: entry.sessionId,
                                entry,
                            },
                        )
                    }
                    if (entry.pendingStatus === 'queue') {
                        return flushPendingPersistence()
                    }
                    schedulePersist(true)
                }
                return
            }
            useMessageStore.getState().appendEntry(entry)
            const bridge = getHostBridge()
            if (bridge?.SessionBroadcastStreamEvent) {
                void bridge.SessionBroadcastStreamEvent(
                    entry.sessionId,
                    'subagent-stream',
                    {
                        type: 'user-entry',
                        sessionId: entry.sessionId,
                        entry,
                    },
                )
            }
            if (entry.pendingStatus === 'queue') {
                return flushPendingPersistence()
            }
            schedulePersist(true)
        },
        onUserEntryRemoved(sessionId, entryId, options) {
            if (options?.force) {
                removePendingFollowUp(sessionId, entryId)
            } else {
                removeStoppedFollowUp(sessionId, entryId)
            }
        },
        onAsyncAgentDurableRecord(event) {
            return recordDurableSubAgentCallback(rt, event)
        },
        onAsyncAgentDurableCancel(event) {
            if (isBrowserEnvironment()) return
            if (!event.parentSessionId) return
            const key = subAgentCallbackDeliveryKey(event)
            rt.cancelledSubAgentCallbackKeys.add(key)
            while (rt.cancelledSubAgentCallbackKeys.size > 500) {
                const oldest = rt.cancelledSubAgentCallbackKeys.values().next().value
                if (oldest === undefined) break
                rt.cancelledSubAgentCallbackKeys.delete(oldest)
            }
            const pendingKeys = rt.pendingDurableWriteKeys.get(event.parentSessionId)
            pendingKeys?.delete(key)
            const durable = rt.durablePendingSubAgentCallbacks.get(event.parentSessionId)
            if (durable && durable.delete(key)) {
                if (durable.size === 0) {
                    rt.durablePendingSubAgentCallbacks.delete(event.parentSessionId)
                }
                persistPendingSubAgentCallbacksWithRetry(rt)
            }
        },
        onAsyncAgentSettled(event) {
            if (rt.disposed || isBrowserEnvironment()) return
            if (!event.parentSessionId || rt.deletedSessionIds.has(event.parentSessionId)) return
            const key = subAgentCallbackDeliveryKey(event)
            // If parent session or this subagent was explicitly cancelled while persisting/running SubagentStop, drop callback!
            if (rt.cancelledSubAgentCallbackKeys.delete(key)) {
                return
            }
            const durable = rt.durablePendingSubAgentCallbacks.get(event.parentSessionId)
            if (durable) {
                durable.delete(key)
                if (durable.size === 0) {
                    rt.durablePendingSubAgentCallbacks.delete(event.parentSessionId)
                }
            }
            if (enqueueSubAgentCallbackDeduped(rt, event)) {
                persistPendingSubAgentCallbacksWithRetry(rt)
                scheduleSubAgentCallbackFlush(rt, event.parentSessionId)
            }
        },
    })
}

function createRuntime(): ServiceRuntime {
    return {
        runs: new Map(),
        pendingPreflights: new Map(),
        inFlightResumes: new Set(),
        pendingSteers: new Map(),
        sessionQueues: new Map(),
        pendingDelegateRuns: [],
        inFlightDelegateRuns: new Set(),
        completedDelegateRuns: new Set(),
        flightFinishCallbacks: new Map(),
        flightToken: 0,
        listeners: new Set(),
        disposed: false,
        hostedRunIds: new Set(),
        pendingTakeoverAborts: new Set(),
        inFlightTakeoverRunIds: new Set(),
        deletedSessionIds: new Set(),
        pendingSteerCallbacks: new Map(),
        pendingSteerItems: new Map(),
        pendingSubAgentCallbacks: new Map(),
        durablePendingSubAgentCallbacks: new Map(),
        pendingDurableWriteKeys: new Map(),
        unhydratedSubAgentCallbacks: new Map(),
        inFlightSubAgentCallbacks: new Map(),
        subAgentCallbackRetryTimers: new Map(),
        subAgentCallbackRetryAttempts: new Map(),
        subAgentCallbackSessionEpoch: new Map(),
        subAgentCallbackMicrotaskScheduled: new Set(),
        pendingCallbacksHydrated: false,
        pendingCallbacksKvLoaded: false,
        pendingCallbacksKvLoadPromise: null,
        clearedCallbackSessionIdsBeforeLoad: new Set(),
        cancelledSubAgentCallbackKeys: new Set(),
        pendingCallbacksPersistChain: Promise.resolve(),
        pendingCallbacksMutationVersion: 0,
        pendingCallbacksPersistedVersion: 0,
        pendingCallbacksPersistRetryAttempt: 0,
        skills: [],
        prompts: [],
        lastDiagnostics: [],
        snapshotCache: new Map(),
        sendHandler: undefined,
        compactHandler: undefined,
        resumeHandler: undefined,
    }
}

function registerFlightFinishCallback(
    rt: ServiceRuntime,
    token: number,
    callback: ((succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => void | Promise<void>) | undefined,
): void {
    if (!callback) return
    let list = rt.flightFinishCallbacks.get(token)
    if (!list) {
        list = []
        rt.flightFinishCallbacks.set(token, list)
    }
    if (!list.includes(callback)) {
        list.push(callback)
    }
}

function flushFlightFinishCallbacks(
    rt: ServiceRuntime,
    token: number,
    succeeded: boolean,
    errorMessage?: string,
    meta?: SessionRunFinishMeta,
): Promise<void> | undefined {
    const list = rt.flightFinishCallbacks.get(token)
    if (!list || list.length === 0) {
        rt.flightFinishCallbacks.delete(token)
        return undefined
    }
    rt.flightFinishCallbacks.delete(token)
    const pending: Promise<unknown>[] = []
    for (const cb of list) {
        try {
            const res = cb(succeeded, errorMessage, meta)
            if (res && typeof (res as Promise<unknown>).then === 'function') {
                pending.push(res as Promise<unknown>)
            }
        } catch (err) {
            console.error('[AgentStream] Error in flightFinishCallback:', err)
        }
    }
    if (pending.length === 0) {
        return undefined
    }
    return Promise.allSettled(pending).then(() => undefined)
}

function combineRunFinishCallbacks(
    a?: (succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => void | Promise<void>,
    b?: (succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => void | Promise<void>,
): ((succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => void | Promise<void>) | undefined {
    if (!a) return b
    if (!b) return a
    return (succeeded, errorMessage, meta) => {
        let resA: void | Promise<void>
        let resB: void | Promise<void>
        try {
            resA = a(succeeded, errorMessage, meta)
        } finally {
            resB = b(succeeded, errorMessage, meta)
        }
        const hasAsync =
            Boolean(resA && typeof (resA as Promise<void>).then === 'function') ||
            Boolean(resB && typeof (resB as Promise<void>).then === 'function')
        if (hasAsync) {
            return Promise.allSettled([
                Promise.resolve(resA),
                Promise.resolve(resB),
            ]).then(() => undefined)
        }
        return undefined
    }
}

function applySessionRunPolicy(
    payload: AgentSendPayload,
    policy?: SessionRunPolicy,
): AgentSendPayload {
    if (!policy) return payload
    return {
        ...payload,
        ...(policy.botId !== undefined ? { botId: policy.botId } : {}),
        ...(policy.claimToken !== undefined ? { claimToken: policy.claimToken } : {}),
        ...(policy.workingDirectory !== undefined ? { workingDirectory: policy.workingDirectory } : {}),
        ...(policy.clearProjectContext !== undefined ? { clearProjectContext: policy.clearProjectContext } : {}),
        ...(policy.modelId !== undefined ? { modelId: policy.modelId } : {}),
        ...(policy.reasoningEffort !== undefined ? { reasoningEffort: policy.reasoningEffort } : {}),
        ...(policy.customSystemPrompt !== undefined ? { customSystemPrompt: policy.customSystemPrompt } : {}),
        ...(policy.appendSystemPrompt !== undefined ? { appendSystemPrompt: policy.appendSystemPrompt } : {}),
        ...(policy.systemPromptRevision !== undefined ? { systemPromptRevision: policy.systemPromptRevision } : {}),
        ...(policy.expectedPromptRevision !== undefined ? { expectedPromptRevision: policy.expectedPromptRevision } : {}),
        ...(policy.ignoreGlobalSystemFiles !== undefined ? { ignoreGlobalSystemFiles: policy.ignoreGlobalSystemFiles } : {}),
        ...(policy.allowedToolNames !== undefined ? { allowedToolNames: policy.allowedToolNames } : {}),
        ...(policy.requestApproval !== undefined ? { requestApproval: policy.requestApproval } : {}),
        ...(policy.retryDelaysMs !== undefined ? { retryDelaysMs: policy.retryDelaysMs } : {}),
        ...(policy.retryOnAllErrors !== undefined ? { retryOnAllErrors: policy.retryOnAllErrors } : {}),
        ...(policy.turnVisibility !== undefined ? { turnVisibility: policy.turnVisibility } : {}),
        ...(policy.subagentExecutionMode !== undefined ? { subagentExecutionMode: policy.subagentExecutionMode } : {}),
        ...(policy.ensureSubagentsEnabled !== undefined ? { ensureSubagentsEnabled: policy.ensureSubagentsEnabled } : {}),
        ...(policy.subagentRoles !== undefined ? { subagentRoles: policy.subagentRoles } : {}),
        onRunFinish: combineRunFinishCallbacks(payload.onRunFinish, policy.onRunFinish),
    }
}

function isRemoteSessionRunActive(sessionId: string): boolean {
    const status = useSessionRunStore.getState().activeRuns[sessionId]?.status
    return Boolean(status && status !== 'idle')
}

async function waitAbortableMs(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
        throw createAbortError()
    }
    if (ms <= 0) return
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        const onAbort = () => {
            clearTimeout(timer)
            reject(createAbortError())
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

async function prepareWithRetry(
    service: AgentService,
    input: Parameters<AgentService['prepare']>[0],
    signal: AbortSignal,
): Promise<{ prepared: PreparedAgentRun; attemptsUsed: number }> {
    const retrySchedule =
        input.retryOnAllErrors && Array.isArray(input.retryDelaysMs)
            ? input.retryDelaysMs
            : []
    let attempt = 0
    while (true) {
        const remainingRetryDelays =
            input.retryDelaysMs !== undefined
                ? input.retryDelaysMs.slice(attempt)
                : undefined
        try {
            const prepared = await abortable(
                service.prepare({
                    ...input,
                    ...(remainingRetryDelays !== undefined ? { retryDelaysMs: remainingRetryDelays } : {}),
                }),
                signal,
            )
            return { prepared, attemptsUsed: attempt }
        } catch (prepError) {
            const isPrepAborted =
                signal.aborted ||
                isAbortError(prepError) ||
                (prepError instanceof AgentPreflightError && prepError.code === 'aborted')
            if (isPrepAborted || attempt >= retrySchedule.length) {
                throw prepError
            }
            const delayMs = retrySchedule[attempt] ?? 0
            attempt += 1
            await waitAbortableMs(delayMs, signal)
        }
    }
}

const pendingAcks = new Set<string>()
let ackRetryTimer: NodeJS.Timeout | null = null

const sessionActionQueues = new Map<string, Promise<any>>()

export interface ActionEpoch {
    global: number
    session: number
}

let globalActionEpoch = 0
const sessionActionEpochs = new Map<string, number>()

export function getSessionActionEpoch(sessionId: string): ActionEpoch {
    return {
        global: globalActionEpoch,
        session: sessionActionEpochs.get(sessionId) ?? 0,
    }
}

export function isEpochValid(sessionId: string, queued: ActionEpoch): boolean {
    if (queued.global !== globalActionEpoch) return false
    const currentSession = sessionActionEpochs.get(sessionId) ?? 0
    return currentSession === queued.session
}

export function bumpSessionActionEpoch(sessionId?: string): void {
    if (sessionId) {
        const cur = sessionActionEpochs.get(sessionId) ?? 0
        sessionActionEpochs.set(sessionId, cur + 1)
    } else {
        globalActionEpoch++
    }
}

export function __resetDelegateRunsForTests(): void {
    pendingAcks.clear()
    sessionActionQueues.clear()
    sessionActionEpochs.clear()
    globalActionEpoch = 0
    if (ackRetryTimer) {
        clearTimeout(ackRetryTimer)
        ackRetryTimer = null
    }
}

function queueSessionAction<T>(
    sessionId: string | null | undefined,
    action: () => Promise<T>,
    onCancelled?: () => void,
): Promise<T | undefined> {
    if (!sessionId) {
        return action()
    }
    const queueKey = sessionId
    const queuedEpoch = getSessionActionEpoch(queueKey)
    const prev = sessionActionQueues.get(queueKey)

    const executeIfEpochMatches = async (): Promise<T | undefined> => {
        if (!isEpochValid(queueKey, queuedEpoch)) {
            onCancelled?.()
            return undefined
        }
        return action()
    }

    if (!prev) {
        let run: Promise<T | undefined>
        try {
            run = executeIfEpochMatches()
        } catch (err) {
            return Promise.reject(err)
        }
        const cleanup = run.catch(() => {}).finally(() => {
            if (sessionActionQueues.get(queueKey) === cleanup) {
                sessionActionQueues.delete(queueKey)
            }
        })
        sessionActionQueues.set(queueKey, cleanup)
        return run
    }
    const next = prev.catch(() => {}).then(executeIfEpochMatches)
    const cleanup = next.catch(() => {}).finally(() => {
        if (sessionActionQueues.get(queueKey) === cleanup) {
            sessionActionQueues.delete(queueKey)
        }
    })
    sessionActionQueues.set(queueKey, cleanup)
    return next
}

function queueDelegateRun(
    rt: ServiceRuntime,
    req: SessionDelegateRunRequest,
): Promise<void> {
    const markDelegateRunFinished = (_succeeded: boolean) => {
        const ackId = req.requestId || req.userEntryId
        if (ackId) {
            void ackDelegateRunSafely(ackId)
        }
    }
    return queueSessionAction(
        req.sessionId,
        async () => {
            if (rt.disposed) {
                markDelegateRunFinished(false)
                return
            }
            await executeDelegateRun(rt, req)
        },
        () => {
            markDelegateRunFinished(false)
        },
    ).then(() => {})
}

function schedulePendingAcksRetry(): void {
    if (ackRetryTimer || pendingAcks.size === 0) return
    ackRetryTimer = setTimeout(async () => {
        ackRetryTimer = null
        if (pendingAcks.size === 0) return
        const ids = Array.from(pendingAcks)
        for (const ackId of ids) {
            await ackDelegateRunSafely(ackId, 1)
        }
        if (pendingAcks.size > 0) {
            schedulePendingAcksRetry()
        }
    }, 5000)
    ackRetryTimer.unref?.()
}

async function ackDelegateRunSafely(ackId: string, maxAttempts = 3): Promise<void> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const fn = getHostBridge()?.SessionAckDelegateRun
            if (typeof fn !== 'function') {
                throw new Error('SessionAckDelegateRun is not available on host bridge')
            }
            await fn(ackId)
            pendingAcks.delete(ackId)
            return
        } catch (err) {
            if (attempt === maxAttempts) {
                pendingAcks.add(ackId)
                schedulePendingAcksRetry()
                console.warn(`[AgentStream] Failed to ack delegate run ${ackId} after ${maxAttempts} attempts:`, err)
            } else {
                await new Promise((resolve) => setTimeout(resolve, 200 * attempt))
            }
        }
    }
}

function handleSessionAbort(
    rt: ServiceRuntime,
    service: AgentService,
    sessionId: string,
): void {
    if (!sessionId) return
    bumpSessionActionEpoch(sessionId)
    service.cancelSessionWarmers?.(sessionId)

    const flight = rt.runs.get(sessionId)
    const abortFinishPromise = flight
        ? abortFlightAndCleanup(rt, service, sessionId, flight)
        : undefined
    if (abortFinishPromise) {
        // Ensure async lease settlement (e.g. bot:settleRun) finishes before the next queued action runs.
        void queueSessionAction(sessionId, async () => {
            await abortFinishPromise
        })
    }

    rt.inFlightResumes.delete(sessionId)
    clearPendingSubAgentCallbackState(rt, sessionId)
    service.subAgents?.abortAllForParent(sessionId)

    for (const [t, p] of rt.pendingPreflights) {
        if (p.targetSessionId === sessionId) {
            p.abortController.abort()
            rt.pendingPreflights.delete(t)
        }
    }

    const steers = rt.pendingSteers.get(sessionId)
    if (steers) {
        rt.pendingSteers.delete(sessionId)
        for (const steer of steers) {
            removeStoppedFollowUp(sessionId, steer.id, flight?.runId)
            const cbs = rt.pendingSteerCallbacks.get(steer.id)
            rt.pendingSteerCallbacks.delete(steer.id)
            rt.pendingSteerItems.delete(steer.id)
            if (cbs) {
                for (const cb of cbs) {
                    try {
                        cb(false, 'Aborted', { aborted: true })
                    } catch {
                        // ignore
                    }
                }
            }
        }
    }

    const queue = rt.sessionQueues.get(sessionId)
    if (queue) {
        rt.sessionQueues.delete(sessionId)
        for (const item of queue) {
            removeStoppedFollowUp(sessionId, item.entry.id, flight?.runId)
            try {
                item.payload.onRunFinish?.(false, 'Aborted', { aborted: true })
            } catch {
                // ignore
            }
        }
    }

    emit(rt)
}

function handleSessionDeleted(
    rt: ServiceRuntime,
    service: AgentService,
    sessionId: string,
): void {
    if (!sessionId) return
    rt.deletedSessionIds.add(sessionId)
    while (rt.deletedSessionIds.size > 1000) {
        const oldest = rt.deletedSessionIds.values().next().value
        if (oldest) rt.deletedSessionIds.delete(oldest)
        else break
    }
    bumpSessionActionEpoch(sessionId)

    clearForkedSessionPromptState(sessionId)
    useSystemPromptBuildStore.getState().clearSession(sessionId)
    useSessionStore.getState().removeRemoteSession(sessionId)
    useUiStore.getState().clearSessionComposerDraft(sessionId)

    const flight = rt.runs.get(sessionId)
    if (flight) {
        abortFlightAndCleanup(rt, service, sessionId, flight)
    }

    rt.inFlightResumes.delete(sessionId)
    clearPendingSubAgentCallbackState(rt, sessionId)
    service.subAgents?.abortAllForParent(sessionId)

    for (const [t, p] of rt.pendingPreflights) {
        if (p.targetSessionId === sessionId) {
            p.abortController.abort()
            rt.pendingPreflights.delete(t)
        }
    }

    const steers = rt.pendingSteers.get(sessionId)
    if (steers) {
        rt.pendingSteers.delete(sessionId)
        for (const steer of steers) {
            const cbs = rt.pendingSteerCallbacks.get(steer.id)
            rt.pendingSteerCallbacks.delete(steer.id)
            rt.pendingSteerItems.delete(steer.id)
            if (cbs) {
                for (const cb of cbs) {
                    try {
                        cb(false)
                    } catch {
                        // ignore
                    }
                }
            }
        }
    }

    const queue = rt.sessionQueues.get(sessionId)
    if (queue) {
        rt.sessionQueues.delete(sessionId)
        for (const item of queue) {
            try {
                item.payload.onRunFinish?.(false)
            } catch {
                // ignore
            }
        }
    }

    rt.pendingTakeoverAborts.delete(sessionId)
    sessionActionQueues.delete(sessionId)
    service.evictSessionCache?.(sessionId)
    emit(rt)
}

async function executeDelegateRun(
    rt: ServiceRuntime,
    req: SessionDelegateRunRequest,
): Promise<void> {
    if (req.sessionId && rt.deletedSessionIds.has(req.sessionId)) {
        const ackId = req.requestId || req.userEntryId
        if (ackId) {
            void ackDelegateRunSafely(ackId)
        }
        return
    }
    const startEpoch = req.sessionId ? getSessionActionEpoch(req.sessionId) : null
    const dedupeKey =
        req.requestId ||
        (req.userEntryId ? `entry-${req.userEntryId}` : '') ||
        (req.sessionId ? `${req.sessionId}:${req.userEntryCreatedAt ?? req.text ?? ''}` : '')
    if (dedupeKey) {
        if (rt.completedDelegateRuns.has(dedupeKey)) {
            // Already completed successfully: re-send ACK to ensure cleanup on host/main process
            const ackId = req.requestId || req.userEntryId
            if (ackId) {
                void ackDelegateRunSafely(ackId)
            }
            return
        }
        if (rt.inFlightDelegateRuns.has(dedupeKey)) {
            // Currently executing: deduplicate without prematurely sending ACK
            return
        }
        rt.inFlightDelegateRuns.add(dedupeKey)
        if (rt.inFlightDelegateRuns.size > MAX_HOSTED_RUN_IDS) {
            const oldest = rt.inFlightDelegateRuns.values().next().value
            if (oldest) rt.inFlightDelegateRuns.delete(oldest)
        }
    }
    if (rt.disposed || !rt.sendHandler) {
        if (dedupeKey) {
            rt.inFlightDelegateRuns.delete(dedupeKey)
        }
        return
    }
    let finishReported = false
    const markDelegateRunFinished = (_outcome: boolean) => {
        if (finishReported) return
        finishReported = true
        const ackId = req.requestId || req.userEntryId
        if (!rt.disposed) {
            if (dedupeKey) {
                rt.inFlightDelegateRuns.delete(dedupeKey)
                rt.completedDelegateRuns.add(dedupeKey)
                while (rt.completedDelegateRuns.size > MAX_HOSTED_RUN_IDS) {
                    const oldest = rt.completedDelegateRuns.values().next().value
                    if (oldest) rt.completedDelegateRuns.delete(oldest)
                    else break
                }
            }
            if (ackId) {
                void ackDelegateRunSafely(ackId)
            }
        } else {
            if (dedupeKey) {
                rt.inFlightDelegateRuns.delete(dedupeKey)
            }
        }
    }

    let invokedSendInternal = false
    const broadcastPreStartCancellation = (
        reason: 'aborted' | 'error',
        message?: string,
    ) => {
        if (!req.sessionId || (!req.userEntryId && !req.requestId)) return
        if (rt.deletedSessionIds.has(req.sessionId)) return
        const eventRunId = createId()
        rememberHostedRunId(rt, eventRunId)
        const event: AgentRunEvent =
            reason === 'aborted'
                ? {
                      type: 'aborted',
                      sessionId: req.sessionId,
                      runId: eventRunId,
                      ...(req.userEntryId ? { userEntryId: req.userEntryId } : {}),
                      ...(req.requestId ? { requestId: req.requestId } : {}),
                  }
                : {
                      type: 'error',
                      sessionId: req.sessionId,
                      runId: eventRunId,
                      message: message || 'Delegated run failed',
                      ...(req.userEntryId ? { userEntryId: req.userEntryId } : {}),
                      ...(req.requestId ? { requestId: req.requestId } : {}),
                  }
        void getHostBridge()?.SessionBroadcastStreamEvent(req.sessionId, eventRunId, event)
    }

    try {
        if (req.action === 'compact') {
            await executeDelegatedCompact(rt, req, startEpoch, markDelegateRunFinished)
            return
        }
        if (req.action === 'resume') {
            await executeDelegatedResume(rt, req, startEpoch, markDelegateRunFinished)
            return
        }
        if (req.sessionId) {
            const exists = useSessionStore
                .getState()
                .sessions.some((s) => s.id === req.sessionId)
            if (!exists) {
                const titleSource =
                    req.text?.trim() ||
                    (req.images && req.images.length > 0
                        ? req.images[0]?.name || 'image'
                        : '')
                const now = Date.now()
                useSessionStore.getState().upsertRemoteSession({
                    id: req.sessionId,
                    title: deriveSessionTitle(
                        titleSource,
                        useSettingsStore.getState().settings.locale,
                    ),
                    projectId: req.projectId ?? undefined,
                    branch: req.branch ?? undefined,
                    pinned: false,
                    createdAt: now,
                    updatedAt: now,
                })
            }

            const runtimeSettings: Pick<Session, 'modelId' | 'reasoningEffort' | 'speed'> = {}
            if (typeof req.modelId === 'string') {
                runtimeSettings.modelId = req.modelId
            }
            if (typeof req.reasoningEffort === 'string') {
                runtimeSettings.reasoningEffort = req.reasoningEffort
            }
            if (req.speed === 'standard' || req.speed === 'fast' || req.speed === 'max') {
                runtimeSettings.speed = req.speed
            }
            if (Object.keys(runtimeSettings).length > 0) {
                useSessionStore
                    .getState()
                    .setSessionRuntimeSettings(req.sessionId, runtimeSettings)
            }
            await ensureSessionSnapshot(req.sessionId)
        }
        if (
            rt.disposed ||
            (req.sessionId && rt.deletedSessionIds.has(req.sessionId)) ||
            (req.sessionId && startEpoch && !isEpochValid(req.sessionId, startEpoch))
        ) {
            if (!req.sessionId || !rt.deletedSessionIds.has(req.sessionId)) {
                broadcastPreStartCancellation('aborted')
            }
            markDelegateRunFinished(false)
            return
        }
        const handler = rt.sendInternalHandler ?? rt.sendHandler
        if (rt.disposed || !handler) {
            if (!req.sessionId || !rt.deletedSessionIds.has(req.sessionId)) {
                broadcastPreStartCancellation('aborted')
            }
            markDelegateRunFinished(false)
            return
        }
        invokedSendInternal = handler === rt.sendInternalHandler
        const sendResult = await handler({
            text: req.text ?? '',
            images: req.images?.map((img) => ({
                id: createId(),
                data: img.data,
                mimeType: img.mimeType,
                name: img.name ?? 'image',
                width: 0,
                height: 0,
            })),
            projectId: req.projectId,
            branch: req.branch,
            sessionId: req.sessionId,
            modelId: req.modelId,
            reasoningEffort: req.reasoningEffort,
            speed: req.speed,
            editMessageId: req.editMessageId,
            userEntryId: req.userEntryId,
            requestId: req.requestId,
            userEntryCreatedAt: req.userEntryCreatedAt,
            isNewSession: req.isNewSession,
            skillReferences: req.skillReferences,
            followUpMode: req.followUpMode,
            ...(req.subagentExecutionMode !== undefined
                ? { subagentExecutionMode: req.subagentExecutionMode }
                : {}),
            ...(req.ensureSubagentsEnabled !== undefined
                ? { ensureSubagentsEnabled: req.ensureSubagentsEnabled }
                : {}),
            ...(Array.isArray(req.subagentRoles)
                ? {
                      subagentRoles: req.subagentRoles.filter(
                          (item): item is SubagentRole =>
                              Boolean(
                                  item &&
                                      typeof item === 'object' &&
                                      typeof item.id === 'string' &&
                                      typeof item.name === 'string' &&
                                      typeof item.description === 'string' &&
                                      typeof item.modelId === 'string' &&
                                      typeof item.reasoningEffort === 'string',
                              ),
                      ),
                  }
                : {}),
            ...(req.turnVisibility !== undefined
                ? { turnVisibility: req.turnVisibility }
                : {}),
            ...(req.userEntryVisibility !== undefined
                ? { userEntryVisibility: req.userEntryVisibility }
                : {}),
            ...(req.preserveTitle !== undefined ? { preserveTitle: req.preserveTitle } : {}),
            ...(req.updateProjectDefaults !== undefined
                ? { updateProjectDefaults: req.updateProjectDefaults }
                : {}),
            onRunFinish: markDelegateRunFinished,
        })
        if (!sendResult) {
            broadcastPreStartCancellation('aborted')
            markDelegateRunFinished(false)
        }
    } catch (error) {
        markDelegateRunFinished(false)
        const isDeleted = Boolean(req.sessionId && rt.deletedSessionIds.has(req.sessionId))
        const isAborted =
            isAbortError(error) ||
            (error instanceof AgentPreflightError && error.code === 'aborted')
        if (!invokedSendInternal && !isDeleted) {
            broadcastPreStartCancellation(
                isAborted ? 'aborted' : 'error',
                error instanceof Error ? error.message : String(error ?? 'Delegated run failed'),
            )
        }
        if (req.sessionId) {
            void getHostBridge()?.SessionBroadcastRunStatus(
                req.sessionId,
                'idle',
                '',
                '',
            )
        }
        if (!isAborted && !isDeleted) {
            toastPreflight(error)
        }
    }
}

/** Delegated `/compact` from a remote client; it never creates a session or a chat message. */
async function executeDelegatedCompact(
    rt: ServiceRuntime,
    req: SessionDelegateRunRequest,
    startEpoch: ReturnType<typeof getSessionActionEpoch> | null,
    finish: (succeeded: boolean) => void,
): Promise<void> {
    const sessionId = req.sessionId
    if (!sessionId) {
        finish(false)
        return
    }
    const hasActiveRun = () => {
        const flight = rt.runs.get(sessionId)
        return Boolean(flight && flight.runStatus !== 'idle')
    }
    // Clears the requester's pending state when compaction cannot start, unless a run owns the status.
    const skip = () => {
        if (!hasActiveRun()) {
            void getHostBridge()?.SessionBroadcastRunStatus(sessionId, 'idle', '', '')
        }
        finish(false)
    }
    if (!rt.compactHandler || !useSessionStore.getState().sessions.some((s) => s.id === sessionId)) {
        skip()
        return
    }
    await ensureSessionSnapshot(sessionId)
    const compactHandler = rt.compactHandler
    if (
        !compactHandler ||
        rt.disposed ||
        rt.deletedSessionIds.has(sessionId) ||
        (startEpoch && !isEpochValid(sessionId, startEpoch)) ||
        hasActiveRun() ||
        useMessageStore.getState().getEntriesSnapshot(sessionId).length === 0
    ) {
        skip()
        return
    }
    try {
        await compactHandler(req.text ?? '', sessionId)
        finish(true)
    } catch (error) {
        // Once started, compact() toasts its failures and broadcasts idle itself.
        finish(false)
        if (!isAbortError(error)) {
            console.warn('[AgentStream] Delegated compact failed:', error)
        }
    }
}

/** Delegated resume from a remote client; resumes an interrupted turn without adding a user entry. */
async function executeDelegatedResume(
    rt: ServiceRuntime,
    req: SessionDelegateRunRequest,
    startEpoch: ReturnType<typeof getSessionActionEpoch> | null,
    finish: (succeeded: boolean) => void,
): Promise<void> {
    const sessionId = req.sessionId
    if (!sessionId) {
        finish(false)
        return
    }
    const hasActiveRun = () => {
        const flight = rt.runs.get(sessionId)
        return Boolean(flight && flight.runStatus !== 'idle')
    }
    // Clears the requester's pending state when resume cannot start, unless a run owns the status.
    const skip = () => {
        if (!hasActiveRun()) {
            void getHostBridge()?.SessionBroadcastRunStatus(sessionId, 'idle', '', '')
        }
        finish(false)
    }
    if (!rt.resumeHandler || !useSessionStore.getState().sessions.some((s) => s.id === sessionId)) {
        skip()
        return
    }
    await ensureSessionSnapshot(sessionId)
    const resumeHandler = rt.resumeHandler
    if (
        !resumeHandler ||
        rt.disposed ||
        rt.deletedSessionIds.has(sessionId) ||
        (startEpoch && !isEpochValid(sessionId, startEpoch)) ||
        hasActiveRun()
    ) {
        skip()
        return
    }
    try {
        const resumedId = await resumeHandler(sessionId, finish, req.initialPromptRetry)
        if (!resumedId) {
            skip()
        }
    } catch (error) {
        skip()
        if (!isAbortError(error)) {
            console.warn('[AgentStream] Delegated resume failed:', error)
        }
    }
}

export function getRuntime(service: AgentService): ServiceRuntime {
    let rt = runtimes.get(service)
    if (!rt) {
        rt = createRuntime()
        runtimes.set(service, rt)
    }
    if (!rt.disposed) {
        activeCallbackRuntime = rt
    }
    return rt
}

function emit(rt: ServiceRuntime): void {
    rt.snapshotCache.clear()
    for (const listener of rt.listeners) listener()
}

function joinUserEntryText(entry: UserEntry): string {
    return entry.content
        .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
}

function extractUserEntryImages(entry: UserEntry): ComposerImage[] {
    return entry.content
        .filter((b): b is Extract<ContentBlock, { type: 'image' }> => b.type === 'image')
        .map((b, index) => ({
            id: `img-${entry.id}-${index}`,
            name: 'image',
            mimeType: b.mimeType,
            data: b.data,
            width: 0,
            height: 0,
            kind: 'image' as const,
        }))
}

function broadcastFollowUpPending(entry: UserEntry, runId: string): void {
    if (!entry.pendingStatus) return
    void getHostBridge()?.SessionBroadcastStreamEvent?.(entry.sessionId, runId, {
        type: 'follow-up-pending',
        userEntryId: entry.id,
        pendingStatus: entry.pendingStatus,
        createdAt: entry.createdAt,
    })
}

function isDelegatedFirstPromptAt(
    session: Session | undefined,
    entries: readonly ConversationEntry[],
    payload: Pick<AgentSendPayload, 'isNewSession' | 'userEntryId' | 'userEntryCreatedAt'>,
): boolean {
    if (payload.isNewSession !== true || !payload.userEntryId) {
        return false
    }
    const matchingUserEntry = entries.find(
        (entry): entry is UserEntry =>
            entry.kind === 'user' && entry.id === payload.userEntryId,
    )
    if (matchingUserEntry) {
        return (
            session?.firstPromptAt === matchingUserEntry.createdAt ||
            (typeof payload.userEntryCreatedAt === 'number' &&
                session?.firstPromptAt === payload.userEntryCreatedAt)
        )
    }
    return (
        typeof payload.userEntryCreatedAt === 'number' &&
        session?.firstPromptAt === payload.userEntryCreatedAt
    )
}

function resolveSendHistory(
    sessionId: string | null | undefined,
    session: Session | undefined,
    entries: readonly ConversationEntry[],
    payload: Pick<
        AgentSendPayload,
        'editMessageId' | 'isNewSession' | 'userEntryId' | 'userEntryCreatedAt'
    >,
): { isNewSession: boolean; pendingUsers?: UserEntry[] } {
    // A queued or delegated follow-up can predate the failure of the first build.
    const pendingUsers = session && !payload.editMessageId ? pendingInitialPromptUsers(session, entries) : undefined
    if (pendingUsers) return { isNewSession: true, pendingUsers }
    if (
        payload.editMessageId ||
        session?.pendingSystemPromptFrom ||
        (sessionId && isForkedSession(sessionId)) ||
        payload.isNewSession === false
    ) {
        return { isNewSession: false }
    }
    // A pre-created project session can fail preflight before its first user message is accepted.
    if (!session?.firstPromptAt && entries.length > 0 && entries.every(isEnhancementErrorCard)) {
        return { isNewSession: true, pendingUsers: [] }
    }
    const allowOwnDelegatedUserEntry =
        payload.isNewSession === true && Boolean(payload.userEntryId)
    const ownIndex = allowOwnDelegatedUserEntry
        ? entries.findIndex(
              (entry) =>
                  entry.kind === 'user' && entry.id === payload.userEntryId,
          )
        : -1
    const hasBlockingEntry =
        ownIndex >= 0
            ? entries.some((entry, idx) => {
                  if (idx === ownIndex) {
                      return false
                  }
                  if (idx < ownIndex) {
                      return !(
                          entry.kind === 'user' &&
                          entry.pendingStatus === 'queue'
                      )
                  }
                  // Trailing optimistic user messages sent before the first turn executed
                  // do not turn the first turn into an existing conversation, but any
                  // non-user entry (assistant/tool/compaction) indicates prior execution.
                  return entry.kind !== 'user'
              })
            : entries.some(
                  (entry) =>
                      !(entry.kind === 'user' && entry.pendingStatus === 'queue'),
              )
    if (hasBlockingEntry) {
        return { isNewSession: false }
    }
    if (typeof session?.firstPromptAt === 'number' && session.firstPromptAt > 0) {
        if (!isDelegatedFirstPromptAt(session, entries, payload)) {
            return { isNewSession: false }
        }
    }
    return { isNewSession: true }
}

function markSteerQueued(steer: UserEntry): UserEntry {
    const store = useMessageStore.getState()
    const existing = store.getEntriesSnapshot(steer.sessionId).find((entry) => entry.id === steer.id)
    const queued: UserEntry = {
        ...(existing?.kind === 'user' ? existing : steer),
        pendingStatus: 'queue',
    }
    store.replaceEntry(queued)
    return queued
}

function removePendingFollowUp(sessionId: string, entryId: string, runId = ''): void {
    useMessageStore.getState().removeEntry(sessionId, entryId)
    schedulePersist(true)
    void getHostBridge()?.SessionBroadcastStreamEvent?.(sessionId, runId, {
        type: 'follow-up-removed',
        userEntryId: entryId,
    })
}

function removeStoppedFollowUp(sessionId: string, entryId: string, runId?: string): void {
    // Never remove an entry that has already been activated into regular history.
    const entry = useMessageStore.getState().getEntriesSnapshot(sessionId).find((entry) => entry.id === entryId)
    if (entry?.kind === 'user' && entry.pendingStatus) {
        removePendingFollowUp(sessionId, entryId, runId)
    }
}

function processNextQueuedMessage(rt: ServiceRuntime, sessionId: string): void {
    void queueSessionAction(sessionId, async () => {
        if (rt.disposed || !rt.sendHandler) return
        if (rt.runs.has(sessionId)) {
            // Already a flight active (e.g. newly arrived delegation started), leave queue intact
            return
        }
        const queue = rt.sessionQueues.get(sessionId)
        if (!queue || queue.length === 0) return
        const queuedItems = queue.splice(0, queue.length)
        rt.sessionQueues.delete(sessionId)

        const executionStartTime = Date.now()
        const queuedUserEntryIds: string[] = queuedItems.map((item) => item.entry.id)

        const firstItem = queuedItems[0]
        const lastItem = queuedItems[queuedItems.length - 1]

        const callbacks = queuedItems
            .map((item) => item.payload.onRunFinish)
            .filter(
                (
                    cb,
                ): cb is (
                    succeeded: boolean,
                    errorMessage?: string,
                    meta?: SessionRunFinishMeta,
                ) => void | Promise<void> => typeof cb === 'function',
            )

        const combinedOnRunFinish = callbacks.length > 0
            ? (succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => {
                  for (const cb of callbacks) {
                      try {
                          void cb(succeeded, errorMessage, meta)
                      } catch (err) {
                          console.error('[AgentStream] Error in queued onRunFinish:', err)
                      }
                  }
              }
            : undefined

        const hasAnyVisibility = queuedItems.some(
            (item) => item.payload.turnVisibility !== undefined,
        )
        const hasVisibleTurn = queuedItems.some(
            (item) => item.payload.turnVisibility !== 'internal',
        )
        const hasAnyTrigger = queuedItems.some((item) => item.payload.trigger !== undefined)
        const hasUserTrigger = queuedItems.some(
            (item) =>
                item.payload.trigger !== 'subagent-callback' &&
                !(item.payload.botId && item.payload.claimToken),
        )
        const combinedTurnVisibility = hasAnyVisibility
            ? (hasVisibleTurn ? ('visible' as const) : ('internal' as const))
            : lastItem.payload.turnVisibility
        const combinedTrigger = hasAnyTrigger
            ? (hasUserTrigger ? ('user' as const) : lastItem.payload.trigger)
            : lastItem.payload.trigger
        const combinedDeliveryIds = Array.from(
            new Set(
                queuedItems.flatMap(
                    (item) => item.payload.subagentCallbackDeliveryIds ?? [],
                ),
            ),
        )

        try {
            const handler = rt.sendInternalHandler ?? rt.sendHandler
            if (handler) {
                await handler(
                    {
                        ...lastItem.payload,
                        ...(combinedTurnVisibility !== undefined
                            ? { turnVisibility: combinedTurnVisibility }
                            : {}),
                        ...(combinedTrigger !== undefined
                            ? { trigger: combinedTrigger }
                            : {}),
                        ...(combinedDeliveryIds.length > 0
                            ? { subagentCallbackDeliveryIds: combinedDeliveryIds }
                            : {}),
                        sessionId,
                        userEntryId: firstItem.entry.id,
                        queuedUserEntryIds,
                        userEntryCreatedAt: executionStartTime,
                        isQueuedExecution: true,
                        onRunFinish: combinedOnRunFinish,
                    },
                    lastItem.options,
                )
            }
        } catch (err) {
            console.error('[AgentStream] Queued execution failed:', err)
            try {
                combinedOnRunFinish?.(false)
            } catch {
                // best-effort
            }
        }
    })
}

export function dequeueQueuedMessage(
    rt: ServiceRuntime,
    sessionId: string,
    messageId: string,
): { text: string; images?: ComposerImage[] } | null {
    // 1. Pending steer check
    const steers = rt.pendingSteers.get(sessionId)
    if (steers) {
        const index = steers.findIndex((s) => s.id === messageId)
        if (index !== -1) {
            const [removed] = steers.splice(index, 1)
            if (steers.length === 0) {
                rt.pendingSteers.delete(sessionId)
            }
            const cbs = rt.pendingSteerCallbacks.get(removed.id)
            rt.pendingSteerCallbacks.delete(removed.id)
            rt.pendingSteerItems.delete(removed.id)
            if (cbs && cbs.length > 0) {
                for (const c of cbs) {
                    try {
                        c(false)
                    } catch (err) {
                        console.error('[AgentStream] Error in dequeued steer onRunFinish:', err)
                    }
                }
            }
            const text = joinUserEntryText(removed)
            const images = extractUserEntryImages(removed)
            removePendingFollowUp(sessionId, messageId, rt.runs.get(sessionId)?.runId)
            emit(rt)
            return { text, images }
        }
    }

    // 2. Session queue check
    const queue = rt.sessionQueues.get(sessionId)
    if (queue) {
        const index = queue.findIndex((item) => item.entry.id === messageId)
        if (index !== -1) {
            const [removed] = queue.splice(index, 1)
            if (queue.length === 0) {
                rt.sessionQueues.delete(sessionId)
            }
            try {
                removed.payload.onRunFinish?.(false)
            } catch (err) {
                console.error('[AgentStream] Error in dequeued onRunFinish:', err)
            }
            const text = joinUserEntryText(removed.entry)
            const images = extractUserEntryImages(removed.entry)
            removePendingFollowUp(sessionId, messageId, rt.runs.get(sessionId)?.runId)
            emit(rt)
            return { text, images }
        }
    }

    // 3. Fallback: check messageStore entry directly
    const entries = useMessageStore.getState().getEntriesSnapshot(sessionId)
    const entry = entries.find((e) => e.id === messageId)
    if (entry && entry.kind === 'user' && entry.pendingStatus) {
        const text = joinUserEntryText(entry)
        const images = extractUserEntryImages(entry)
        removePendingFollowUp(sessionId, messageId, rt.runs.get(sessionId)?.runId)
        emit(rt)
        return { text, images }
    }

    return null
}

function releaseFlight(
    rt: ServiceRuntime,
    sessionId: string,
    flightToken: number,
    wasAborted = false,
): void {
    const flight = rt.runs.get(sessionId)
    if (flight && flight.flightToken === flightToken) {
        rt.runs.delete(sessionId)
        emit(rt)
        if (!wasAborted) {
            processNextQueuedMessage(rt, sessionId)
        }
    }
}

function reportSystemPromptBuild(
    rt: ServiceRuntime,
    sessionId: string,
    runId: string,
    flightToken: number,
): (active: boolean) => void {
    return (active) => {
        const flight = rt.runs.get(sessionId)
        const isCurrent = flight?.flightToken === flightToken &&
            !flight.abortController.signal.aborted && !rt.disposed && !rt.deletedSessionIds.has(sessionId)
        if (!active || isCurrent) useSystemPromptBuildStore.getState().setBuilding(sessionId, runId, active)
        if (isCurrent) {
            void getHostBridge()?.SessionBroadcastRunStatus(
                sessionId, active ? 'building-system-prompt' : 'running', runId, '',
            )
        }
    }
}

function abortFlightAndCleanup(
    rt: ServiceRuntime,
    service: AgentService,
    sessionId: string,
    flight: SessionRunFlight,
): Promise<void> | undefined {
    const runId = flight.runId
    flight.abortController.abort()
    // A terminal event has already committed locally. Stopping now cancels only mirror delivery.
    if (!flight.terminal) interruptActiveRun(service, sessionId, runId)
    useSessionRunStore.getState().clearRun(sessionId)
    void getHostBridge()?.SessionBroadcastRunStatus(sessionId, 'idle', runId, '')
    rt.runs.delete(sessionId)
    const finishPromise = flight.terminal
        ? flushFlightFinishCallbacks(rt, flight.flightToken, flight.terminal.succeeded, flight.terminal.errorMessage, { aborted: false })
        : flushFlightFinishCallbacks(rt, flight.flightToken, false, 'Aborted', { aborted: true })
    emit(rt)
    return finishPromise
}

function interruptActiveRun(service: AgentService, sessionId: string, runId: string): void {
    if (runId) {
        useSystemPromptBuildStore.getState().setBuilding(sessionId, runId, false)
        try {
            service.abort(runId)
        } catch {
            // best-effort
        }
        const adapter = createAgentEventAdapter(useMessageStore)
        adapter.apply({
            type: 'aborted',
            sessionId,
            runId,
        })
        adapter.apply({
            type: 'agent-end',
            sessionId,
            runId,
        })
    }
    const entries = useMessageStore.getState().getEntriesSnapshot(sessionId)
    const now = Date.now()
    let lastAssistantIndex = -1
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.kind === 'assistant') {
            lastAssistantIndex = i
            break
        }
    }
    if (lastAssistantIndex >= 0) {
        const target = entries[lastAssistantIndex] as AssistantEntry
        if (target.status === 'streaming') {
            useMessageStore.getState().replaceEntry({
                ...target,
                status: 'aborted',
                stopReason: 'aborted',
                completedAt: now,
            })
        } else {
            useMessageStore.getState().replaceEntry({
                ...target,
                completedAt: now,
                interrupted: true,
            } as any)
        }
    }
}

/** Test helper — reset a service runtime (or no-op when service is null). */
export function __resetAgentStreamForTests(service?: AgentService | null): void {
    if (service) {
        nativeBindings.delete(service)
        const unsub = nativeUnsubscribes.get(service)
        if (unsub) {
            try {
                unsub()
            } catch {
                // best-effort
            }
            nativeUnsubscribes.delete(service)
        }
        const rt = runtimes.get(service)
        if (!rt) return
        for (const p of rt.pendingPreflights.values()) {
            try {
                p.abortController.abort()
            } catch {
                // best-effort
            }
        }
        rt.pendingPreflights.clear()
        rt.inFlightResumes.clear()
        for (const flight of rt.runs.values()) {
            try {
                flight.abortController.abort()
            } catch {
                // best-effort
            }
        }
        rt.runs.clear()
        rt.flightToken += 1
        rt.disposed = false
        rt.hostedRunIds.clear()
        rt.pendingTakeoverAborts.clear()
        clearPendingSubAgentCallbackState(rt)
        rt.sendHandler = undefined
        rt.sendInternalHandler = undefined
        rt.compactHandler = undefined
        rt.resumeHandler = undefined
        rt.skills = []
        rt.prompts = []
        rt.lastDiagnostics = []
        emit(rt)
        return
    }
    // Legacy no-arg reset cannot clear WeakMap entries; tests should pass service.
}

/**
 * Dispose per-service hook runtime first, then the service itself.
 * Sets disposed + idle snapshot and notifies current listeners, aborts controllers.
 * Keeps the WeakMap tombstone so the same service cannot recreate flight state;
 * listeners may still unsubscribe after notify. Idempotent.
 */
export async function disposeAgentRuntime(service: AgentService): Promise<void> {
    const rt = runtimes.get(service) ?? getRuntime(service)
    if (!rt.disposed) {
        rt.disposed = true
        rt.flightToken += 1
        for (const p of rt.pendingPreflights.values()) {
            try {
                p.abortController.abort()
            } catch {
                // best-effort
            }
        }
        rt.pendingPreflights.clear()
        rt.inFlightResumes.clear()
        for (const timer of rt.subAgentCallbackRetryTimers.values()) {
            clearTimeout(timer)
        }
        rt.subAgentCallbackRetryTimers.clear()
        if (rt.pendingCallbacksHydrateRetryTimer !== undefined) {
            clearTimeout(rt.pendingCallbacksHydrateRetryTimer)
            rt.pendingCallbacksHydrateRetryTimer = undefined
        }
        rt.pendingCallbacksSessionUnsub?.()
        rt.pendingCallbacksSessionUnsub = undefined
        for (const [sessionId, flight] of rt.runs) {
            const runId = flight.runId
            try {
                flight.abortController.abort()
            } catch {
                // best-effort
            }
            if (runId) {
                try {
                    service.abort(runId)
                } catch {
                    // best-effort
                }
            }
            void getHostBridge()?.SessionBroadcastRunStatus(
                sessionId,
                'idle',
                runId,
                '',
            )
        }
        rt.runs.clear()
        const unsub = nativeUnsubscribes.get(service)
        if (unsub) {
            try {
                unsub()
            } catch {
                // best-effort
            }
            nativeUnsubscribes.delete(service)
        }
        emit(rt)
        // Keep the set so unsubscribe still works; do not delete WeakMap entry
        // (tombstone prevents a fresh non-disposed runtime for this service).
    }
    if (activeCallbackRuntime === rt) {
        activeCallbackRuntime = null
    }
    clearPendingCallbacksPersistRetry(rt)
    await rt.pendingCallbacksPersistChain.catch(() => {})
    if (rt.pendingCallbacksPersistedVersion < rt.pendingCallbacksMutationVersion) {
        // Perform one final flush so any unconfirmed revoke/cleanup mutation is durably
        // persisted to KVStore before clearing in-memory state.
        await persistPendingSubAgentCallbacks(rt).catch(() => {})
    }
    clearPendingSubAgentCallbackState(rt)
    await Promise.resolve(service.dispose())
}

/** Test helper — read current snapshot for a service. */
export function __getAgentStreamSnapshotForTests(
    service: AgentService,
    scopedSessionId?: string | null,
): StreamSnapshot {
    const rt = getRuntime(service)
    return getSnapshotForSession(rt, scopedSessionId)
}

function resolveProjectPathsById(
    projectId: string | null | undefined,
): string[] {
    if (!projectId) return []
    const project = useProjectStore
        .getState()
        .projects.find((item) => item.id === projectId)
    return project ? getProjectPaths(project) : []
}

function resolveProjectIdForSession(sessionId: string | null): string | null {
    if (!sessionId) return null
    const session = useSessionStore
        .getState()
        .sessions.find((item) => item.id === sessionId)
    return session?.projectId ?? null
}

function resolveSettingsForSession(session: Session) {
    const settings = { ...useSettingsStore.getState().settings }
    return {
        ...settings,
        modelId: session.modelId ?? settings.modelId,
        reasoningLevel: session.reasoningEffort ?? settings.reasoningLevel,
        speed: session.speed ?? settings.speed,
    }
}

function resolveSettingsForPayload(
    session: Session | undefined,
    payload: Pick<AgentSendPayload, 'modelId' | 'reasoningEffort' | 'speed'>,
) {
    const settings = session
        ? resolveSettingsForSession(session)
        : { ...useSettingsStore.getState().settings }
    return {
        ...settings,
        modelId: payload.modelId ?? settings.modelId,
        reasoningLevel: payload.reasoningEffort ?? settings.reasoningLevel,
        speed: payload.speed ?? settings.speed,
    }
}

function createRuntimeSettingsResolver(targetSessionId: string) {
    return () => {
        const session = useSessionStore
            .getState()
            .sessions.find((s) => s.id === targetSessionId)
        const settings = useSettingsStore.getState().settings
        return {
            reasoningLevel: session?.reasoningEffort ?? settings.reasoningLevel,
            reasoningEffort: session?.reasoningEffort ?? settings.reasoningLevel,
            speed: session?.speed ?? settings.speed,
            modelSettings: settings.modelSettings,
            systemPromptEnhancement: settings.systemPromptEnhancement,
        }
    }
}

function isEnhancementFailure(code?: string): boolean {
    return code === 'system_prompt_enhancement_failed' || code === 'system_prompt_enhancement_no_model'
}

function preflightDetails(error: unknown, isNewSession: boolean): { preflightCode?: string; initialPromptFailure?: boolean } {
    if (!(error instanceof AgentPreflightError)) return {}
    return {
        preflightCode: error.code,
        ...(isEnhancementFailure(error.code) ? { initialPromptFailure: isNewSession } : {}),
    }
}

const ENHANCEMENT_ERROR_SUFFIX = '-preflight-error'

function isEnhancementErrorCard(entry: ConversationEntry): boolean {
    return entry.kind === 'assistant' && entry.status === 'error' &&
        entry.content.length === 0 && entry.id.endsWith(ENHANCEMENT_ERROR_SUFFIX)
}

function pendingInitialPromptUsers(
    session: Session,
    entries: readonly ConversationEntry[],
    retry?: InitialPromptRetry,
): UserEntry[] | undefined {
    const first = entries[0]
    if (first?.kind !== 'user' || first.pendingStatus || session.pendingSystemPromptFrom || isForkedSession(session.id)) return
    // Older sessions have only the generated error card. An explicit false means a continuation failed.
    const legacyFailure = entries[1] && isEnhancementErrorCard(entries[1])
    if (!(first.pendingInitialPrompt ?? legacyFailure)) return
    if (retry) {
        // A delegated retry must match the latest refreshed user, not just an unchanged first message.
        const last = entries[entries.length - 1]
        if (last?.id !== retry.id || last.createdAt !== retry.createdAt) return
        if (entries.some((entry) => entry.kind !== 'user' || entry.pendingStatus)) return
    }
    // Keep every user message, but never reinterpret a real assistant, tool or compaction entry as preflight.
    const users: UserEntry[] = [{ ...first, pendingInitialPrompt: true }]
    for (const entry of entries.slice(1)) {
        if (entry.kind === 'user') {
            users.push(entry.pendingStatus ? { ...entry, pendingStatus: undefined } : entry)
        } else if (!isEnhancementErrorCard(entry)) {
            return
        }
    }
    return users
}

function hasLiveFollowUp(rt: ServiceRuntime, sessionId: string): boolean {
    // The queue may still own the next turn while its predecessor's finish callbacks settle.
    return Boolean(rt.sessionQueues.get(sessionId)?.length || rt.pendingSteers.get(sessionId)?.length) ||
        Array.from(rt.pendingPreflights.values()).some((flight) => flight.targetSessionId === sessionId)
}

function clearPendingInitialPrompt(user: UserEntry): void {
    // The runtime emits agent-start only after resolving the effective system prompt.
    const store = useMessageStore.getState()
    const live = store.getEntriesSnapshot(user.sessionId)[0]
    if (live?.kind === 'user' && live.id === user.id && live.createdAt === user.createdAt && live.pendingInitialPrompt) {
        store.replaceEntry(withoutPendingPrompt(live))
        schedulePersist(true)
    }
}

function withoutPendingPrompt(entry: UserEntry): UserEntry {
    const copy = { ...entry }
    delete copy.pendingInitialPrompt
    return copy
}

function markInitialPromptFailure(entries: readonly ConversationEntry[], initial: boolean): void {
    const first = entries[0]
    if (first?.kind === 'user' && !first.pendingInitialPrompt && entries.every((entry) => entry.kind === 'user')) {
        // Retain the intent even if the next build is interrupted after removing the error card.
        useMessageStore.getState().replaceEntry({ ...first, pendingInitialPrompt: initial })
    }
}

function recordEnhancementFailure(event: Extract<AgentRunEvent, { type: 'error' }>): void {
    const id = `${event.runId}${ENHANCEMENT_ERROR_SUFFIX}`
    const store = useMessageStore.getState()
    const entries = store.getEntriesSnapshot(event.sessionId)
    if (entries.some((entry) => entry.id === id)) return
    markInitialPromptFailure(entries, event.initialPromptFailure === true)
    store.appendEntry({
        id, sessionId: event.sessionId, createdAt: Date.now(), kind: 'assistant',
        content: [], status: 'error', stopReason: 'error', errorMessage: event.message,
    })
}

/**
 * Appends a hidden terminal error assistant entry when a silent internal turn (e.g., Bot background wakeup)
 * fails before any assistant entry is produced, preventing a dangling user entry from triggering
 * repeated crash-recovery resumes instead of waiting for the scheduled timer cadence.
 */
function appendSilentInternalErrorEntryIfNeeded(
    sessionId: string,
    errorMessage: string,
    modelId?: string,
    initialPromptFailure?: boolean,
): void {
    const store = useMessageStore.getState()
    const entries = store.getEntriesSnapshot(sessionId)
    let lastIndex = entries.length - 1
    while (lastIndex >= 0 && entries[lastIndex]?.kind === 'compaction') {
        lastIndex -= 1
    }
    const lastEntry = lastIndex >= 0 ? entries[lastIndex] : undefined
    if (!lastEntry || lastEntry.kind === 'assistant') {
        return
    }
    if (initialPromptFailure !== undefined) markInitialPromptFailure(entries, initialPromptFailure)
    const now = Date.now()
    const errorEntry: AssistantEntry = {
        id: initialPromptFailure === undefined ? createId() : `${createId()}${ENHANCEMENT_ERROR_SUFFIX}`,
        sessionId,
        kind: 'assistant',
        version: 1,
        createdAt: now,
        completedAt: now,
        visibility: 'internal',
        status: 'error',
        stopReason: 'error',
        errorMessage,
        content: [],
        ...(modelId ? { model: modelId } : {}),
    }
    store.appendEntry(errorEntry)
}

function buildUserEntry(
    sessionId: string,
    text: string,
    images: readonly ComposerImage[],
    reasoningEffort?: string,
    skillReferences?: { start: number; name: string }[],
    visibility?: EntryVisibility,
    metadata?: {
        turnVisibility?: EntryVisibility
        runTrigger?: UserEntry['runTrigger']
        subagentCallbackDeliveryIds?: string[]
    },
): UserEntry {
    const content: ContentBlock[] = []
    const trimmed = text.trim()
    if (trimmed) {
        content.push({ type: 'text', text: trimmed })
    }
    for (const image of images) {
        content.push({
            type: 'image',
            data: image.data,
            mimeType: image.mimeType,
        })
    }
    return {
        id: createId(),
        sessionId,
        createdAt: Date.now(),
        kind: 'user',
        ...(visibility ? { visibility } : {}),
        ...(metadata?.turnVisibility ? { turnVisibility: metadata.turnVisibility } : {}),
        ...(metadata?.runTrigger ? { runTrigger: metadata.runTrigger } : {}),
        ...(metadata?.subagentCallbackDeliveryIds && metadata.subagentCallbackDeliveryIds.length > 0
            ? { subagentCallbackDeliveryIds: metadata.subagentCallbackDeliveryIds }
            : {}),
        content,
        ...(skillReferences ? { skillReferences } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
    }
}

function entriesBeforeEdit(entries: readonly ConversationEntry[], targetIndex: number): ConversationEntry[] {
    const prior = entries.slice(0, targetIndex)
    const first = prior[0]
    if (first?.kind === 'user') {
        // A retained legacy error card must not restore first-turn intent after an edit.
        if (prior[1] && isEnhancementErrorCard(prior[1])) prior[0] = { ...first, pendingInitialPrompt: false }
        else if (first.pendingInitialPrompt) prior[0] = withoutPendingPrompt(first)
    }
    return prior
}

function replaceUserEntryText(entry: UserEntry, text: string, skillReferences?: { start: number; name: string }[]): UserEntry {
    const nextContent: UserEntry['content'] = entry.content.filter(
        (block) => block.type !== 'text',
    )
    nextContent.unshift({ type: 'text', text: text.trim() })
    return {
        ...withoutPendingPrompt(entry),
        createdAt: Date.now(),
        content: nextContent,
        skillReferences,
    }
}

function mapEventToBroadcastStatus(
    event: AgentRunEvent,
    current: AgentRunStatus,
): AgentRunStatus | null {
    switch (event.type) {
        case 'tool-approval-required':
        case 'tool-start':
        case 'tool-update':
        case 'tool-end':
            return 'tool'
        case 'assistant-update': {
            const streamType = event.streamEvent.type
            if (
                streamType === 'thinking-start' ||
                streamType === 'thinking-delta'
            ) {
                return 'thinking'
            }
            if (
                streamType === 'toolcall-start' ||
                streamType === 'toolcall-delta' ||
                streamType === 'toolcall-end'
            ) {
                return 'tool'
            }
            return 'running'
        }
        case 'retrying':
            return 'retrying'
        case 'assistant-start':
            // A retry resets the assistant placeholder before the provider replies.
            return current === 'retrying' ? current : 'running'
        case 'assistant-end':
        case 'agent-start':
        case 'compaction-start':
        case 'compaction-end':
            return 'running'
        // The finalizer announces idle only after the authoritative event has been sent.
        case 'agent-end':
            return null
        case 'error':
        case 'aborted':
            return 'idle'
        default:
            return null
    }
}

function mapRunStatus(
    event: AgentRunEvent,
    current: ComposerRunStatus,
): ComposerRunStatus {
    switch (event.type) {
        case 'agent-start':
            return current === 'compacting' ? 'compacting' : 'connecting'
        case 'assistant-start':
            return current === 'retrying' ? current : 'streaming'
        case 'assistant-update':
            return 'streaming'
        case 'tool-approval-required':
            return 'awaiting_approval'
        case 'tool-start':
        case 'tool-update':
        case 'tool-end':
            return 'running_tools'
        case 'retrying':
            return 'retrying'
        case 'compaction-start':
            return 'compacting'
        case 'compaction-end':
            return current === 'compacting' ? 'connecting' : current
        case 'agent-end':
            return 'done'
        case 'error':
            return 'error'
        case 'aborted':
            return 'aborted'
        default:
            return current
    }
}

function toastPreflight(error: unknown): void {
    const message =
        error instanceof AgentPreflightError
            ? i18n.t(error.i18nKey, { defaultValue: error.message })
            : error instanceof Error
              ? error.message
              : i18n.t('composer.sendFailed')
    useUiStore.getState().pushToast(String(message))
}

function scheduleFromUrgency(urgency: 'none' | 'debounce' | 'immediate'): void {
    if (urgency === 'none') return
    schedulePersist(urgency === 'immediate')
}

function modelSupportsImages(
    modelId: string,
    models: readonly { id: string; input?: readonly string[] }[],
): boolean {
    const model = models.find((entry) => entry.id === modelId)
    return Boolean(model?.input?.includes('image'))
}

function isAbortError(error: unknown): boolean {
    if (!error) return false
    if (error instanceof DOMException && error.name === 'AbortError') return true
    if (error instanceof Error) {
        return error.name === 'AbortError' || /abort/i.test(error.message)
    }
    return false
}

function createAbortError(): Error {
    const error = new Error('Request was aborted')
    error.name = 'AbortError'
    return error
}

/** Reject when signal aborts so never-resolving prepare cannot pin flight state. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        return Promise.reject(createAbortError())
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
            signal.removeEventListener('abort', onAbort)
            reject(createAbortError())
        }
        signal.addEventListener('abort', onAbort)
        promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort)
                resolve(value)
            },
            (error: unknown) => {
                signal.removeEventListener('abort', onAbort)
                reject(error)
            },
        )
    })
}

interface PrepareExecutionRunParams {
    service: AgentService
    sessionId: string
    session?: Session | null
    settings: ReturnType<typeof resolveSettingsForSession>
    catalog: readonly ModelCatalogEntry[]
    workLocation?: 'local' | 'worktree'
    projectPaths: readonly string[]
    branch?: string | null
    environmentId?: string | null
    scheduleId?: string | null
    workingDirectory?: string | null
    allowedToolNames?: readonly string[]
    customSystemPrompt?: string
    appendSystemPrompt?: string
    ignoreGlobalSystemFiles?: boolean
    requestApproval?: boolean
    retryDelaysMs?: readonly number[]
    retryOnAllErrors?: boolean
    claimToken?: string
    systemPromptRevision?: string
    expectedPromptRevision?: number
    preserveTitle?: boolean
    updateProjectDefaults?: boolean
    subagentExecutionMode?: 'sync' | 'async'
    ensureSubagentsEnabled?: boolean
    subagentRoles?: readonly SubagentRole[]
    signal: AbortSignal
    allowSetup?: boolean
    resumeSubAgentsOnly?: boolean
    isNewSession?: boolean
}

type PrepareExecutionRunResult =
    | { ok: true; prepared: PreparedAgentRun; worktreePolicy?: WorktreeRunPolicy }
    | { ok: false; prepared?: undefined; worktreePolicy?: undefined }

async function prepareExecutionRun(
    params: PrepareExecutionRunParams,
): Promise<PrepareExecutionRunResult> {
    const effectiveWorkLocation =
        params.workLocation ??
        params.session?.workLocation ??
        'local'
    const isWorktree = effectiveWorkLocation === 'worktree'

    if (!isWorktree) {
        const { prepared } = await prepareWithRetry(
            params.service,
            {
                baseUrl: params.settings.cliProxyApi.baseUrl,
                apiKey: params.settings.cliProxyApi.apiKey,
                modelId: params.settings.modelId,
                defaultModelId: useSettingsStore.getState().settings.modelId,
                models: params.catalog,
                reasoningLevel: params.settings.reasoningLevel,
                speed: params.settings.speed,
                requiredToolPolicy: params.settings.toolMode === 'code-only' ? params.settings.toolMode : undefined,
                compactionThresholdPercent:
                    params.settings.compactionThresholdPercent,
                fastContextCompaction:
                    params.settings.fastContextCompaction,
                projectPath: params.projectPaths[0] ?? null,
                projectPaths: params.projectPaths,
                signal: params.signal,
                language: params.settings.locale,
                personality: params.settings.personality,
                localMemoryEnabled: params.settings.localMemoryEnabled,
                scheduleId: params.scheduleId ?? null,
                sessionId: params.sessionId,
                isNewSession: params.isNewSession,
                resumeSubAgentsOnly: params.resumeSubAgentsOnly,
                subagentsSettings: params.settings.subagents,
                skillsSettings: params.settings.skills,
                gitSettings: params.settings.git,
                modelSettings: params.settings.modelSettings,
                systemPromptEnhancement: params.settings.systemPromptEnhancement,
                ...(params.workingDirectory !== undefined ? { workingDirectory: params.workingDirectory } : {}),
                ...(params.allowedToolNames !== undefined ? { allowedToolNames: params.allowedToolNames } : {}),
                ...(params.customSystemPrompt !== undefined ? { customSystemPrompt: params.customSystemPrompt } : {}),
                ...(params.appendSystemPrompt !== undefined ? { appendSystemPrompt: params.appendSystemPrompt } : {}),
                ...(params.ignoreGlobalSystemFiles ? { ignoreGlobalSystemFiles: true } : {}),
                ...(params.requestApproval !== undefined ? { requestApproval: params.requestApproval } : {}),
                ...(params.retryDelaysMs !== undefined ? { retryDelaysMs: params.retryDelaysMs } : {}),
                ...(params.retryOnAllErrors !== undefined ? { retryOnAllErrors: params.retryOnAllErrors } : {}),
                ...(params.claimToken ? { claimToken: params.claimToken } : {}),
                ...(params.systemPromptRevision ? { systemPromptRevision: params.systemPromptRevision } : {}),
                ...(typeof params.expectedPromptRevision === 'number' ? { expectedPromptRevision: params.expectedPromptRevision } : {}),
                ...(params.preserveTitle ? { preserveTitle: true } : {}),
                ...(params.subagentExecutionMode ? { subagentExecutionMode: params.subagentExecutionMode } : {}),
                ...(params.ensureSubagentsEnabled ? { ensureSubagentsEnabled: true } : {}),
                ...(params.subagentRoles !== undefined ? { subagentRoles: params.subagentRoles } : {}),
                getEntries: async (sid: string) => {
                    return ensureSessionLoadedStrict(sid)
                },
            },
            params.signal,
        )
        return { ok: true, prepared }
    }

    const liveSession =
        useSessionStore
            .getState()
            .sessions.find((s) => s.id === params.sessionId) ?? params.session
    let setupState = useWorktreeSetupStore.getState().getSetup(params.sessionId)
    let effectiveWorktreePath =
        liveSession?.worktreePath ?? setupState?.worktreePath

    if (!effectiveWorktreePath || setupState?.status !== 'ready') {
        if (params.allowSetup) {
            const sourcePath =
                setupState?.sourceTreePath ?? params.projectPaths[0]
            if (!sourcePath) {
                throw new AgentPreflightError(
                    'invalid_worktree_policy',
                    'Git worktree session is missing sourceTreePath',
                    'agent.preflight.invalid_worktree_policy',
                )
            }
            const setupResult = await abortable(
                useWorktreeSetupStore.getState().startSetup({
                    sessionId: params.sessionId,
                    sourceTreePath: sourcePath,
                    branch: params.branch,
                    environmentId: params.environmentId ?? undefined,
                    ...(params.updateProjectDefaults !== undefined ? { updateProjectDefaults: params.updateProjectDefaults } : {}),
                }),
                params.signal,
            )
            if (!setupResult.ok) {
                return { ok: false }
            }
            effectiveWorktreePath = setupResult.worktreePath
            setupState = useWorktreeSetupStore
                .getState()
                .getSetup(params.sessionId)
        } else {
            throw new AgentPreflightError(
                'invalid_worktree_policy',
                'Git worktree setup is not ready',
                'agent.preflight.invalid_worktree_policy',
            )
        }
    }

    let recovered: ReturnType<typeof recoverWorktreeRunPolicy>
    try {
        recovered = recoverWorktreeRunPolicy({
            worktreePath: effectiveWorktreePath ?? setupState?.worktreePath,
            sourceTreePath: setupState?.sourceTreePath,
            projectPaths: params.projectPaths,
        })
    } catch (error) {
        throw new AgentPreflightError(
            'invalid_worktree_policy',
            error instanceof Error ? error.message : String(error),
            'agent.preflight.invalid_worktree_policy',
        )
    }

    if (recovered.sourceTreePathRecovered) {
        const shouldUpdateProject = params.updateProjectDefaults !== false
        useWorktreeSetupStore.getState().setSetupState(
            params.sessionId,
            { sourceTreePath: recovered.policy.sourceTreePath },
            { updateProject: shouldUpdateProject },
        )
        if (liveSession && !liveSession.worktreeSetup?.sourceTreePath) {
            useSessionStore.getState().setSessionWorktreeSetup?.(
                params.sessionId,
                {
                    ...(setupState ?? {
                        sessionId: params.sessionId,
                        status: 'ready',
                        stepWorkspace: 'done',
                        stepCheckout: 'done',
                        stepEnvironment: 'done',
                        worktreePath: recovered.policy.worktreePath,
                        logs: '',
                        expandedDetails: false,
                    }),
                    sourceTreePath: recovered.policy.sourceTreePath,
                },
                { updateProject: shouldUpdateProject },
            )
        }
    }

    try {
        await abortable(flushPendingPersistence(), params.signal)
    } catch (error) {
        if (isAbortError(error)) {
            throw error
        }
        throw new AgentPreflightError(
            'worktree_persistence_failed',
            error instanceof Error ? error.message : String(error),
            'agent.preflight.worktree_persistence_failed',
        )
    }

    const { prepared } = await prepareWithRetry(
        params.service,
        {
            baseUrl: params.settings.cliProxyApi.baseUrl,
            apiKey: params.settings.cliProxyApi.apiKey,
            modelId: params.settings.modelId,
            defaultModelId: useSettingsStore.getState().settings.modelId,
            models: params.catalog,
            reasoningLevel: params.settings.reasoningLevel,
            speed: params.settings.speed,
            requiredToolPolicy: params.settings.toolMode === 'code-only' ? params.settings.toolMode : undefined,
            compactionThresholdPercent:
                params.settings.compactionThresholdPercent,
            fastContextCompaction:
                params.settings.fastContextCompaction,
            projectPath: recovered.policy.worktreePath,
            projectPaths: [recovered.policy.worktreePath],
            worktreePolicy: recovered.policy,
            signal: params.signal,
            language: params.settings.locale,
            personality: params.settings.personality,
            localMemoryEnabled: params.settings.localMemoryEnabled,
            scheduleId: params.scheduleId ?? null,
            sessionId: params.sessionId,
            isNewSession: params.isNewSession,
            resumeSubAgentsOnly: params.resumeSubAgentsOnly,
            subagentsSettings: params.settings.subagents,
            skillsSettings: params.settings.skills,
            gitSettings: params.settings.git,
            modelSettings: params.settings.modelSettings,
            systemPromptEnhancement: params.settings.systemPromptEnhancement,
            ...(params.workingDirectory !== undefined ? { workingDirectory: params.workingDirectory } : {}),
            ...(params.allowedToolNames !== undefined ? { allowedToolNames: params.allowedToolNames } : {}),
            ...(params.customSystemPrompt !== undefined ? { customSystemPrompt: params.customSystemPrompt } : {}),
            ...(params.appendSystemPrompt !== undefined ? { appendSystemPrompt: params.appendSystemPrompt } : {}),
            ...(params.ignoreGlobalSystemFiles ? { ignoreGlobalSystemFiles: true } : {}),
            ...(params.requestApproval !== undefined ? { requestApproval: params.requestApproval } : {}),
            ...(params.retryDelaysMs !== undefined ? { retryDelaysMs: params.retryDelaysMs } : {}),
            ...(params.retryOnAllErrors !== undefined ? { retryOnAllErrors: params.retryOnAllErrors } : {}),
            ...(params.claimToken ? { claimToken: params.claimToken } : {}),
            ...(params.systemPromptRevision ? { systemPromptRevision: params.systemPromptRevision } : {}),
            ...(typeof params.expectedPromptRevision === 'number' ? { expectedPromptRevision: params.expectedPromptRevision } : {}),
            ...(params.preserveTitle ? { preserveTitle: true } : {}),
            ...(params.subagentExecutionMode ? { subagentExecutionMode: params.subagentExecutionMode } : {}),
            ...(params.ensureSubagentsEnabled ? { ensureSubagentsEnabled: true } : {}),
            ...(params.subagentRoles !== undefined ? { subagentRoles: params.subagentRoles } : {}),
            getEntries: async (sid: string) => {
                return ensureSessionLoadedStrict(sid)
            },
        },
        params.signal,
    )

    return {
        ok: true,
        prepared,
        worktreePolicy: recovered.policy,
    }
}

export interface UseAgentStreamResult {
    send: (
        input: string | AgentSendPayload,
        opts?: AgentSendOptions,
    ) => Promise<string | null>
    stop: (sessionId?: string) => void
    isStreaming: boolean
    runStatus: ComposerRunStatus
    sessionId: string | null
    runId: string | null
    supportsImages: boolean
    skills: readonly Skill[]
    prompts: readonly PromptTemplate[]
    lastDiagnostics: readonly string[]
    approveTool: (toolId: string, sessionId?: string) => void
    rejectTool: (toolId: string, sessionId?: string) => void
    compact: (focus: string, sessionId?: string) => Promise<void>
    resumeSession: (
        sessionId?: string,
        onRunFinishOrOptions?:
            | ((succeeded: boolean) => void)
            | {
                  onRunFinish?: (succeeded: boolean) => void
                  allowedSubAgentIds?: readonly string[]
              },
    ) => Promise<string | null>
    retrySession: (sessionId?: string, messageId?: string) => Promise<string | null>
    isReady?: boolean
}

/**
 * Shared agent stream hook. Reserve single-flight before async preflight so
 * double-send cannot race two prepares. Config failure leaves no session/user
 * side effects. Events always apply to the original session/run of the send.
 */
export function useAgentStream(
    scopedSessionId?: string | null,
): UseAgentStreamResult {
    const service = useAgentService()

    const subscribe = useCallback(
        (listener: () => void) => {
            if (!service) return () => {}
            const rt = getRuntime(service)
            rt.listeners.add(listener)
            return () => {
                rt.listeners.delete(listener)
            }
        },
        [service],
    )

    const getSnap = useCallback((): StreamSnapshot => {
        if (!service) return IDLE_SNAPSHOT
        return getSnapshotForSession(getRuntime(service), scopedSessionId)
    }, [service, scopedSessionId])

    const snap = useSyncExternalStore(subscribe, getSnap, getSnap)

    // Derive vision support from live catalog + settings — never last prepare.
    const sessionModelId = useSessionStore((s) =>
        scopedSessionId
            ? s.sessions.find((session) => session.id === scopedSessionId)?.modelId
            : undefined,
    )
    const settingsModelId = useSettingsStore((s) => s.settings.modelId)
    const activeModelId = sessionModelId ?? settingsModelId
    const models = useModelCatalogStore((s) => s.models)
    const supportsImages = useMemo(
        () => modelSupportsImages(activeModelId, models),
        [activeModelId, models],
    )

    const stop = useCallback(
        (sessionIdToStop?: string) => {
            const target =
                sessionIdToStop ??
                (scopedSessionId !== undefined
                    ? scopedSessionId
                    : useSessionStore.getState().currentSessionId)

            if (service) {
                const rt = getRuntime(service)
                if (target) {
                    const hadLocalFlight = rt.runs.has(target)
                    const hadLocalResume = rt.inFlightResumes.has(target)
                    const hadLocalPreflight = Array.from(rt.pendingPreflights.values()).some(
                        (p) => p.targetSessionId === target,
                    )
                    const hadLocalSteer = (rt.pendingSteers.get(target)?.length ?? 0) > 0
                    const hadLocalQueue = (rt.sessionQueues.get(target)?.length ?? 0) > 0
                    const hadSessionActionQueue = sessionActionQueues.has(target)
                    const hadLiveSubAgents = Boolean(service.subAgents?.hasLiveForParent?.(target))

                    handleSessionAbort(rt, service, target)

                    if (
                        hadLocalFlight ||
                        hadLocalResume ||
                        hadLocalPreflight ||
                        hadLocalSteer ||
                        hadLocalQueue ||
                        hadSessionActionQueue ||
                        hadLiveSubAgents
                    ) {
                        return
                    }
                } else {
                    bumpSessionActionEpoch()
                    let handledLocally = false
                    if (rt.runs.size > 0) {
                        for (const [sId, flight] of [...rt.runs.entries()]) {
                            abortFlightAndCleanup(rt, service, sId, flight)
                            handledLocally = true
                        }
                    }
                    if (rt.inFlightResumes.size > 0) {
                        rt.inFlightResumes.clear()
                        handledLocally = true
                    }
                    if (rt.pendingPreflights.size > 0) {
                        for (const p of rt.pendingPreflights.values()) {
                            p.abortController.abort()
                        }
                        rt.pendingPreflights.clear()
                        handledLocally = true
                    }
                    for (const [sessionId, steers] of rt.pendingSteers) {
                        handledLocally = true
                        for (const steer of steers) {
                            removeStoppedFollowUp(sessionId, steer.id)
                            const cbs = rt.pendingSteerCallbacks.get(steer.id)
                            rt.pendingSteerCallbacks.delete(steer.id)
                            rt.pendingSteerItems.delete(steer.id)
                            if (cbs) {
                                for (const cb of cbs) {
                                    try {
                                        cb(false)
                                    } catch {
                                        // ignore
                                    }
                                }
                            }
                        }
                    }
                    rt.pendingSteers.clear()
                    for (const [sessionId, queue] of rt.sessionQueues) {
                        handledLocally = true
                        for (const item of queue) {
                            removeStoppedFollowUp(sessionId, item.entry.id)
                            try {
                                item.payload.onRunFinish?.(false)
                            } catch {
                                // ignore
                            }
                        }
                    }
                    rt.sessionQueues.clear()
                    if (handledLocally) {
                        emit(rt)
                        return
                    }
                }
            }
            if (target) {
                void getHostBridge()?.SessionAbortRun(target)
            }
        },
        [service, scopedSessionId],
    )

    const approveTool = useCallback(
        (toolId: string, targetSessionId?: string) => {
            if (!service) return
            const target =
                targetSessionId ??
                (scopedSessionId !== undefined
                    ? scopedSessionId
                    : useSessionStore.getState().currentSessionId)
            const rt = getRuntime(service)
            const flight = target ? rt.runs.get(target) : undefined
            const runId =
                flight?.runId ??
                (rt.runs.size === 1
                    ? rt.runs.values().next().value?.runId
                    : undefined)
            if (!runId || !toolId) return
            service.approve(runId, toolId)
        },
        [service, scopedSessionId],
    )

    const rejectTool = useCallback(
        (toolId: string, targetSessionId?: string) => {
            if (!service) return
            const target =
                targetSessionId ??
                (scopedSessionId !== undefined
                    ? scopedSessionId
                    : useSessionStore.getState().currentSessionId)
            const rt = getRuntime(service)
            const flight = target ? rt.runs.get(target) : undefined
            const runId =
                flight?.runId ??
                (rt.runs.size === 1
                    ? rt.runs.values().next().value?.runId
                    : undefined)
            if (!runId || !toolId) return
            service.reject(runId, toolId)
        },
        [service, scopedSessionId],
    )

    const compact = useCallback(
        async (focus: string, targetSessionId?: string): Promise<void> => {
            if (!service) {
                throw new Error('Agent service is not ready')
            }
            const rt = getRuntime(service)
            if (rt.disposed) {
                throw new AgentPreflightError(
                    'disposed',
                    'Agent runtime has been disposed',
                    'agent.preflight.disposed',
                )
            }

            const sessionId =
                targetSessionId ??
                (scopedSessionId !== undefined
                    ? scopedSessionId
                    : useSessionStore.getState().currentSessionId)
            if (!sessionId) {
                throw new Error('No active session')
            }
            const existingFlight = rt.runs.get(sessionId)
            if (
                existingFlight &&
                (existingFlight.runStatus === 'compacting' ||
                    existingFlight.runStatus !== 'idle')
            ) {
                throw new Error('A run is already active')
            }

            await ensureSessionSnapshot(sessionId)
            const entries = useMessageStore.getState().getEntriesSnapshot(sessionId)
            if (entries.length === 0) {
                throw new Error('No conversation entries to compact')
            }

            if (isBrowserEnvironment()) {
                const bridge = getHostBridge()
                if (bridge?.SessionDelegateRun) {
                    const remoteRun = useSessionRunStore.getState().activeRuns[sessionId]
                    if (remoteRun && remoteRun.status !== 'idle') {
                        throw new Error('A run is already active')
                    }
                    const optimisticRunId = `delegated-${Date.now()}`
                    useSessionRunStore.getState().setRun(sessionId, {
                        sessionId,
                        status: 'running',
                        runId: optimisticRunId,
                        clientId: 'browser-local',
                        updatedAt: Date.now(),
                    })
                    try {
                        await flushPendingSettingsSaves()
                        await bridge.SessionDelegateRun({
                            requestId: `compact-${createId()}`,
                            sessionId,
                            text: focus ?? '',
                            action: 'compact',
                        })
                    } catch (error) {
                        const current = useSessionRunStore.getState().activeRuns[sessionId]
                        if (current?.runId === optimisticRunId) {
                            useSessionRunStore.getState().clearRun(sessionId)
                        }
                        throw error
                    }
                    return
                }
            }

            // Capture immutable settings for this compact call.
            const session = useSessionStore
                .getState()
                .sessions.find((item) => item.id === sessionId)
            const settings = session
                ? resolveSettingsForSession(session)
                : { ...useSettingsStore.getState().settings }
            const catalog = useModelCatalogStore.getState().models.slice()
            const projectId = resolveProjectIdForSession(sessionId)
            const projectPaths = resolveProjectPathsById(projectId)

            const token = ++rt.flightToken
            const runId = createId()
            rememberHostedRunId(rt, runId)
            const ac = new AbortController()

            const flight: SessionRunFlight = {
                sessionId,
                runId,
                runStatus: 'compacting',
                abortController: ac,
                flightToken: token,
            }
            rt.runs.set(sessionId, flight)
            emit(rt)

            // Activate adapter before compact so agent-start is received.
            const adapter = createAgentEventAdapter(useMessageStore)
            let terminalEventBroadcasted = false
            let compactPolicy: SessionRunPolicy | undefined
            let compactPolicySettled = false
            const settleCompactPolicy = (
                succeeded: boolean,
                errorMessage?: string,
                meta?: SessionRunFinishMeta,
            ) => {
                if (compactPolicySettled) return
                compactPolicySettled = true
                void Promise.resolve(
                    compactPolicy?.onRunFinish?.(succeeded, errorMessage, meta),
                ).catch(() => {})
            }

            try {
                if (HookProvider.hasBeforeSessionRunHooks()) {
                    const policyOutcome = await HookProvider.executeBeforeSessionRun({
                        sessionId,
                        payload: {
                            session: session
                                ? {
                                      id: session.id,
                                      botId: session.botId ?? null,
                                      scheduleId: session.scheduleId ?? null,
                                      title: session.title,
                                      modelId: session.modelId,
                                      reasoningEffort: session.reasoningEffort,
                                  }
                                : { id: sessionId },
                            trigger: 'compact',
                            readOnlyPolicy: true,
                            botId: session?.botId ?? null,
                        },
                        signal: ac.signal,
                    })
                    compactPolicy = policyOutcome.sessionRunPolicy
                    if (!policyOutcome.continue) {
                        const blockedMsg = policyOutcome.message || 'Session compaction was blocked by policy'
                        settleCompactPolicy(false, blockedMsg, { aborted: true })
                        throw new Error(blockedMsg)
                    }
                }

                const isolateCompactProjectContext =
                    compactPolicy?.clearProjectContext === true ||
                    Boolean(compactPolicy?.botId) ||
                    Boolean(session?.botId)
                const effectiveSessionForCompact =
                    session && (compactPolicy?.modelId || compactPolicy?.reasoningEffort !== undefined)
                        ? {
                              ...session,
                              ...(compactPolicy.modelId ? { modelId: compactPolicy.modelId } : {}),
                              ...(compactPolicy.reasoningEffort !== undefined
                                  ? { reasoningEffort: compactPolicy.reasoningEffort }
                                  : {}),
                          }
                        : session
                const effectiveCompactSettings = effectiveSessionForCompact
                    ? resolveSettingsForSession(effectiveSessionForCompact)
                    : {
                          ...settings,
                          ...(compactPolicy?.modelId ? { modelId: compactPolicy.modelId } : {}),
                          ...(compactPolicy?.reasoningEffort !== undefined
                              ? { reasoningLevel: compactPolicy.reasoningEffort }
                              : {}),
                      }
                const effectiveCompactProjectPaths = isolateCompactProjectContext ? [] : projectPaths

                const prepResult = await prepareExecutionRun({
                    service,
                    sessionId,
                    session: effectiveSessionForCompact,
                    settings: effectiveCompactSettings,
                    catalog,
                    workLocation: isolateCompactProjectContext ? 'local' : session?.workLocation,
                    projectPaths: effectiveCompactProjectPaths,
                    branch: isolateCompactProjectContext ? null : session?.branch,
                    isNewSession: false,
                    environmentId: isolateCompactProjectContext ? null : session?.environmentId,
                    scheduleId: session?.scheduleId ?? null,
                    ...(compactPolicy?.workingDirectory !== undefined
                        ? { workingDirectory: compactPolicy.workingDirectory }
                        : {}),
                    ...(compactPolicy?.allowedToolNames !== undefined
                        ? { allowedToolNames: compactPolicy.allowedToolNames }
                        : {}),
                    ...(compactPolicy?.customSystemPrompt !== undefined
                        ? { customSystemPrompt: compactPolicy.customSystemPrompt }
                        : {}),
                    ...(compactPolicy?.appendSystemPrompt !== undefined
                        ? { appendSystemPrompt: compactPolicy.appendSystemPrompt }
                        : {}),
                    ...(compactPolicy?.systemPromptRevision !== undefined
                        ? { systemPromptRevision: compactPolicy.systemPromptRevision }
                        : {}),
                    ...(compactPolicy?.expectedPromptRevision !== undefined
                        ? { expectedPromptRevision: compactPolicy.expectedPromptRevision }
                        : {}),
                    ...(compactPolicy?.ignoreGlobalSystemFiles
                        ? { ignoreGlobalSystemFiles: true }
                        : {}),
                    ...(compactPolicy?.requestApproval !== undefined
                        ? { requestApproval: compactPolicy.requestApproval }
                        : {}),
                    ...(compactPolicy?.subagentExecutionMode
                        ? { subagentExecutionMode: compactPolicy.subagentExecutionMode }
                        : {}),
                    ...(compactPolicy?.ensureSubagentsEnabled
                        ? { ensureSubagentsEnabled: true }
                        : {}),
                    ...(compactPolicy?.subagentRoles !== undefined
                        ? { subagentRoles: compactPolicy.subagentRoles }
                        : {}),
                    signal: ac.signal,
                    allowSetup: false,
                })
                if (!prepResult.ok || !prepResult.prepared) {
                    throw new AgentPreflightError(
                        'invalid_worktree_policy',
                        'Git worktree setup is not ready',
                        'agent.preflight.invalid_worktree_policy',
                    )
                }
                const prepared = prepResult.prepared

                if (
                    token !== rt.runs.get(sessionId)?.flightToken ||
                    ac.signal.aborted ||
                    rt.disposed
                ) {
                    throw createAbortError()
                }

                // Session must still exist after prepare.
                const still = useSessionStore
                    .getState()
                    .sessions.find((item) => item.id === sessionId)
                if (!still) {
                    throw new AgentPreflightError(
                        'session_gone',
                        'Session was removed during preflight',
                        'agent.preflight.session_gone',
                    )
                }

                rt.skills = prepared.skills
                rt.prompts = prepared.prompts
                rt.lastDiagnostics = prepared.diagnostics.map((d) => d.message)
                emit(rt)

                // Show the in-progress divider before the compact request starts.
                adapter.apply({
                    type: 'agent-start',
                    runId,
                    sessionId,
                })
                adapter.apply({
                    type: 'compaction-start',
                    runId,
                    sessionId,
                })

                void getHostBridge()?.SessionBroadcastRunStatus(
                    sessionId,
                    'running',
                    runId,
                    '',
                )

                const isBotCompactSession = Boolean(
                    session?.botId || compactPolicy?.botId,
                )
                const result = await service.compact({
                    prepared,
                    sessionId,
                    runId,
                    entries,
                    customInstructions: focus?.trim() || undefined,
                    ...(isBotCompactSession
                        ? { compactionVisibility: 'internal' as const }
                        : {}),
                    signal: ac.signal,
                    onSystemPromptBuildChange: reportSystemPromptBuild(rt, sessionId, runId, token),
                })

                for (const event of result.events ?? []) {
                    if (rt.deletedSessionIds.has(sessionId)) break
                    if (event.type === 'error' || event.type === 'aborted') {
                        terminalEventBroadcasted = true
                    }
                    const normalizedEvent =
                        isBotCompactSession &&
                        event.type === 'compaction-end' &&
                        event.entry &&
                        event.entry.visibility !== 'internal'
                            ? {
                                  ...event,
                                  entry: {
                                      ...event.entry,
                                      visibility: 'internal' as const,
                                  },
                              }
                            : event
                    const outgoingEvent =
                        normalizedEvent.type === 'error' &&
                        isEnhancementFailure(normalizedEvent.preflightCode)
                            ? {
                                  ...normalizedEvent,
                                  message: String(
                                      i18n.t(`agent.preflight.${normalizedEvent.preflightCode}`, {
                                          defaultValue: normalizedEvent.message,
                                      }),
                                  ),
                              }
                            : normalizedEvent
                    void getHostBridge()?.SessionBroadcastStreamEvent(
                        sessionId,
                        runId,
                        prepareStreamEventForBroadcast(outgoingEvent),
                    )
                    const applyResult = adapter.apply(outgoingEvent)
                    if (
                        outgoingEvent.type === 'error' &&
                        isEnhancementFailure(outgoingEvent.preflightCode)
                    ) {
                        recordEnhancementFailure(outgoingEvent)
                        schedulePersist(true)
                    } else {
                        scheduleFromUrgency(applyResult.urgency)
                    }
                    const currentFlight = rt.runs.get(sessionId)
                    if (currentFlight && currentFlight.flightToken === token) {
                        currentFlight.runStatus = mapRunStatus(
                            outgoingEvent,
                            currentFlight.runStatus,
                        )
                        emit(rt)
                    }
                }

                if (!result.ok) {
                    if (result.code === 'aborted') {
                        throw createAbortError()
                    }
                    if (isEnhancementFailure(result.code)) {
                        const code =
                            result.code === 'system_prompt_enhancement_no_model'
                                ? 'system_prompt_enhancement_no_model'
                                : 'system_prompt_enhancement_failed'
                        throw new AgentPreflightError(
                            code,
                            String(
                                i18n.t(`agent.preflight.${code}`, {
                                    defaultValue: result.message,
                                }),
                            ),
                            `agent.preflight.${code}`,
                        )
                    }
                    if (result.code === 'compact_failed') {
                        throw new AgentPreflightError(
                            'compact_failed',
                            String(
                                i18n.t('agent.preflight.compact_failed', {
                                    defaultValue: result.message,
                                }),
                            ),
                            'agent.preflight.compact_failed',
                        )
                    }
                    throw new Error(result.message)
                }
                settleCompactPolicy(true)
            } catch (error) {
                flushFlightFinishCallbacks(rt, token, false)
                const isDeleted = rt.deletedSessionIds.has(sessionId)
                const aborted =
                    ac.signal.aborted ||
                    isAbortError(error) ||
                    (error instanceof AgentPreflightError && error.code === 'aborted')
                settleCompactPolicy(
                    false,
                    error instanceof Error ? error.message : String(error ?? 'Compact failed'),
                    { aborted },
                )
                if (!isDeleted && !aborted) {
                    if (!terminalEventBroadcasted) {
                        const preflightCode =
                            error instanceof AgentPreflightError ? error.code : undefined
                        const message =
                            error instanceof AgentPreflightError
                                ? String(i18n.t(error.i18nKey, { defaultValue: error.message }))
                                : error instanceof Error
                                  ? error.message
                                  : String(error ?? 'Compact failed')
                        const failure: Extract<AgentRunEvent, { type: 'error' }> = {
                            type: 'error',
                            sessionId,
                            runId,
                            message,
                            ...(preflightCode ? { preflightCode } : {}),
                        }
                        adapter.apply(failure)
                        if (isEnhancementFailure(preflightCode)) {
                            recordEnhancementFailure(failure)
                        }
                        void getHostBridge()?.SessionBroadcastStreamEvent(
                            sessionId,
                            runId,
                            failure,
                        )
                        const endEvent: AgentRunEvent = {
                            type: 'agent-end',
                            sessionId,
                            runId,
                        }
                        adapter.apply(endEvent)
                        void getHostBridge()?.SessionBroadcastStreamEvent(
                            sessionId,
                            runId,
                            endEvent,
                        )
                        schedulePersist(true)
                    }
                    toastPreflight(error)
                }
                throw error
            } finally {
                void getHostBridge()?.SessionBroadcastRunStatus(
                    sessionId,
                    'idle',
                    runId,
                    '',
                )
                releaseFlight(rt, sessionId, token)
                flushFlightFinishCallbacks(rt, token, true)
            }
        },
        [service, scopedSessionId],
    )

    const sendInternal = useCallback(
        async (
            payload: AgentSendPayload,
            opts?: AgentSendOptions,
        ): Promise<string | null> => {
            const trimmed = payload.text.trim()
            const images = payload.images ? payload.images.slice() : []

            if (!service) {
                const err = new AgentPreflightError(
                    'disposed',
                    'Agent service is not ready',
                    'agent.preflight.service_unavailable',
                )
                toastPreflight(err)
                throw err
            }

            const rt = getRuntime(service)
            if (rt.disposed) {
                const err = new AgentPreflightError(
                    'disposed',
                    'Agent runtime has been disposed',
                    'agent.preflight.disposed',
                )
                toastPreflight(err)
                throw err
            }

            const sessionState = useSessionStore.getState()
            const targetSessionId =
                payload.sessionId !== undefined
                    ? (payload.sessionId || null)
                    : (scopedSessionId !== undefined
                        ? (scopedSessionId || null)
                        : (sessionState.currentSessionId || null))

            const capturedSessionId = targetSessionId
            const targetSession = capturedSessionId
                ? sessionState.sessions.find((s) => s.id === capturedSessionId)
                : undefined
            const pendingSessionContext = useUiStore.getState().pendingSessionContext
            const settings = {
                ...resolveSettingsForPayload(targetSession, payload),
                ...(!capturedSessionId && payload.speed === undefined && pendingSessionContext.speed
                    ? { speed: pendingSessionContext.speed }
                    : {}),
            }

            if (payload.editMessageId && targetSessionId) {
                const oldSteers = rt.pendingSteers.get(targetSessionId)
                if (oldSteers && oldSteers.length > 0) {
                    rt.pendingSteers.delete(targetSessionId)
                    for (const steer of oldSteers) {
                        const cbs = rt.pendingSteerCallbacks.get(steer.id)
                        rt.pendingSteerCallbacks.delete(steer.id)
                        rt.pendingSteerItems.delete(steer.id)
                        if (cbs) {
                            for (const cb of cbs) {
                                try {
                                    cb(false)
                                } catch {
                                    // best-effort
                                }
                            }
                        }
                    }
                }
            }

            const isBotSession = Boolean(payload.botId) || Boolean(targetSession?.botId)
            if (targetSessionId && rt.runs.has(targetSessionId) && !payload.editMessageId && !payload.isQueuedExecution) {
                const activeFlight = rt.runs.get(targetSessionId)!
                const isCompacting = activeFlight.runStatus === 'compacting'
                const effectiveFollowUpMode: 'steer' | 'queue' =
                    isCompacting || isBotSession
                        ? 'queue' // Compaction and Bot sessions always queue follow-up messages
                        : (payload.followUpMode ??
                            (settings.editor?.followUpMode === 'queue' ? 'queue' : 'steer'))

                const trimmed = payload.text.trim()
                const images = payload.images ? payload.images.slice() : []
                const effectiveEffort = payload.reasoningEffort ?? targetSession?.reasoningEffort ?? settings.reasoningLevel
                if (payload.reasoningEffort !== undefined && payload.reasoningEffort !== targetSession?.reasoningEffort) {
                    useSessionStore.getState().setSessionRuntimeSettings(targetSessionId, {
                        reasoningEffort: payload.reasoningEffort,
                    })
                }

                const store = useMessageStore.getState()
                const existingEntry = payload.userEntryId
                    ? store.getEntriesSnapshot(targetSessionId).find((e): e is UserEntry => e.id === payload.userEntryId && e.kind === 'user')
                    : undefined
                const pendingEntry: UserEntry = existingEntry ? {
                    ...existingEntry,
                    pendingStatus: effectiveFollowUpMode,
                    ...(payload.reasoningEffort !== undefined ? { reasoningEffort: effectiveEffort } : {}),
                } : {
                    ...buildUserEntry(targetSessionId, trimmed, images, effectiveEffort, payload.skillReferences, payload.userEntryVisibility ?? payload.turnVisibility, { turnVisibility: payload.turnVisibility, runTrigger: payload.trigger, subagentCallbackDeliveryIds: payload.subagentCallbackDeliveryIds }),
                    ...(payload.userEntryId ? { id: payload.userEntryId } : {}),
                    pendingStatus: effectiveFollowUpMode,
                }
                if (existingEntry) {
                    store.replaceEntry(pendingEntry)
                } else {
                    store.appendEntry(pendingEntry)
                }

                if (effectiveFollowUpMode === 'steer') {
                    let steerList = rt.pendingSteers.get(targetSessionId)
                    if (!steerList) {
                        steerList = []
                        rt.pendingSteers.set(targetSessionId, steerList)
                    }
                    const steerIndex = steerList.findIndex((entry) => entry.id === pendingEntry.id)
                    if (steerIndex === -1) {
                        steerList.push(pendingEntry)
                    } else {
                        steerList[steerIndex] = pendingEntry
                    }
                    if (payload.onRunFinish) {
                        let cbs = rt.pendingSteerCallbacks.get(pendingEntry.id)
                        if (!cbs) {
                            cbs = []
                            rt.pendingSteerCallbacks.set(pendingEntry.id, cbs)
                        }
                        cbs.push(payload.onRunFinish)
                    }
                    rt.pendingSteerItems.set(pendingEntry.id, {
                        entry: pendingEntry,
                        payload: {
                            ...payload,
                            sessionId: targetSessionId,
                        },
                        options: opts,
                    })
                } else {
                    let queue = rt.sessionQueues.get(targetSessionId)
                    if (!queue) {
                        queue = []
                        rt.sessionQueues.set(targetSessionId, queue)
                    }
                    queue.push({
                        entry: pendingEntry,
                        payload: {
                            ...payload,
                            sessionId: targetSessionId,
                            userEntryId: pendingEntry.id,
                            userEntryCreatedAt: pendingEntry.createdAt,
                            onRunFinish: payload.onRunFinish,
                        },
                        options: opts,
                    })
                }
                schedulePersist(true)
                broadcastFollowUpPending(pendingEntry, activeFlight.runId)
                const onAccepted = payload.onSessionAccepted ?? opts?.onSessionAccepted
                onAccepted?.(targetSessionId)
                emit(rt)
                return targetSessionId
            } else if (targetSessionId && rt.runs.has(targetSessionId)) {
                if (payload.isQueuedExecution) {
                    // A queued execution must NEVER interrupt an active flight!
                    // Re-queue it into sessionQueues
                    let queue = rt.sessionQueues.get(targetSessionId)
                    if (!queue) {
                        queue = []
                        rt.sessionQueues.set(targetSessionId, queue)
                    }
                    queue.push({
                        entry: buildUserEntry(targetSessionId, payload.text, payload.images ?? [], undefined, payload.skillReferences, payload.userEntryVisibility ?? payload.turnVisibility, { turnVisibility: payload.turnVisibility, runTrigger: payload.trigger, subagentCallbackDeliveryIds: payload.subagentCallbackDeliveryIds }),
                        payload,
                        options: opts,
                    })
                    return targetSessionId
                }
                if (isBotSession) {
                    // Running background Bot turns must not be aborted from dialog actions.
                    return null
                }
                // Local flight interrupt for this specific session
                const existing = rt.runs.get(targetSessionId)!
                abortFlightAndCleanup(rt, service, targetSessionId, existing)
            }
            const token = ++rt.flightToken
            const ac = new AbortController()
            for (const [t, p] of rt.pendingPreflights) {
                if (
                    p.targetSessionId === capturedSessionId ||
                    (capturedSessionId === null && p.targetSessionId === null) ||
                    (!capturedSessionId && !p.targetSessionId)
                ) {
                    p.abortController.abort()
                    rt.pendingPreflights.delete(t)
                }
            }
            rt.pendingPreflights.set(token, {
                token,
                abortController: ac,
                targetSessionId: capturedSessionId,
            })
            emit(rt)

            if (HookProvider.hasBeforeSessionRunHooks()) {
                let policyOutcome: Awaited<ReturnType<typeof HookProvider.executeBeforeSessionRun>>
                try {
                    policyOutcome = await HookProvider.executeBeforeSessionRun({
                        sessionId: capturedSessionId ?? '',
                        payload: {
                            session: targetSession
                                ? {
                                      id: targetSession.id,
                                      botId: targetSession.botId ?? null,
                                      scheduleId: targetSession.scheduleId ?? null,
                                      title: targetSession.title,
                                      modelId: targetSession.modelId,
                                      reasoningEffort: targetSession.reasoningEffort,
                                  }
                                : null,
                            trigger: (() => {
                                const raw: string = String(
                                    payload.trigger ??
                                        (payload.botId && payload.claimToken ? 'bot' : 'user'),
                                )
                                // Only allow execution triggers on chat send; read-only triggers
                                // ('compact', 'resume-subagents') are strictly host-controlled.
                                return raw === 'user' ||
                                    raw === 'bot' ||
                                    raw === 'timer' ||
                                    raw === 'subagent-callback' ||
                                    raw === 'resume'
                                    ? raw
                                    : 'user'
                            })(),
                            readOnlyPolicy: false,
                            botId: payload.botId ?? targetSession?.botId ?? null,
                            claimToken: payload.claimToken,
                            ...(payload.turnVisibility !== undefined
                                ? { turnVisibility: payload.turnVisibility }
                                : {}),
                        },
                        signal: ac.signal,
                    })
                } catch (policyError) {
                    rt.pendingPreflights.delete(token)
                    emit(rt)
                    const msg =
                        policyError instanceof Error
                            ? policyError.message
                            : String(policyError ?? 'BeforeSessionRun hook failed')
                    payload.onRunFinish?.(false, msg, { aborted: ac.signal.aborted })
                    throw policyError
                }
                if (!policyOutcome.continue || ac.signal.aborted || !rt.pendingPreflights.has(token) || rt.disposed) {
                    const wasPendingRemoved = !rt.pendingPreflights.has(token)
                    rt.pendingPreflights.delete(token)
                    emit(rt)
                    const aborted = ac.signal.aborted || wasPendingRemoved || rt.disposed
                    const blockedMsg = policyOutcome.message ?? (aborted ? 'Aborted before session run' : 'Session run blocked by policy')
                    if (policyOutcome.continue) {
                        // Hook returned an acquired lease right as abort/dispose arrived during resumption; release it immediately.
                        try {
                            policyOutcome.sessionRunPolicy?.onRunFinish?.(false, blockedMsg, { aborted: true })
                        } catch {
                            // Isolate plugin rollback failure so outer completion callback still receives abort status
                        }
                    }
                    if (!aborted && payload.turnVisibility !== 'internal') {
                        useUiStore.getState().pushToast(blockedMsg)
                    }
                    // If a queued execution was blocked before starting (e.g. retryable busy-bot denial),
                    // remove its unexecuted pending user entries so retry does not accumulate duplicate entries.
                    if (payload.isQueuedExecution && capturedSessionId) {
                        const blockedIds =
                            payload.queuedUserEntryIds && payload.queuedUserEntryIds.length > 0
                                ? payload.queuedUserEntryIds
                                : payload.userEntryId
                                  ? [payload.userEntryId]
                                  : []
                        const currentEntries = useMessageStore.getState().getEntriesSnapshot(capturedSessionId)
                        for (const blockedId of blockedIds) {
                            const entry = currentEntries.find(
                                (e) => e.id === blockedId && e.kind === 'user' && e.pendingStatus === 'queue',
                            )
                            if (entry) {
                                removeStoppedFollowUp(capturedSessionId, blockedId)
                            }
                        }
                    }
                    payload.onRunFinish?.(false, blockedMsg, {
                        aborted,
                        ...(!aborted && policyOutcome.retryable ? { retryable: true } : {}),
                    })
                    return null
                }
                payload = applySessionRunPolicy(payload, policyOutcome.sessionRunPolicy)
                if (policyOutcome.sessionRunPolicy?.botId && capturedSessionId) {
                    const existingLocal = useSessionStore
                        .getState()
                        .sessions.find((s) => s.id === capturedSessionId)
                    if (existingLocal && existingLocal.botId !== policyOutcome.sessionRunPolicy.botId) {
                        useSessionStore.getState().upsertRemoteSession({
                            ...existingLocal,
                            botId: policyOutcome.sessionRunPolicy.botId,
                            projectId: undefined,
                            branch: undefined,
                            workLocation: 'local',
                            worktreePath: undefined,
                            environmentId: null,
                        })
                    }
                }
                const effectiveSettings = {
                    ...resolveSettingsForPayload(targetSession, payload),
                    ...(!capturedSessionId && payload.speed === undefined && pendingSessionContext.speed
                        ? { speed: pendingSessionContext.speed }
                        : {}),
                }
                Object.assign(settings, effectiveSettings)
            }

            if (payload.onRunFinish) {
                registerFlightFinishCallback(rt, token, payload.onRunFinish)
            }

            const isolateProjectContext =
                payload.clearProjectContext === true ||
                Boolean(payload.botId) ||
                Boolean(targetSession?.botId)
            const catalog = useModelCatalogStore.getState().models.slice()
            const capturedProjectId = isolateProjectContext
                ? null
                : payload.projectId !== undefined
                    ? payload.projectId
                    : capturedSessionId
                      ? resolveProjectIdForSession(capturedSessionId)
                      : useUiStore.getState().pendingSessionContext.projectId
            const capturedBranch = isolateProjectContext
                ? null
                : payload.branch !== undefined
                    ? payload.branch
                    : capturedSessionId
                      ? (sessionState.sessions.find(
                            (s) => s.id === capturedSessionId,
                        )?.branch ?? null)
                      : useUiStore.getState().pendingSessionContext.branch
            const capturedWorkLocation = isolateProjectContext
                ? 'local'
                : payload.workLocation !== undefined
                    ? payload.workLocation
                    : (capturedSessionId
                        ? (sessionState.sessions.find(
                              (s) => s.id === capturedSessionId,
                          )?.workLocation ?? 'local')
                        : (useUiStore.getState().pendingSessionContext.workLocation ?? 'local'))
            const capturedEnvironmentId = isolateProjectContext
                ? null
                : payload.environmentId !== undefined
                    ? payload.environmentId
                    : (capturedSessionId
                        ? (sessionState.sessions.find(
                              (s) => s.id === capturedSessionId,
                          )?.environmentId ?? null)
                        : (useUiStore.getState().pendingSessionContext.environmentId ?? null))
            const capturedProjectPaths = isolateProjectContext
                ? []
                : resolveProjectPathsById(capturedProjectId)

            let boundSessionId: string | null = null
            let boundRunId: string | null = null
            let streamStarted = false

            let isFreshMainSession = false
            try {
                // Hydrate before preflight: firstPromptAt alone cannot distinguish a failed build from a completed turn.
                const prePrepareEntries = !targetSessionId
                    ? []
                    : targetSession?.firstPromptAt && !payload.editMessageId
                      ? await abortable(ensureSessionSnapshot(targetSessionId, true), ac.signal)
                      : useMessageStore.getState().getEntriesSnapshot(targetSessionId)
                const history = resolveSendHistory(targetSessionId, targetSession, prePrepareEntries, payload)
                const initialPrepareIsNewSession = !history.isNewSession
                    ? false
                    : !targetSessionId || payload.isNewSession === true || history.pendingUsers
                      ? true
                      : undefined
                isFreshMainSession = initialPrepareIsNewSession === true
                // Preflight first — no session/user side effects on failure.
                // Pass signal into prepare (service aborts each await) and keep
                // outer abortable race as a double-guard for never-resolving loads.
                const initialPrepare = await prepareWithRetry(
                    service,
                    {
                        baseUrl: settings.cliProxyApi.baseUrl,
                        apiKey: settings.cliProxyApi.apiKey,
                        modelId: settings.modelId,
                        defaultModelId: useSettingsStore.getState().settings.modelId,
                        models: catalog,
                        reasoningLevel: settings.reasoningLevel,
                        speed: settings.speed,
                        requiredToolPolicy: settings.toolMode === 'code-only' ? settings.toolMode : undefined,
                        compactionThresholdPercent:
                            settings.compactionThresholdPercent,
                        fastContextCompaction:
                            settings.fastContextCompaction,
                        projectPath: capturedProjectPaths[0] ?? null,
                        projectPaths: capturedProjectPaths,
                        signal: ac.signal,
                        language: settings.locale,
                        personality: settings.personality,
                        localMemoryEnabled: settings.localMemoryEnabled,
                        scheduleId: payload.scheduleId ?? targetSession?.scheduleId ?? null,
                        sessionId: targetSessionId ?? null,
                        isNewSession: initialPrepareIsNewSession,
                        subagentsSettings: settings.subagents,
                        skillsSettings: settings.skills,
                        gitSettings: settings.git,
                        modelSettings: settings.modelSettings,
                        systemPromptEnhancement: settings.systemPromptEnhancement,
                        ...(payload.workingDirectory !== undefined ? { workingDirectory: payload.workingDirectory } : {}),
                        ...(payload.allowedToolNames !== undefined ? { allowedToolNames: payload.allowedToolNames } : {}),
                        ...(payload.customSystemPrompt !== undefined ? { customSystemPrompt: payload.customSystemPrompt } : {}),
                        ...(payload.appendSystemPrompt !== undefined ? { appendSystemPrompt: payload.appendSystemPrompt } : {}),
                        ...(payload.systemPromptRevision !== undefined ? { systemPromptRevision: payload.systemPromptRevision } : {}),
                        ...(typeof payload.expectedPromptRevision === 'number' ? { expectedPromptRevision: payload.expectedPromptRevision } : {}),
                        ...(payload.ignoreGlobalSystemFiles ? { ignoreGlobalSystemFiles: true } : {}),
                        ...(payload.requestApproval !== undefined ? { requestApproval: payload.requestApproval } : {}),
                        ...(payload.retryDelaysMs !== undefined ? { retryDelaysMs: payload.retryDelaysMs } : {}),
                        ...(payload.retryOnAllErrors !== undefined ? { retryOnAllErrors: payload.retryOnAllErrors } : {}),
                        ...(payload.claimToken ? { claimToken: payload.claimToken } : {}),
                        ...(payload.preserveTitle ? { preserveTitle: true } : {}),
                        ...(payload.subagentExecutionMode ? { subagentExecutionMode: payload.subagentExecutionMode } : {}),
                        ...(payload.ensureSubagentsEnabled ? { ensureSubagentsEnabled: true } : {}),
                        ...(payload.subagentRoles !== undefined ? { subagentRoles: payload.subagentRoles } : {}),
                        getEntries: async (sid: string) => {
                            return ensureSessionLoadedStrict(sid)
                        },
                    },
                    ac.signal,
                )

                let prepared: PreparedAgentRun = initialPrepare.prepared
                const remainingRetryDelaysAfterInitial =
                    payload.retryDelaysMs !== undefined
                        ? payload.retryDelaysMs.slice(initialPrepare.attemptsUsed)
                        : undefined

                // Abort after prepare must throw (not bare return) so draft is kept.
                // disposed/flight token guards block late session submit after runtime dispose.
                if (
                    !rt.pendingPreflights.has(token) ||
                    ac.signal.aborted ||
                    rt.disposed
                ) {
                    throw createAbortError()
                }

                const titleSource =
                    trimmed ||
                    (images.length > 0
                        ? images[0]?.name || 'image'
                        : '')
                const title = deriveSessionTitle(titleSource, settings.locale)

                // Only write the captured session target (or create with captured project).
                let sessionId = capturedSessionId
                if (sessionId) {
                    await ensureSessionSnapshot(sessionId)
                    const still = useSessionStore
                        .getState()
                        .sessions.find((item) => item.id === sessionId)
                    if (!still) {
                        throw new AgentPreflightError(
                            'session_gone',
                            'Session was removed during preflight',
                            'agent.preflight.session_gone',
                        )
                    }
                    const existing = useMessageStore
                        .getState()
                        .getEntriesSnapshot(sessionId)
                    if (
                        payload.editMessageId &&
                        !existing.some(
                            (entry) =>
                                entry.id === payload.editMessageId &&
                                entry.kind === 'user',
                        )
                    ) {
                        throw new AgentPreflightError(
                            'message_gone',
                            'Message to edit was not found',
                            'agent.preflight.message_gone',
                        )
                    }
                    if (existing.length === 0 && !isolateProjectContext && !payload.preserveTitle) {
                        useSessionStore
                            .getState()
                            .renameSession(sessionId, title)
                    }
                    // Bind captured project/branch to the captured session only.
                    if (capturedProjectId) {
                        useSessionStore
                            .getState()
                            .setSessionProject(sessionId, capturedProjectId)
                    }
                    if (capturedBranch) {
                        useSessionStore
                            .getState()
                            .setSessionBranch(sessionId, capturedBranch)
                    }
                    if (capturedWorkLocation) {
                        useSessionStore
                            .getState()
                            .setSessionWorktree(
                                sessionId,
                                capturedWorkLocation,
                                still.worktreePath,
                                capturedEnvironmentId,
                                { updateProject: payload.updateProjectDefaults !== false },
                            )
                    }
                } else {
                    if (payload.editMessageId) {
                        throw new AgentPreflightError(
                            'message_gone',
                            'Message to edit was not found',
                            'agent.preflight.message_gone',
                        )
                    }
                    sessionId = useSessionStore.getState().createSession({
                        title,
                        projectId: capturedProjectId ?? undefined,
                        botId: payload.botId ?? undefined,
                        branch: capturedBranch ?? undefined,
                        workLocation: capturedWorkLocation,
                        environmentId: capturedEnvironmentId,
                        modelId: settings.modelId,
                        reasoningEffort: settings.reasoningLevel,
                        speed: settings.speed,
                    })
                    useUiStore.getState().setPendingSessionContext({
                        ...useUiStore.getState().pendingSessionContext,
                        speed: undefined,
                    })
                }

                useSessionStore.getState().setSessionRuntimeSettings(sessionId, {
                    modelId: settings.modelId,
                    reasoningEffort: settings.reasoningLevel,
                    speed: settings.speed,
                })

                const pendingPreflight = rt.pendingPreflights.get(token)
                if (pendingPreflight) {
                    pendingPreflight.targetSessionId = sessionId
                }
                boundSessionId = sessionId

                // Append user entry immediately so UI displays user message and setup card
                const sessionBeforeMutation = useSessionStore
                    .getState()
                    .sessions.find((s) => s.id === sessionId)
                const effectiveEffort =
                    sessionBeforeMutation?.reasoningEffort ?? settings.reasoningLevel
                const liveEntries = useMessageStore.getState().getEntriesSnapshot(sessionId)
                const { isNewSession, pendingUsers } = resolveSendHistory(sessionId, sessionBeforeMutation, liveEntries, payload)
                isFreshMainSession = isNewSession
                const existingEntries = pendingUsers ?? liveEntries
                if (pendingUsers) {
                    useMessageStore.getState().replaceSessionEntries(sessionId, pendingUsers, { historyMutation: 'truncate' })
                }
                let priorEntries: readonly ConversationEntry[]
                let userEntry: UserEntry
                let activatedUserEntries: UserEntry[] = []
                if (payload.isQueuedExecution) {
                    const queuedIds =
                        payload.queuedUserEntryIds && payload.queuedUserEntryIds.length > 0
                            ? payload.queuedUserEntryIds
                            : payload.userEntryId
                              ? [payload.userEntryId]
                              : []
                    const executionStartTime = payload.userEntryCreatedAt ?? Date.now()

                    for (let idx = 0; idx < queuedIds.length; idx++) {
                        const qId = queuedIds[idx]
                        const target = existingEntries.find(
                            (e) => e.id === qId && e.kind === 'user',
                        ) as UserEntry | undefined
                        if (target) {
                            const updated: UserEntry = {
                                ...target,
                                pendingStatus: undefined,
                                createdAt: executionStartTime + idx,
                                reasoningEffort: effectiveEffort,
                                ...(payload.turnVisibility !== undefined
                                    ? { turnVisibility: payload.turnVisibility }
                                    : {}),
                                ...(payload.trigger !== undefined
                                    ? { runTrigger: payload.trigger }
                                    : {}),
                            }
                            useMessageStore.getState().replaceEntry(updated)
                            activatedUserEntries.push(updated)
                        }
                    }

                    const queuedIdSet = new Set(queuedIds)
                    priorEntries = existingEntries.filter(
                        (e) =>
                            !queuedIdSet.has(e.id) &&
                            !(e.kind === 'user' && e.pendingStatus === 'queue'),
                    )

                    userEntry =
                        activatedUserEntries[0] ?? {
                            ...buildUserEntry(sessionId, trimmed, images, undefined, payload.skillReferences, payload.userEntryVisibility ?? payload.turnVisibility, { turnVisibility: payload.turnVisibility, runTrigger: payload.trigger, subagentCallbackDeliveryIds: payload.subagentCallbackDeliveryIds }),
                            createdAt: executionStartTime,
                        }
                    if (activatedUserEntries.length === 0) {
                        useMessageStore.getState().appendEntry(userEntry)
                        activatedUserEntries.push(userEntry)
                    }
                } else if (payload.editMessageId) {
                    const targetIndex = existingEntries.findIndex(
                        (entry) => entry.id === payload.editMessageId,
                    )
                    const target = existingEntries[targetIndex]
                    if (!target || target.kind !== 'user') {
                        throw new AgentPreflightError(
                            'message_gone',
                            'Message to edit was not found',
                            'agent.preflight.message_gone',
                        )
                    }
                    userEntry = {
                        ...replaceUserEntryText(target, trimmed, payload.skillReferences),
                        reasoningEffort: effectiveEffort,
                    }
                    priorEntries = entriesBeforeEdit(existingEntries, targetIndex)
                    const keptEntries = [...priorEntries, userEntry]
                    useMessageStore
                        .getState()
                        .replaceSessionEntries(sessionId, keptEntries, { historyMutation: 'truncate' })
                    pruneHistoricalSubAgents(service, sessionId, keptEntries)
                } else if (
                    payload.userEntryId &&
                    existingEntries.some(
                        (entry) =>
                            entry.id === payload.userEntryId &&
                            entry.kind === 'user',
                    )
                ) {
                    const targetIndex = existingEntries.findIndex(
                        (entry) =>
                            entry.id === payload.userEntryId &&
                            entry.kind === 'user',
                    )
                    const target = existingEntries[targetIndex] as UserEntry
                    userEntry = {
                        ...target,
                        createdAt: payload.userEntryCreatedAt ?? Date.now(),
                        reasoningEffort: effectiveEffort,
                    }
                    priorEntries = existingEntries.slice(0, targetIndex)
                    const keptEntries = [...priorEntries, userEntry]
                    useMessageStore
                        .getState()
                        .replaceSessionEntries(sessionId, keptEntries, { historyMutation: 'truncate' })
                    pruneHistoricalSubAgents(service, sessionId, keptEntries)
                } else {
                    priorEntries = existingEntries
                    userEntry = buildUserEntry(
                        sessionId,
                        trimmed,
                        images,
                        effectiveEffort,
                        payload.skillReferences,
                        payload.userEntryVisibility ?? payload.turnVisibility,
                        {
                            turnVisibility: payload.turnVisibility,
                            runTrigger: payload.trigger,
                            subagentCallbackDeliveryIds: payload.subagentCallbackDeliveryIds,
                        },
                    )
                    if (payload.userEntryId) {
                        userEntry.id = payload.userEntryId
                    }
                    useMessageStore.getState().appendEntry(userEntry)
                }
                const liveSessionObj = useSessionStore
                    .getState()
                    .sessions.find((s) => s.id === sessionId)
                if (
                    liveSessionObj &&
                    (liveSessionObj.firstPromptAt === undefined ||
                        liveSessionObj.firstPromptAt === 0)
                ) {
                    useSessionStore
                        .getState()
                        .setSessionFirstPromptAt(sessionId, userEntry.createdAt)
                }
                schedulePersist(true)
                const onAccepted = payload.onSessionAccepted ?? opts?.onSessionAccepted
                onAccepted?.(sessionId)

                // Worktree and environment initialization if worktree mode selected
                if (capturedWorkLocation === 'worktree') {
                    const prepResult = await prepareExecutionRun({
                        service,
                        sessionId,
                        session: liveSessionObj,
                        settings,
                        catalog,
                        workLocation: capturedWorkLocation,
                        projectPaths: capturedProjectPaths,
                        branch: capturedBranch,
                        environmentId: capturedEnvironmentId,
                        scheduleId: payload.scheduleId ?? targetSession?.scheduleId ?? null,
                        workingDirectory: payload.workingDirectory,
                        allowedToolNames: payload.allowedToolNames,
                        customSystemPrompt: payload.customSystemPrompt,
                        appendSystemPrompt: payload.appendSystemPrompt,
                        ignoreGlobalSystemFiles: payload.ignoreGlobalSystemFiles,
                        requestApproval: payload.requestApproval,
                        retryDelaysMs: remainingRetryDelaysAfterInitial,
                        retryOnAllErrors: payload.retryOnAllErrors,
                        claimToken: payload.claimToken,
                        systemPromptRevision: payload.systemPromptRevision,
                        expectedPromptRevision: payload.expectedPromptRevision,
                        preserveTitle: payload.preserveTitle,
                        updateProjectDefaults: payload.updateProjectDefaults,
                        subagentExecutionMode: payload.subagentExecutionMode,
                        ensureSubagentsEnabled: payload.ensureSubagentsEnabled,
                        subagentRoles: payload.subagentRoles,
                        signal: ac.signal,
                        allowSetup: true,
                        isNewSession: isFreshMainSession,
                    })
                    if (!prepResult.ok || !prepResult.prepared) {
                        flushFlightFinishCallbacks(rt, token, false)
                        if (sessionId) {
                            void getHostBridge()?.SessionBroadcastRunStatus(
                                sessionId,
                                'idle',
                                '',
                                '',
                            )
                        }
                        return null
                    }
                    prepared = prepResult.prepared
                }

                if (
                    !rt.pendingPreflights.has(token) ||
                    ac.signal.aborted ||
                    rt.disposed ||
                    rt.deletedSessionIds.has(sessionId)
                ) {
                    throw createAbortError()
                }

                const diagMessages = prepared.diagnostics.map((d) => d.message)
                rt.skills = prepared.skills
                rt.prompts = prepared.prompts
                rt.lastDiagnostics = diagMessages
                emit(rt)

                for (const message of diagMessages) {
                    if (message) {
                        useUiStore
                            .getState()
                            .pushToast(
                                i18n.t('composer.resourceWarning', {
                                    message,
                                }),
                            )
                    }
                }

                const runId = createId()
                rememberHostedRunId(rt, runId)

                if (!isolateProjectContext && sessionId === useSessionStore.getState().currentSessionId) {
                    useUiStore.getState().setPinnedSummaryVisible(true)
                }

                const pendingUser = pendingUsers?.[0]
                const entries: ConversationEntry[] = [
                    ...priorEntries,
                    ...(activatedUserEntries.length > 0 ? activatedUserEntries : [userEntry]),
                ]
                if (pendingUser && priorEntries.length > 0) entries[0] = withoutPendingPrompt(pendingUser)

                boundSessionId = sessionId
                boundRunId = runId

                const flight: SessionRunFlight = {
                    sessionId,
                    runId,
                    runStatus: 'connecting',
                    abortController: ac,
                    flightToken: token,
                }
                rt.runs.set(sessionId, flight)
                rt.pendingPreflights.delete(token)
                emit(rt)

                const adapter = createAgentEventAdapter(useMessageStore)
                streamStarted = true

                if (!rt.deletedSessionIds.has(boundSessionId)) {
                    void getHostBridge()?.SessionBroadcastRunStatus(
                        boundSessionId,
                        'running',
                        boundRunId,
                        '',
                    )
                    const entriesToBroadcast =
                        activatedUserEntries.length > 0
                            ? activatedUserEntries
                            : [userEntry]
                    for (const entry of entriesToBroadcast) {
                        void getHostBridge()?.SessionBroadcastStreamEvent(
                            boundSessionId,
                            boundRunId,
                            {
                                type: 'user-entry',
                                sessionId: boundSessionId,
                                runId: boundRunId,
                                entry,
                            },
                        )
                    }
                }

                const isSilentInternalTurn = payload.turnVisibility === 'internal'
                const isBotRunSession = Boolean(
                    payload.botId ||
                        useSessionStore.getState().sessions.find((s) => s.id === boundSessionId)?.botId,
                )
                const botReplyTracker =
                    isBotRunSession && !isSilentInternalTurn
                        ? createBotReplyBaselineTracker(boundSessionId!)
                        : null

                // Background lifecycle — callers may navigate immediately after accept.
                void (async () => {
                    let currentBroadcastStatus: AgentRunStatus = 'running'
                    let runSucceeded = false
                    let hasError = false
                    let lastErrorMessage: string | undefined
                    const isCurrentFlight = () => rt.runs.get(boundSessionId!)?.flightToken === token &&
                        !rt.deletedSessionIds.has(boundSessionId!)
                    try {
                        for await (const event of service.streamChat({
                            prepared,
                            sessionId: boundSessionId!,
                            runId: boundRunId!,
                            entries,
                            userEntry,
                            isNewSession: isFreshMainSession,
                            turnVisibility: payload.turnVisibility,
                            ...(isBotRunSession
                                ? { compactionVisibility: 'internal' as const }
                                : {}),
                            signal: ac.signal,
                            onSystemPromptBuildChange: reportSystemPromptBuild(rt, boundSessionId!, boundRunId!, token),
                            getRuntimeSettings: createRuntimeSettingsResolver(boundSessionId!),
                            consumeSteerEntries: () => {
                                const steers = rt.pendingSteers.get(boundSessionId!)
                                if (steers && steers.length > 0) {
                                    rt.pendingSteers.delete(boundSessionId!)
                                    const now = Date.now()
                                    const consumed = steers.map((steer, idx) => {
                                        const cbs = rt.pendingSteerCallbacks.get(steer.id)
                                        if (cbs) {
                                            rt.pendingSteerCallbacks.delete(steer.id)
                                            for (const cb of cbs) {
                                                registerFlightFinishCallback(rt, token, cb)
                                            }
                                        }
                                        rt.pendingSteerItems.delete(steer.id)
                                        const entry: UserEntry = {
                                            ...steer,
                                            pendingStatus: undefined,
                                            createdAt: now + idx,
                                        }
                                        useMessageStore.getState().replaceEntry(entry)
                                        return entry
                                    })
                                    emit(rt)
                                    return consumed
                                }
                                return undefined
                            },
                            consumeSteerEntry: () => {
                                const steers = rt.pendingSteers.get(boundSessionId!)
                                if (steers && steers.length > 0) {
                                    const steer = steers.shift()!
                                    if (steers.length === 0) {
                                        rt.pendingSteers.delete(boundSessionId!)
                                    }
                                    const cbs = rt.pendingSteerCallbacks.get(steer.id)
                                    if (cbs) {
                                        rt.pendingSteerCallbacks.delete(steer.id)
                                        for (const cb of cbs) {
                                            registerFlightFinishCallback(rt, token, cb)
                                        }
                                    }
                                    rt.pendingSteerItems.delete(steer.id)
                                    const consumed: UserEntry = {
                                        ...steer,
                                        pendingStatus: undefined,
                                        createdAt: Date.now(),
                                    }
                                    useMessageStore.getState().replaceEntry(consumed)
                                    emit(rt)
                                    return consumed
                                }
                                return undefined
                            },
                        })) {
                            if (event.type === 'error') {
                                hasError = true
                                if (typeof event.message === 'string' && event.message.trim()) {
                                    lastErrorMessage = event.message.trim()
                                }
                            }
                            if (!isCurrentFlight()) break
                            if (pendingUser && event.type === 'agent-start') clearPendingInitialPrompt(pendingUser)
                            const publishing = broadcastStreamEvent(
                                boundSessionId!, boundRunId!, prepareStreamEventForBroadcast(event), isCurrentFlight,
                            )
                            const applyResult = adapter.apply(event)
                            botReplyTracker?.refreshIfViewing()
                            scheduleFromUrgency(applyResult.urgency)
                            if (publishing) {
                                flight.terminal = { delivery: publishing, succeeded: !hasError, errorMessage: lastErrorMessage }
                            }
                            const nextBroadcastStatus = mapEventToBroadcastStatus(event, currentBroadcastStatus)
                            if (
                                nextBroadcastStatus &&
                                nextBroadcastStatus !== currentBroadcastStatus
                            ) {
                                currentBroadcastStatus = nextBroadcastStatus
                                void getHostBridge()?.SessionBroadcastRunStatus(
                                    boundSessionId!,
                                    nextBroadcastStatus,
                                    boundRunId!,
                                    '',
                                )
                            }
                            const currentFlight = rt.runs.get(boundSessionId!)
                            if (currentFlight && currentFlight.flightToken === token) {
                                currentFlight.runStatus = mapRunStatus(
                                    event,
                                    currentFlight.runStatus,
                                )
                                emit(rt)
                            }
                        }
                        if (!hasError && rt.runs.get(boundSessionId!)?.flightToken === token) {
                            runSucceeded = true
                        }
                    } catch (error) {
                        hasError = true
                        runSucceeded = false
                        if (
                            ac.signal.aborted ||
                            isAbortError(error) ||
                            (error instanceof AgentPreflightError && error.code === 'aborted')
                        ) {
                            if (
                                boundSessionId &&
                                boundRunId &&
                                !rt.deletedSessionIds.has(boundSessionId) &&
                                (payload.userEntryId || payload.requestId)
                            ) {
                                void getHostBridge()?.SessionBroadcastStreamEvent(boundSessionId, boundRunId, {
                                    type: 'aborted',
                                    sessionId: boundSessionId,
                                    runId: boundRunId,
                                    ...(payload.userEntryId ? { userEntryId: payload.userEntryId } : {}),
                                    ...(payload.requestId ? { requestId: payload.requestId } : {}),
                                })
                            }
                        } else if (!boundSessionId || !rt.deletedSessionIds.has(boundSessionId)) {
                            const message =
                                error instanceof AgentPreflightError
                                    ? String(i18n.t(error.i18nKey, { defaultValue: error.message }))
                                    : error instanceof Error
                                      ? error.message
                                      : String(error ?? 'stream error')
                            lastErrorMessage = message
                            if (!isSilentInternalTurn) {
                                const failure: Extract<AgentRunEvent, { type: 'error' }> = {
                                    type: 'error', runId: boundRunId!, sessionId: boundSessionId!, message,
                                    ...preflightDetails(error, isFreshMainSession),
                                    ...(payload.userEntryId ? { userEntryId: payload.userEntryId } : {}),
                                    ...(payload.requestId ? { requestId: payload.requestId } : {}),
                                }
                                adapter.apply(failure)
                                if (isEnhancementFailure(failure.preflightCode)) recordEnhancementFailure(failure)
                                void getHostBridge()?.SessionBroadcastStreamEvent(boundSessionId!, boundRunId!, failure)
                                schedulePersist(true)
                                if (boundSessionId !== useSessionStore.getState().currentSessionId && typeof window !== 'undefined' && getHashRoutePathname() !== `/chat/${boundSessionId}`) {
                                    useSessionStore.getState().markUnread(boundSessionId!, 'error')
                                    if (isBotRunSession) {
                                        syncBotSessionUnreadMeta(boundSessionId!, 'error')
                                    }
                                }
                                const errorToast =
                                    error instanceof AgentPreflightError
                                        ? message
                                        : message
                                          ? `${i18n.t('composer.sendFailed', { defaultValue: 'Send failed' })}: ${message}`
                                          : i18n.t('composer.sendFailed', { defaultValue: 'Send failed' })
                                useUiStore.getState().pushToast(errorToast)
                            } else {
                                if (boundSessionId) {
                                    appendSilentInternalErrorEntryIfNeeded(
                                        boundSessionId,
                                        message,
                                        settings.modelId,
                                        preflightDetails(error, isFreshMainSession).initialPromptFailure,
                                    )
                                }
                                schedulePersist(true)
                            }
                        }
                    } finally {
                        const isDeleted = Boolean(boundSessionId && rt.deletedSessionIds.has(boundSessionId))
                        if (!isDeleted && boundSessionId && boundRunId && adapter.getActiveRunId(boundSessionId) === boundRunId) {
                            if (ac.signal.aborted) {
                                adapter.apply({
                                    type: 'aborted',
                                    sessionId: boundSessionId,
                                    runId: boundRunId,
                                })
                            }
                            adapter.apply({
                                type: 'agent-end',
                                sessionId: boundSessionId,
                                runId: boundRunId,
                            })
                        }
                        botReplyTracker?.dispose()
                        if (
                            !isSilentInternalTurn &&
                            !isDeleted &&
                            boundSessionId !== useSessionStore.getState().currentSessionId &&
                            typeof window !== 'undefined' &&
                            getHashRoutePathname() !== `/chat/${boundSessionId}`
                        ) {
                            const session = useSessionStore.getState().sessions.find((s) => s.id === boundSessionId)
                            const isBotTarget = isBotRunSession || Boolean(session?.botId)
                            const hasNewBotDialogContent =
                                !isBotTarget ||
                                (botReplyTracker
                                    ? botReplyTracker.hasUnreadReply(
                                          useMessageStore.getState().getEntriesSnapshot(boundSessionId!),
                                      )
                                    : hasNewVisibleBotReply(
                                          new Map(),
                                          useMessageStore.getState().getEntriesSnapshot(boundSessionId!),
                                      ))
                            if (session && hasNewBotDialogContent) {
                                if (isBotTarget && hasError) {
                                    useSessionStore.getState().markUnread(boundSessionId!, 'error')
                                    syncBotSessionUnreadMeta(boundSessionId!, 'error')
                                } else if (session.unread !== 'error') {
                                    useSessionStore.getState().markUnread(boundSessionId!, true)
                                    if (isBotTarget) {
                                        syncBotSessionUnreadMeta(boundSessionId!, true)
                                    }
                                }
                            }
                        }
                        // Drain the generator (and release its service token) before waiting for the mirror.
                        if (flight.terminal) {
                            await abortable(flight.terminal.delivery, ac.signal).catch(() => {})
                        }
                        if (isCurrentFlight()) {
                            void getHostBridge()?.SessionBroadcastRunStatus(boundSessionId!, 'idle', boundRunId!, '')
                        }
                        if (!isSilentInternalTurn && !isDeleted && !ac.signal.aborted && runSucceeded && boundSessionId) {
                            const session = useSessionStore.getState().sessions.find((s) => s.id === boundSessionId)
                            const title = session?.title || ''
                            void getHostBridge()?.NotificationTaskCompleted?.({
                                sessionId: boundSessionId,
                                sessionTitle: title,
                            })
                        }
                        const isOwnerFlight = rt.runs.get(boundSessionId!)?.flightToken === token
                        if (isOwnerFlight) {
                            const unconsumedSteers = rt.pendingSteers.get(boundSessionId!)
                            if (unconsumedSteers && unconsumedSteers.length > 0) {
                                rt.pendingSteers.delete(boundSessionId!)
                                let queue = rt.sessionQueues.get(boundSessionId!)
                                if (!queue) {
                                    queue = []
                                    rt.sessionQueues.set(boundSessionId!, queue)
                                }
                                for (const steer of unconsumedSteers) {
                                    const item = rt.pendingSteerItems.get(steer.id)
                                    const cbs = rt.pendingSteerCallbacks.get(steer.id)
                                    rt.pendingSteerItems.delete(steer.id)
                                    rt.pendingSteerCallbacks.delete(steer.id)
                                    const queuedEntry = markSteerQueued(steer)
                                    const combinedCb = cbs && cbs.length > 0
                                        ? (succeeded: boolean) => {
                                              for (const cb of cbs) {
                                                  try {
                                                      cb(succeeded)
                                                  } catch (err) {
                                                      console.error('[AgentStream] Error in transferred steer callback:', err)
                                                  }
                                              }
                                          }
                                        : undefined

                                    queue.push(item ? {
                                        ...item,
                                        entry: queuedEntry,
                                        payload: {
                                            ...item.payload,
                                            onRunFinish: combinedCb,
                                        },
                                    } : {
                                        entry: queuedEntry,
                                        payload: {
                                            text: joinUserEntryText(queuedEntry),
                                            images: extractUserEntryImages(queuedEntry),
                                            sessionId: boundSessionId!,
                                            onRunFinish: combinedCb,
                                        },
                                    })
                                    broadcastFollowUpPending(queuedEntry, boundRunId!)
                                }
                                schedulePersist(true)
                            }
                        }
                        const ownerFlight = rt.runs.get(boundSessionId!)
                        const isOwnerFlightToRelease = Boolean(ownerFlight && ownerFlight.flightToken === token)
                        if (isOwnerFlightToRelease) {
                            rt.runs.delete(boundSessionId!)
                            emit(rt)
                        }
                        const succeeded = !ac.signal.aborted && !hasError && runSucceeded
                        const finishPromise = flushFlightFinishCallbacks(rt, token, succeeded, lastErrorMessage, {
                            aborted: ac.signal.aborted,
                        })
                        if (finishPromise && boundSessionId) {
                            // Keep queued follow-ups ordered behind async run settlement (e.g. bot:settleRun).
                            void queueSessionAction(boundSessionId, async () => {
                                await finishPromise
                            })
                        }
                        if (isOwnerFlightToRelease && !ac.signal.aborted) {
                            processNextQueuedMessage(rt, boundSessionId!)
                            if (rt.pendingSubAgentCallbacks.get(boundSessionId!)?.length) {
                                flushPendingSubAgentCallbacks(rt, boundSessionId!)
                            }
                        }
                    }
                })()

                return sessionId
            } catch (error) {
                rt.pendingPreflights.delete(token)
                emit(rt)
                const preflightAborted =
                    ac.signal.aborted ||
                    isAbortError(error) ||
                    (error instanceof AgentPreflightError && error.code === 'aborted')
                const preflightErrMsg =
                    error instanceof Error ? error.message : String(error ?? 'preflight error')
                const preflightFinishPromise = flushFlightFinishCallbacks(rt, token, false, preflightErrMsg, {
                    aborted: preflightAborted,
                })
                if (preflightFinishPromise) {
                    await preflightFinishPromise
                }
                const sid = boundSessionId || targetSessionId
                const isDeleted = Boolean(sid && rt.deletedSessionIds.has(sid))
                if (sid) {
                    void getHostBridge()?.SessionBroadcastRunStatus(
                        sid,
                        'idle',
                        '',
                        '',
                    )
                }
                const isInternalTurn = payload.turnVisibility === 'internal'
                if (!isDeleted && !preflightAborted && !isInternalTurn) {
                    toastPreflight(error)
                }
                if (!isDeleted && !isInternalTurn && sid && error instanceof AgentPreflightError && isEnhancementFailure(error.code)) {
                    const failure: Extract<AgentRunEvent, { type: 'error' }> = {
                        type: 'error', sessionId: sid, runId: boundRunId ?? createId(),
                        message: String(i18n.t(error.i18nKey, { defaultValue: error.message })),
                        preflightCode: error.code, userEntryId: payload.userEntryId,
                        initialPromptFailure: isFreshMainSession,
                        ...(payload.requestId ? { requestId: payload.requestId } : {}),
                    }
                    rememberHostedRunId(rt, failure.runId)
                    createAgentEventAdapter(useMessageStore).apply(failure)
                    recordEnhancementFailure(failure)
                    void getHostBridge()?.SessionBroadcastStreamEvent(sid, failure.runId, failure)
                    schedulePersist(true)
                } else if (!isDeleted && sid && (payload.userEntryId || payload.requestId)) {
                    const eventRunId = boundRunId ?? createId()
                    rememberHostedRunId(rt, eventRunId)
                    if (isAbortError(error) || (error instanceof AgentPreflightError && error.code === 'aborted')) {
                        void getHostBridge()?.SessionBroadcastStreamEvent(sid, eventRunId, {
                            type: 'aborted',
                            sessionId: sid,
                            runId: eventRunId,
                            ...(payload.userEntryId ? { userEntryId: payload.userEntryId } : {}),
                            ...(payload.requestId ? { requestId: payload.requestId } : {}),
                        })
                    } else {
                        const message =
                            error instanceof AgentPreflightError
                                ? String(i18n.t(error.i18nKey, { defaultValue: error.message }))
                                : error instanceof Error
                                  ? error.message
                                  : String(error ?? 'Send failed')
                        void getHostBridge()?.SessionBroadcastStreamEvent(sid, eventRunId, {
                            type: 'error',
                            sessionId: sid,
                            runId: eventRunId,
                            message,
                            ...(error instanceof AgentPreflightError ? { preflightCode: error.code } : {}),
                            ...(payload.userEntryId ? { userEntryId: payload.userEntryId } : {}),
                            ...(payload.requestId ? { requestId: payload.requestId } : {}),
                        })
                    }
                }
                if (
                    !isDeleted &&
                    !isInternalTurn &&
                    boundSessionId &&
                    error instanceof AgentPreflightError &&
                    isEnhancementFailure(error.code)
                ) {
                    // Session already accepted with a retryable error card; let Composer clear the draft.
                    return boundSessionId
                }
                // Reject so Composer retains draft on preflight/abort failure.
                throw error
            } finally {
                rt.pendingPreflights.delete(token)
                emit(rt)
                // Owner-token finally: release when prepare failed before stream.
                if (!streamStarted && boundSessionId) {
                    releaseFlight(rt, boundSessionId, token, true)
                }
            }
        },
        [service, scopedSessionId],
    )

    const send = useCallback(
        async (
            input: string | AgentSendPayload,
            opts?: AgentSendOptions,
        ): Promise<string | null> => {
            const payload: AgentSendPayload =
                typeof input === 'string'
                    ? { text: input, images: [], kind: opts?.kind, onSessionAccepted: opts?.onSessionAccepted }
                    : {
                          text: input.text,
                          skillReferences: input.skillReferences,
                          images: input.images ?? [],
                          kind: input.kind ?? opts?.kind,
                          projectId: input.projectId,
                          scheduleId: input.scheduleId,
                          parentSessionId: input.parentSessionId,
                          branch: input.branch,
                          workLocation: input.workLocation,
                          environmentId: input.environmentId,
                          sessionId: input.sessionId,
                          editMessageId: input.editMessageId,
                          userEntryId: input.userEntryId,
                          requestId: input.requestId,
                          queuedUserEntryIds: input.queuedUserEntryIds,
                          userEntryCreatedAt: input.userEntryCreatedAt,
                          isNewSession: input.isNewSession,
                          followUpMode: input.followUpMode,
                          isQueuedExecution: input.isQueuedExecution,
                          modelId: input.modelId,
                          reasoningEffort: input.reasoningEffort,
                          speed: input.speed,
                          botId: input.botId,
                          claimToken: input.claimToken,
                          workingDirectory: input.workingDirectory,
                          clearProjectContext: input.clearProjectContext,
                          allowedToolNames: input.allowedToolNames,
                          customSystemPrompt: input.customSystemPrompt,
                          appendSystemPrompt: input.appendSystemPrompt,
                          systemPromptRevision: input.systemPromptRevision,
                          expectedPromptRevision: input.expectedPromptRevision,
                          ignoreGlobalSystemFiles: input.ignoreGlobalSystemFiles,
                          requestApproval: input.requestApproval,
                          retryDelaysMs: input.retryDelaysMs,
                          retryOnAllErrors: input.retryOnAllErrors,
                          turnVisibility: input.turnVisibility,
                          userEntryVisibility: input.userEntryVisibility,
                          trigger: input.trigger,
                          subagentExecutionMode: input.subagentExecutionMode,
                          ensureSubagentsEnabled: input.ensureSubagentsEnabled,
                          subagentRoles: input.subagentRoles,
                          preserveTitle: input.preserveTitle,
                          updateProjectDefaults: input.updateProjectDefaults,
                          onSessionAccepted: input.onSessionAccepted ?? opts?.onSessionAccepted,
                          onRunFinish: input.onRunFinish,
                      }

            const trimmed = payload.text.trim()
            const images = payload.images ?? []
            if (!trimmed && images.length === 0) return null

            if (isBrowserEnvironment()) {
                const initialSessionState = useSessionStore.getState()
                const targetSessionId =
                    payload.sessionId !== undefined
                        ? (payload.sessionId || null)
                        : (scopedSessionId !== undefined
                            ? (scopedSessionId || null)
                            : (initialSessionState.currentSessionId || null))
                if (targetSessionId) {
                    await awaitSessionWakeBarrier(targetSessionId)
                    await waitForForkedSessionPrompt(targetSessionId)
                }
                const sessionState = useSessionStore.getState()
                const targetSession = targetSessionId
                    ? sessionState.sessions.find((s) => s.id === targetSessionId)
                    : undefined
                const settings = resolveSettingsForPayload(targetSession, payload)
                const isolateProjectContext =
                    payload.clearProjectContext === true ||
                    Boolean(payload.botId) ||
                    Boolean(targetSession?.botId)
                const capturedProjectId = isolateProjectContext
                    ? null
                    : payload.projectId !== undefined
                        ? payload.projectId
                        : targetSessionId
                          ? resolveProjectIdForSession(targetSessionId)
                          : useUiStore.getState().pendingSessionContext.projectId
                const capturedBranch = isolateProjectContext
                    ? null
                    : payload.branch !== undefined
                        ? payload.branch
                        : targetSessionId
                          ? (sessionState.sessions.find(
                                (s) => s.id === targetSessionId,
                            )?.branch ?? null)
                          : useUiStore.getState().pendingSessionContext.branch
                const capturedWorkLocation = isolateProjectContext
                    ? 'local'
                    : payload.workLocation !== undefined
                        ? payload.workLocation
                        : (targetSessionId
                            ? (sessionState.sessions.find(
                                  (s) => s.id === targetSessionId,
                              )?.workLocation ?? 'local')
                            : (useUiStore.getState().pendingSessionContext.workLocation ?? 'local'))
                const capturedEnvironmentId = isolateProjectContext
                    ? null
                    : payload.environmentId !== undefined
                        ? payload.environmentId
                        : (targetSessionId
                            ? (sessionState.sessions.find(
                                  (s) => s.id === targetSessionId,
                              )?.environmentId ?? null)
                            : (useUiStore.getState().pendingSessionContext.environmentId ?? null))

                const titleSource =
                    trimmed ||
                    (images.length > 0
                        ? images[0]?.name || 'image'
                        : '')
                const title = deriveSessionTitle(titleSource, settings.locale)

                let sessionId = targetSessionId
                if (sessionId) {
                    if (targetSession?.firstPromptAt && !payload.editMessageId) await ensureSessionSnapshot(sessionId, true)
                    else await ensureSessionSnapshot(sessionId)
                    const still = sessionState.sessions.find((s) => s.id === sessionId)
                    if (!still) {
                        sessionId = useSessionStore.getState().createSession({
                            id: sessionId,
                            title,
                            projectId: capturedProjectId ?? undefined,
                            scheduleId: payload.scheduleId ?? undefined,
                            parentSessionId: payload.parentSessionId ?? undefined,
                            branch: capturedBranch ?? undefined,
                            workLocation: capturedWorkLocation,
                            environmentId: capturedEnvironmentId,
                            modelId: settings.modelId,
                            reasoningEffort: settings.reasoningLevel,
                            speed: settings.speed,
                        })
                    } else {
                        const existing = useMessageStore.getState().getEntriesSnapshot(sessionId)
                        if (existing.length === 0 && !isolateProjectContext && !payload.preserveTitle) {
                            useSessionStore.getState().renameSession(sessionId, title)
                        }
                        if (capturedProjectId) {
                            useSessionStore.getState().setSessionProject(sessionId, capturedProjectId)
                        }
                        if (payload.scheduleId) {
                            useSessionStore.getState().setSessionScheduleId(sessionId, payload.scheduleId)
                        }
                        if (payload.parentSessionId) {
                            useSessionStore.getState().setSessionParentId(sessionId, payload.parentSessionId)
                        }
                        if (capturedBranch) {
                            useSessionStore.getState().setSessionBranch(sessionId, capturedBranch)
                        }
                        if (capturedWorkLocation) {
                            useSessionStore.getState().setSessionWorktree(
                                sessionId,
                                capturedWorkLocation,
                                still.worktreePath,
                                capturedEnvironmentId,
                                { updateProject: payload.updateProjectDefaults !== false },
                            )
                        }
                    }
                } else {
                    sessionId = useSessionStore.getState().createSession({
                        title,
                        projectId: capturedProjectId ?? undefined,
                        scheduleId: payload.scheduleId ?? undefined,
                        parentSessionId: payload.parentSessionId ?? undefined,
                        branch: capturedBranch ?? undefined,
                        workLocation: capturedWorkLocation,
                        environmentId: capturedEnvironmentId,
                        modelId: settings.modelId,
                        reasoningEffort: settings.reasoningLevel,
                        speed: settings.speed,
                    })
                }

                useSessionStore.getState().setSessionRuntimeSettings(sessionId, {
                    modelId: settings.modelId,
                    reasoningEffort: settings.reasoningLevel,
                    speed: settings.speed,
                })

                const preMutationSession = useSessionStore
                    .getState()
                    .sessions.find((s) => s.id === sessionId)
                const preMutationEntries = useMessageStore.getState().getEntriesSnapshot(sessionId)
                const { isNewSession: delegatedIsNewSession, pendingUsers } = resolveSendHistory(
                    sessionId,
                    preMutationSession,
                    preMutationEntries,
                    payload,
                )
                const isBotSession =
                    Boolean(payload.botId) ||
                    Boolean(preMutationSession?.botId) ||
                    Boolean(targetSession?.botId)
                const previousRun = useSessionRunStore.getState().activeRuns[sessionId]
                const isAlreadyRunning = Boolean(previousRun && previousRun.status !== 'idle')
                if (pendingUsers && !isAlreadyRunning) {
                    useMessageStore.getState().replaceSessionEntries(sessionId, pendingUsers, { historyMutation: 'truncate' })
                }
                if (isBotSession && payload.editMessageId && isAlreadyRunning) {
                    return null
                }
                const optimisticPendingStatus =
                    isBotSession && isAlreadyRunning && !payload.editMessageId
                        ? ('queue' as const)
                        : undefined
                const effectiveEffort =
                    preMutationSession?.reasoningEffort ?? settings.reasoningLevel
                let userEntry: UserEntry
                if (payload.editMessageId) {
                    const existingEntries = useMessageStore.getState().getEntriesSnapshot(sessionId)
                    const targetIndex = existingEntries.findIndex(
                        (entry) => entry.id === payload.editMessageId,
                    )
                    const target = existingEntries[targetIndex]
                    if (target && target.kind === 'user') {
                        userEntry = {
                            ...replaceUserEntryText(target, trimmed, payload.skillReferences),
                            reasoningEffort: effectiveEffort,
                        }
                        const priorEntries = entriesBeforeEdit(existingEntries, targetIndex)
                        const keptEntries = [...priorEntries, userEntry]
                        useMessageStore.getState().replaceSessionEntries(sessionId, keptEntries, { historyMutation: 'truncate' })
                    } else {
                        userEntry = buildUserEntry(sessionId, trimmed, images, effectiveEffort, payload.skillReferences, payload.userEntryVisibility ?? payload.turnVisibility, { turnVisibility: payload.turnVisibility, runTrigger: payload.trigger })
                        useMessageStore.getState().appendEntry(userEntry)
                    }
                } else if (
                    payload.userEntryId &&
                    useMessageStore.getState().getEntriesSnapshot(sessionId).some(
                        (entry) =>
                            entry.id === payload.userEntryId &&
                            entry.kind === 'user',
                    )
                ) {
                    const existingEntries = useMessageStore.getState().getEntriesSnapshot(sessionId)
                    const targetIndex = existingEntries.findIndex(
                        (entry) =>
                            entry.id === payload.userEntryId &&
                            entry.kind === 'user',
                    )
                    const target = existingEntries[targetIndex] as UserEntry
                    userEntry = {
                        ...target,
                        createdAt: payload.userEntryCreatedAt ?? Date.now(),
                        reasoningEffort: effectiveEffort,
                        ...(optimisticPendingStatus ? { pendingStatus: optimisticPendingStatus } : {}),
                    }
                    const priorEntries = existingEntries.slice(0, targetIndex)
                    const keptEntries = [...priorEntries, userEntry]
                    useMessageStore.getState().replaceSessionEntries(sessionId, keptEntries, { historyMutation: 'truncate' })
                } else {
                    userEntry = {
                        ...buildUserEntry(sessionId, trimmed, images, effectiveEffort, payload.skillReferences, payload.userEntryVisibility ?? payload.turnVisibility, { turnVisibility: payload.turnVisibility, runTrigger: payload.trigger }),
                        ...(optimisticPendingStatus ? { pendingStatus: optimisticPendingStatus } : {}),
                    }
                    if (payload.userEntryId) {
                        userEntry.id = payload.userEntryId
                    }
                    useMessageStore.getState().appendEntry(userEntry)
                }
                const currentSessionObj = useSessionStore
                    .getState()
                    .sessions.find((s) => s.id === sessionId)
                if (
                    currentSessionObj &&
                    (currentSessionObj.firstPromptAt === undefined ||
                        currentSessionObj.firstPromptAt === 0)
                ) {
                    useSessionStore
                        .getState()
                        .setSessionFirstPromptAt(sessionId, userEntry.createdAt)
                }
                if (!isAlreadyRunning) {
                    allowPreRunSessionFlush(sessionId)
                }
                schedulePersist(true)
                const bridge = getHostBridge()
                const stableRequestId = payload.requestId || (userEntry.id ? `req-${userEntry.id}` : undefined)
                const browserRuntime = service ? getRuntime(service) : undefined
                const startEpoch = getSessionActionEpoch(sessionId)
                const isSessionDeletedOrCancelled = () =>
                    Boolean(
                        browserRuntime?.deletedSessionIds.has(sessionId) ||
                            !isEpochValid(sessionId, startEpoch) ||
                            !useSessionStore.getState().sessions.some((s) => s.id === sessionId),
                    )
                const onAccepted = payload.onSessionAccepted ?? opts?.onSessionAccepted
                onAccepted?.(sessionId)

                if (bridge?.SessionDelegateRun) {
                    const optimisticRunId = isAlreadyRunning ? null : `delegated-${Date.now()}`
                    if (!isAlreadyRunning) {
                        useSessionRunStore.getState().setRun(sessionId, {
                            sessionId,
                            status: 'running',
                            runId: optimisticRunId!,
                            clientId: 'browser-local',
                            updatedAt: Date.now(),
                        })
                    }
                    try {
                        await flushPendingSettingsSaves()
                        await bridge.SessionDelegateRun({
                            requestId: stableRequestId,
                            sessionId,
                            text: trimmed,
                            images: images.length > 0 ? [...images] : undefined,
                            projectId: capturedProjectId ?? null,
                            branch: capturedBranch ?? null,
                            modelId: settings.modelId,
                            reasoningEffort: settings.reasoningLevel,
                            speed: settings.speed,
                            editMessageId: payload.editMessageId,
                            userEntryId: userEntry.id,
                            userEntryCreatedAt: userEntry.createdAt,
                            isNewSession: delegatedIsNewSession,
                            skillReferences: userEntry.skillReferences,
                            followUpMode: isBotSession ? 'queue' : payload.followUpMode,
                            ...(payload.subagentExecutionMode !== undefined
                                ? { subagentExecutionMode: payload.subagentExecutionMode }
                                : {}),
                            ...(payload.ensureSubagentsEnabled !== undefined
                                ? { ensureSubagentsEnabled: payload.ensureSubagentsEnabled }
                                : {}),
                            ...(payload.subagentRoles !== undefined
                                ? { subagentRoles: payload.subagentRoles }
                                : {}),
                            ...(payload.turnVisibility !== undefined
                                ? { turnVisibility: payload.turnVisibility }
                                : {}),
                            ...(payload.userEntryVisibility !== undefined
                                ? { userEntryVisibility: payload.userEntryVisibility }
                                : {}),
                            ...(payload.preserveTitle !== undefined ? { preserveTitle: payload.preserveTitle } : {}),
                            ...(payload.updateProjectDefaults !== undefined
                                ? { updateProjectDefaults: payload.updateProjectDefaults }
                                : {}),
                        })
                    } catch (error) {
                        if (optimisticPendingStatus) {
                            const existing = useMessageStore
                                .getState()
                                .getEntriesSnapshot(sessionId)
                                .find((e) => e.id === userEntry.id)
                            if (existing && existing.kind === 'user' && existing.pendingStatus) {
                                useMessageStore.getState().replaceEntry({
                                    ...existing,
                                    pendingStatus: undefined,
                                })
                            }
                        }
                        if (!isAlreadyRunning) {
                            const current = useSessionRunStore.getState().activeRuns[sessionId]
                            if (current?.runId === optimisticRunId) {
                                useSessionRunStore.getState().clearRun(sessionId)
                            }
                        }
                        if (isSessionDeletedOrCancelled()) {
                            return null
                        }
                        throw error
                    }
                    if (isSessionDeletedOrCancelled()) {
                        if (!isAlreadyRunning) {
                            const current = useSessionRunStore.getState().activeRuns[sessionId]
                            if (current?.runId === optimisticRunId) {
                                useSessionRunStore.getState().clearRun(sessionId)
                            }
                        }
                        return null
                    }
                }

                if (!isMobileBrowser() && !isolateProjectContext && sessionId === useSessionStore.getState().currentSessionId) {
                    useUiStore.getState().setPinnedSummaryVisible(true)
                }

                return sessionId
            }

            const sessionState = useSessionStore.getState()
            const targetSessionId =
                payload.sessionId !== undefined
                    ? (payload.sessionId || null)
                    : (scopedSessionId !== undefined
                        ? (scopedSessionId || null)
                        : (sessionState.currentSessionId || null))

            const fixedPayload: AgentSendPayload = {
                ...payload,
                sessionId: targetSessionId,
            }

            if (!service) {
                const err = new AgentPreflightError(
                    'disposed',
                    'Agent service is not ready',
                    'agent.preflight.service_unavailable',
                )
                toastPreflight(err)
                throw err
            }

            const rt = getRuntime(service)
            if (targetSessionId && !payload.isQueuedExecution && !rt.runs.has(targetSessionId)) {
                const remoteRun = useSessionRunStore.getState().activeRuns[targetSessionId]
                if (remoteRun && remoteRun.status !== 'idle' && remoteRun.runId) {
                    if (!rt.inFlightTakeoverRunIds.has(remoteRun.runId)) {
                        rt.inFlightTakeoverRunIds.add(remoteRun.runId)
                        rt.pendingTakeoverAborts.add(targetSessionId)
                        const runIdToClear = remoteRun.runId
                        setTimeout(() => {
                            rt.inFlightTakeoverRunIds.delete(runIdToClear)
                            rt.pendingTakeoverAborts.delete(targetSessionId)
                        }, 3000)
                        rememberHostedRunId(rt, remoteRun.runId)
                        void getHostBridge()?.SessionAbortRun(targetSessionId)
                    }
                }
            }

            const actionResult = await queueSessionAction(
                targetSessionId,
                () => sendInternal(fixedPayload, opts),
            )
            return actionResult ?? null
        },
        [sendInternal, scopedSessionId],
    )

    const runPreparedChat = async (
        sessionId: string,
        session: Session,
        entries: ConversationEntry[],
        initialPromptRetry?: InitialPromptRetry,
        onRunFinish?: (succeeded: boolean) => void,
        allowedSubAgentSet?: ReadonlySet<string> | null,
    ): Promise<string | null> => {
        if (!service) return null
        const pendingUsers = pendingInitialPromptUsers(session, entries, initialPromptRetry)
        const pendingUser = pendingUsers?.[0]
        if (initialPromptRetry && !pendingUser) return null
        const isNewSession = Boolean(pendingUser)
        const rt = getRuntime(service)

        if (rt.runs.has(sessionId)) {
            const existing = rt.runs.get(sessionId)!
            abortFlightAndCleanup(rt, service, sessionId, existing)
        }

        const token = ++rt.flightToken
        const ac = new AbortController()
        rt.pendingPreflights.set(token, {
            token,
            abortController: ac,
            targetSessionId: sessionId,
        })
        emit(rt)

        const resumedRunTrigger = resolveResumedRunTrigger(entries)
        const preHookTurnVisibility = resolveResumedTurnVisibility(entries)

        let runPolicy: SessionRunPolicy | undefined
        if (HookProvider.hasBeforeSessionRunHooks()) {
            let policyOutcome: Awaited<ReturnType<typeof HookProvider.executeBeforeSessionRun>>
            try {
                policyOutcome = await HookProvider.executeBeforeSessionRun({
                    sessionId,
                    payload: {
                        session: {
                            id: session.id,
                            botId: session.botId ?? null,
                            scheduleId: session.scheduleId ?? null,
                            title: session.title,
                            modelId: session.modelId,
                            reasoningEffort: session.reasoningEffort,
                        },
                        trigger: resumedRunTrigger,
                        botId: session.botId ?? null,
                        ...(preHookTurnVisibility !== undefined
                            ? { turnVisibility: preHookTurnVisibility }
                            : {}),
                    },
                    signal: ac.signal,
                })
            } catch (policyError) {
                rt.pendingPreflights.delete(token)
                emit(rt)
                onRunFinish?.(false)
                throw policyError
            }
            if (!policyOutcome.continue || ac.signal.aborted || !rt.pendingPreflights.has(token) || rt.disposed) {
                const wasPendingRemoved = !rt.pendingPreflights.has(token)
                rt.pendingPreflights.delete(token)
                emit(rt)
                const aborted = ac.signal.aborted || wasPendingRemoved || rt.disposed
                const blockedMsg = policyOutcome.message ?? (aborted ? 'Aborted before session run' : 'Session run blocked by policy')
                if (policyOutcome.continue) {
                    try {
                        policyOutcome.sessionRunPolicy?.onRunFinish?.(false, blockedMsg, { aborted: true })
                    } catch {
                        // Isolate plugin rollback failure so outer completion callback still receives abort status
                    }
                }
                if (!aborted) {
                    useUiStore.getState().pushToast(blockedMsg)
                }
                onRunFinish?.(false)
                return null
            }
            runPolicy = policyOutcome.sessionRunPolicy
            if (runPolicy?.botId && session.botId !== runPolicy.botId) {
                useSessionStore.getState().upsertRemoteSession({
                    ...session,
                    botId: runPolicy.botId,
                    projectId: undefined,
                    branch: undefined,
                    workLocation: 'local',
                    worktreePath: undefined,
                    environmentId: null,
                })
            }
        }
        rt.pendingPreflights.delete(token)

        // Preserve the settings that started this session when recovering it.
        const baseSettings = resolveSettingsForSession(session)
        const settings = {
            ...baseSettings,
            ...(runPolicy?.modelId ? { modelId: runPolicy.modelId } : {}),
            ...(runPolicy?.reasoningEffort ? { reasoningLevel: runPolicy.reasoningEffort } : {}),
        }
        const isolateProjectContext =
            runPolicy?.clearProjectContext === true || Boolean(runPolicy?.botId) || Boolean(session.botId)
        const resumedTurnVisibility = resolveResumedTurnVisibility(
            entries,
            runPolicy?.turnVisibility,
        )
        const isSilentInternalTurn = resumedTurnVisibility === 'internal'
        const catalog = useModelCatalogStore.getState().models.slice()
        const capturedProjectId = isolateProjectContext ? null : (session.projectId ?? null)
        const capturedProjectPaths = isolateProjectContext
            ? []
            : resolveProjectPathsById(capturedProjectId)

        const combinedRunFinish = combineRunFinishCallbacks(
            onRunFinish ? (succeeded) => onRunFinish(succeeded) : undefined,
            runPolicy?.onRunFinish,
        )
        if (combinedRunFinish) {
            registerFlightFinishCallback(rt, token, combinedRunFinish)
        }
        const runId = createId()
        rememberHostedRunId(rt, runId)

        const flight: SessionRunFlight = {
            sessionId,
            runId,
            runStatus: 'connecting',
            abortController: ac,
            flightToken: token,
        }
        rt.runs.set(sessionId, flight)
        emit(rt)

        let streamStarted = false
        let parentPreparedLease: { config?: any; release: () => void } | undefined

        try {
            const prepResult = await prepareExecutionRun({
                service,
                sessionId,
                session,
                settings,
                catalog,
                workLocation: isolateProjectContext ? 'local' : session.workLocation,
                projectPaths: capturedProjectPaths,
                branch: isolateProjectContext ? null : session.branch,
                isNewSession,
                environmentId: isolateProjectContext ? null : session.environmentId,
                scheduleId: session.scheduleId ?? null,
                ...(runPolicy?.workingDirectory !== undefined ? { workingDirectory: runPolicy.workingDirectory } : {}),
                ...(runPolicy?.allowedToolNames !== undefined ? { allowedToolNames: runPolicy.allowedToolNames } : {}),
                ...(runPolicy?.customSystemPrompt !== undefined ? { customSystemPrompt: runPolicy.customSystemPrompt } : {}),
                ...(runPolicy?.appendSystemPrompt !== undefined ? { appendSystemPrompt: runPolicy.appendSystemPrompt } : {}),
                ...(runPolicy?.systemPromptRevision !== undefined ? { systemPromptRevision: runPolicy.systemPromptRevision } : {}),
                ...(typeof runPolicy?.expectedPromptRevision === 'number' ? { expectedPromptRevision: runPolicy.expectedPromptRevision } : {}),
                ...(runPolicy?.ignoreGlobalSystemFiles ? { ignoreGlobalSystemFiles: true } : {}),
                ...(runPolicy?.requestApproval !== undefined ? { requestApproval: runPolicy.requestApproval } : {}),
                ...(runPolicy?.retryDelaysMs !== undefined ? { retryDelaysMs: runPolicy.retryDelaysMs } : {}),
                ...(runPolicy?.retryOnAllErrors !== undefined ? { retryOnAllErrors: runPolicy.retryOnAllErrors } : {}),
                ...(runPolicy?.claimToken ? { claimToken: runPolicy.claimToken } : {}),
                ...(runPolicy?.subagentExecutionMode ? { subagentExecutionMode: runPolicy.subagentExecutionMode } : {}),
                ...(runPolicy?.ensureSubagentsEnabled ? { ensureSubagentsEnabled: true } : {}),
                ...(runPolicy?.subagentRoles !== undefined ? { subagentRoles: runPolicy.subagentRoles } : {}),
                signal: ac.signal,
                allowSetup: false,
            })
            if (!prepResult.ok || !prepResult.prepared) {
                throw new AgentPreflightError(
                    'invalid_worktree_policy',
                    'Git worktree setup is not ready',
                    'agent.preflight.invalid_worktree_policy',
                )
            }
            const prepared: PreparedAgentRun = prepResult.prepared
            // Retain ownership of the prepared generation snapshot continuously from prepare success
            // through detached async subagent resumption AND parent streamChat startup/completion so
            // an immediately exiting subagent can never drop the refcount to zero before streamChat starts.
            parentPreparedLease = service.prepareSubAgentResume?.(sessionId, prepared)

            if (
                rt.runs.get(sessionId)?.flightToken !== token ||
                ac.signal.aborted ||
                rt.disposed ||
                rt.deletedSessionIds.has(sessionId)
            ) {
                throw createAbortError()
            }

            // If detached async subagents were already dispatched (their spawn_agent tool_call
            // already has a toolResult, matched via normalized toolCallId) before the parent turn
            // crashed, resume them in the background under this prepared config alongside the parent turn.
            if (service.subAgents) {
                const detachedAsyncSubAgents = useSubAgentStore
                    .getState()
                    .agents.filter((a) => {
                        if (
                            a.parentSessionId !== sessionId ||
                            a.executionMode !== 'async' ||
                            a.startHookState === 'rejected' ||
                            (a.status !== 'running' && a.status !== 'queued') ||
                            (allowedSubAgentSet != null && !allowedSubAgentSet.has(a.id)) ||
                            service.subAgents?.isLive?.(a.id)
                        ) {
                            return false
                        }
                        const callState = subAgentParentCallState(a, entries)
                        return callState === 'fulfilled' || (!a.parentToolCallId && callState === 'unknown')
                    })
                for (const subAgent of detachedAsyncSubAgents) {
                    let childRaw: readonly ConversationEntry[]
                    try {
                        childRaw = await ensureSessionSnapshot(subAgent.sessionId, true)
                    } catch {
                        continue
                    }
                    if (
                        rt.runs.get(sessionId)?.flightToken !== token ||
                        ac.signal.aborted ||
                        rt.disposed ||
                        rt.deletedSessionIds.has(sessionId)
                    ) {
                        throw createAbortError()
                    }
                    const latestSubAgent = useSubAgentStore
                        .getState()
                        .agents.find((a) => a.id === subAgent.id)
                    if (
                        !latestSubAgent ||
                        latestSubAgent.startHookState === 'rejected' ||
                        (latestSubAgent.status !== 'running' && latestSubAgent.status !== 'queued') ||
                        service.subAgents?.isLive?.(latestSubAgent.id) ||
                        !isSubAgentUnfinished(latestSubAgent, childRaw)
                    ) {
                        continue
                    }
                    const childWithPause = applyTurnPauseDelta(childRaw)
                    const childEntries = cleanUnfinishedEntries(childWithPause)
                    if (
                        childEntries.length !== childRaw.length ||
                        childEntries.some((e, i) => e !== childRaw[i])
                    ) {
                        useMessageStore
                            .getState()
                            .replaceSessionEntries(latestSubAgent.sessionId, childEntries, {
                                historyMutation: 'truncate',
                            })
                        schedulePersist(true)
                    }
                    try {
                        await service.subAgents.resumeSubAgent(latestSubAgent.id, {
                            entries: childEntries,
                            background: true,
                            ...(parentPreparedLease?.config
                                ? { config: parentPreparedLease.config }
                                : {}),
                        })
                    } catch (e) {
                        console.error('Failed to resume detached async subagent alongside parent:', e)
                    }
                }
            }

            rt.skills = prepared.skills
            rt.prompts = prepared.prompts
            rt.lastDiagnostics = prepared.diagnostics.map((d) => d.message)
            emit(rt)

            const adapter = createAgentEventAdapter(useMessageStore)
            const boundSessionId = sessionId
            const boundRunId = runId
            const isBotResumeSession = Boolean(
                runPolicy?.botId ||
                    session.botId ||
                    useSessionStore.getState().sessions.find((s) => s.id === boundSessionId)?.botId,
            )
            const botReplyTracker =
                isBotResumeSession && !isSilentInternalTurn
                    ? createBotReplyBaselineTracker(boundSessionId)
                    : null
            streamStarted = true

            void getHostBridge()?.SessionBroadcastRunStatus(
                boundSessionId,
                'running',
                boundRunId,
                '',
            )

            void (async () => {
                let currentBroadcastStatus: AgentRunStatus = 'running'
                let runSucceeded = false
                let hasError = false
                let lastErrorMessage: string | undefined
                const isCurrentFlight = () => rt.runs.get(boundSessionId)?.flightToken === token &&
                    !rt.deletedSessionIds.has(boundSessionId)
                try {
                    for await (const event of service.streamChat({
                        prepared,
                        sessionId: boundSessionId,
                        runId: boundRunId,
                        entries: pendingUsers ? pendingUsers.map(withoutPendingPrompt) : entries,
                        isNewSession,
                        ...(resumedTurnVisibility ? { turnVisibility: resumedTurnVisibility } : {}),
                        ...(isBotResumeSession
                            ? { compactionVisibility: 'internal' as const }
                            : {}),
                        signal: ac.signal,
                        onSystemPromptBuildChange: reportSystemPromptBuild(rt, boundSessionId, boundRunId, token),
                        getRuntimeSettings: createRuntimeSettingsResolver(boundSessionId),
                        consumeSteerEntries: () => {
                            const steers = rt.pendingSteers.get(boundSessionId)
                            if (steers && steers.length > 0) {
                                rt.pendingSteers.delete(boundSessionId)
                                const now = Date.now()
                                const consumed = steers.map((steer, idx) => {
                                    const cbs = rt.pendingSteerCallbacks.get(steer.id)
                                    if (cbs) {
                                        rt.pendingSteerCallbacks.delete(steer.id)
                                        for (const cb of cbs) {
                                            registerFlightFinishCallback(rt, token, cb)
                                        }
                                    }
                                    rt.pendingSteerItems.delete(steer.id)
                                    const entry: UserEntry = {
                                        ...steer,
                                        pendingStatus: undefined,
                                        createdAt: now + idx,
                                    }
                                    useMessageStore.getState().replaceEntry(entry)
                                    return entry
                                })
                                emit(rt)
                                return consumed
                            }
                            return undefined
                        },
                        consumeSteerEntry: () => {
                            const steers = rt.pendingSteers.get(boundSessionId)
                            if (steers && steers.length > 0) {
                                const steer = steers.shift()!
                                if (steers.length === 0) {
                                    rt.pendingSteers.delete(boundSessionId)
                                }
                                const cbs = rt.pendingSteerCallbacks.get(steer.id)
                                if (cbs) {
                                    rt.pendingSteerCallbacks.delete(steer.id)
                                    for (const cb of cbs) {
                                        registerFlightFinishCallback(rt, token, cb)
                                    }
                                }
                                rt.pendingSteerItems.delete(steer.id)
                                const consumed: UserEntry = {
                                    ...steer,
                                    pendingStatus: undefined,
                                    createdAt: Date.now(),
                                }
                                useMessageStore.getState().replaceEntry(consumed)
                                emit(rt)
                                return consumed
                            }
                            return undefined
                        },
                    })) {
                        if (event.type === 'error') {
                            hasError = true
                            lastErrorMessage = event.message
                        }
                        if (!isCurrentFlight()) break
                        if (pendingUser && event.type === 'agent-start') clearPendingInitialPrompt(pendingUser)
                        const publishing = broadcastStreamEvent(
                            boundSessionId, boundRunId, prepareStreamEventForBroadcast(event), isCurrentFlight,
                        )
                        const applyResult = adapter.apply(event)
                        botReplyTracker?.refreshIfViewing()
                        scheduleFromUrgency(applyResult.urgency)
                        if (publishing) {
                            flight.terminal = { delivery: publishing, succeeded: !hasError, errorMessage: lastErrorMessage }
                        }
                        const nextBroadcastStatus = mapEventToBroadcastStatus(event, currentBroadcastStatus)
                        if (nextBroadcastStatus && nextBroadcastStatus !== currentBroadcastStatus) {
                            currentBroadcastStatus = nextBroadcastStatus
                            void getHostBridge()?.SessionBroadcastRunStatus(
                                boundSessionId,
                                nextBroadcastStatus,
                                boundRunId,
                                '',
                            )
                        }
                        const currentFlight = rt.runs.get(boundSessionId)
                        if (currentFlight && currentFlight.flightToken === token) {
                            currentFlight.runStatus = mapRunStatus(event, currentFlight.runStatus)
                            emit(rt)
                        }
                    }
                    if (!hasError && rt.runs.get(boundSessionId)?.flightToken === token) {
                        runSucceeded = true
                    }
                } catch (error) {
                    hasError = true
                    runSucceeded = false
                    if (
                        ac.signal.aborted ||
                        isAbortError(error) ||
                        (error instanceof AgentPreflightError && error.code === 'aborted')
                    ) {
                        // silent abort
                    } else if (!rt.deletedSessionIds.has(boundSessionId)) {
                        const message =
                            error instanceof AgentPreflightError
                                ? String(i18n.t(error.i18nKey, { defaultValue: error.message }))
                                : error instanceof Error
                                  ? error.message
                                  : String(error ?? 'stream error')
                        lastErrorMessage = message
                        if (!isSilentInternalTurn) {
                            const failure: Extract<AgentRunEvent, { type: 'error' }> = {
                                type: 'error',
                                runId: boundRunId,
                                sessionId: boundSessionId,
                                message,
                                ...preflightDetails(error, isNewSession),
                            }
                            adapter.apply(failure)
                            if (isEnhancementFailure(failure.preflightCode)) {
                                recordEnhancementFailure(failure)
                            }
                            void getHostBridge()?.SessionBroadcastStreamEvent(
                                boundSessionId,
                                boundRunId,
                                failure,
                            )
                            schedulePersist(true)
                            if (boundSessionId !== useSessionStore.getState().currentSessionId && typeof window !== 'undefined' && getHashRoutePathname() !== `/chat/${boundSessionId}`) {
                                useSessionStore.getState().markUnread(boundSessionId, 'error')
                                if (isBotResumeSession) {
                                    syncBotSessionUnreadMeta(boundSessionId, 'error')
                                }
                            }
                            const errorToast =
                                error instanceof AgentPreflightError
                                    ? message
                                    : message
                                      ? `${i18n.t('composer.sendFailed', { defaultValue: 'Send failed' })}: ${message}`
                                      : i18n.t('composer.sendFailed', { defaultValue: 'Send failed' })
                            useUiStore.getState().pushToast(errorToast)
                        } else {
                            appendSilentInternalErrorEntryIfNeeded(
                                boundSessionId,
                                message,
                                settings.modelId,
                                preflightDetails(error, isNewSession).initialPromptFailure,
                            )
                            schedulePersist(true)
                        }
                    }
                } finally {
                    parentPreparedLease?.release()
                    const isDeleted = rt.deletedSessionIds.has(boundSessionId)
                    if (!isDeleted && boundSessionId && boundRunId && adapter.getActiveRunId(boundSessionId) === boundRunId) {
                        if (ac.signal.aborted) {
                            adapter.apply({
                                type: 'aborted',
                                sessionId: boundSessionId,
                                runId: boundRunId,
                            })
                        }
                        adapter.apply({
                            type: 'agent-end',
                            sessionId: boundSessionId,
                            runId: boundRunId,
                        })
                    }
                    botReplyTracker?.dispose()
                    if (!isSilentInternalTurn && !isDeleted && boundSessionId !== useSessionStore.getState().currentSessionId && typeof window !== 'undefined' && getHashRoutePathname() !== `/chat/${boundSessionId}`) {
                        const session = useSessionStore.getState().sessions.find((s) => s.id === boundSessionId)
                        const isBotTarget = isBotResumeSession || Boolean(session?.botId)
                        const hasNewBotDialogContent =
                            !isBotTarget ||
                            (botReplyTracker
                                ? botReplyTracker.hasUnreadReply(
                                      useMessageStore.getState().getEntriesSnapshot(boundSessionId),
                                  )
                                : hasNewVisibleBotReply(
                                      new Map(),
                                      useMessageStore.getState().getEntriesSnapshot(boundSessionId),
                                  ))
                        if (session && hasNewBotDialogContent) {
                            if (isBotTarget && hasError) {
                                useSessionStore.getState().markUnread(boundSessionId, 'error')
                                syncBotSessionUnreadMeta(boundSessionId, 'error')
                            } else if (session.unread !== 'error') {
                                useSessionStore.getState().markUnread(boundSessionId, true)
                                if (isBotTarget) {
                                    syncBotSessionUnreadMeta(boundSessionId, true)
                                }
                            }
                        }
                    }
                    // Drain the generator (and release its service token) before waiting for the mirror.
                    if (flight.terminal) {
                        await abortable(flight.terminal.delivery, ac.signal).catch(() => {})
                    }
                    if (isCurrentFlight()) {
                        void getHostBridge()?.SessionBroadcastRunStatus(boundSessionId, 'idle', boundRunId, '')
                    }
                    if (!isSilentInternalTurn && !isDeleted && !ac.signal.aborted && runSucceeded && boundSessionId) {
                        const session = useSessionStore.getState().sessions.find((s) => s.id === boundSessionId)
                        const title = session?.title || ''
                        void getHostBridge()?.NotificationTaskCompleted?.({
                            sessionId: boundSessionId,
                            sessionTitle: title,
                        })
                    }
                    const isOwnerFlight = rt.runs.get(boundSessionId)?.flightToken === token
                    if (isOwnerFlight) {
                        const unconsumedSteers = rt.pendingSteers.get(boundSessionId)
                        if (unconsumedSteers && unconsumedSteers.length > 0) {
                            rt.pendingSteers.delete(boundSessionId)
                            let queue = rt.sessionQueues.get(boundSessionId)
                            if (!queue) {
                                queue = []
                                rt.sessionQueues.set(boundSessionId, queue)
                            }
                            for (const steer of unconsumedSteers) {
                                const item = rt.pendingSteerItems.get(steer.id)
                                const cbs = rt.pendingSteerCallbacks.get(steer.id)
                                rt.pendingSteerItems.delete(steer.id)
                                rt.pendingSteerCallbacks.delete(steer.id)
                                const queuedEntry = markSteerQueued(steer)
                                const combinedCb = cbs && cbs.length > 0
                                    ? (succeeded: boolean) => {
                                          for (const cb of cbs) {
                                              try {
                                                  cb(succeeded)
                                              } catch (err) {
                                                  console.error('[AgentStream] Error in transferred steer callback:', err)
                                              }
                                          }
                                      }
                                    : undefined

                                queue.push(item ? {
                                    ...item,
                                    entry: queuedEntry,
                                    payload: {
                                        ...item.payload,
                                        onRunFinish: combinedCb,
                                    },
                                } : {
                                    entry: queuedEntry,
                                    payload: {
                                        text: joinUserEntryText(queuedEntry),
                                        images: extractUserEntryImages(queuedEntry),
                                        sessionId: boundSessionId,
                                        onRunFinish: combinedCb,
                                    },
                                })
                                broadcastFollowUpPending(queuedEntry, boundRunId)
                            }
                            schedulePersist(true)
                        }
                    }
                    const ownerFlight = rt.runs.get(boundSessionId)
                    const isOwnerFlightToRelease = Boolean(ownerFlight && ownerFlight.flightToken === token)
                    if (isOwnerFlightToRelease) {
                        rt.runs.delete(boundSessionId)
                        emit(rt)
                    }
                    const succeeded = !ac.signal.aborted && !hasError && runSucceeded
                    const finishPromise = flushFlightFinishCallbacks(rt, token, succeeded, lastErrorMessage, {
                        aborted: ac.signal.aborted,
                    })
                    if (finishPromise && boundSessionId) {
                        void queueSessionAction(boundSessionId, async () => {
                            await finishPromise
                        })
                    }
                    if (isOwnerFlightToRelease && !ac.signal.aborted) {
                        processNextQueuedMessage(rt, boundSessionId)
                        if (rt.pendingSubAgentCallbacks.get(boundSessionId)?.length) {
                            flushPendingSubAgentCallbacks(rt, boundSessionId)
                        }
                    }
                }
            })()

            return sessionId
        } catch (error) {
            if (!streamStarted) {
                parentPreparedLease?.release()
            }
            const isDeleted = rt.deletedSessionIds.has(sessionId)
            const aborted =
                ac.signal.aborted ||
                isAbortError(error) ||
                (error instanceof AgentPreflightError && error.code === 'aborted')
            const resumeErrMsg =
                error instanceof Error ? error.message : String(error ?? 'Resume failed')
            const resumeFinishPromise = flushFlightFinishCallbacks(rt, token, false, resumeErrMsg, { aborted })
            if (resumeFinishPromise) {
                await resumeFinishPromise
            }
            void getHostBridge()?.SessionBroadcastRunStatus(
                sessionId,
                'idle',
                '',
                '',
            )
            if (!isDeleted && !aborted && !isSilentInternalTurn) {
                const message =
                    error instanceof AgentPreflightError
                        ? String(i18n.t(error.i18nKey, { defaultValue: error.message }))
                        : error instanceof Error
                          ? error.message
                          : String(error ?? 'Resume failed')
                const failure: Extract<AgentRunEvent, { type: 'error' }> = {
                    type: 'error',
                    sessionId,
                    runId,
                    message,
                    ...preflightDetails(error, isNewSession),
                }
                createAgentEventAdapter(useMessageStore).apply(failure)
                if (isEnhancementFailure(failure.preflightCode)) {
                    recordEnhancementFailure(failure)
                }
                void getHostBridge()?.SessionBroadcastStreamEvent(
                    sessionId,
                    runId,
                    failure,
                )
                schedulePersist(true)
                toastPreflight(error)
            }
            throw error
        } finally {
            if (!streamStarted) {
                releaseFlight(rt, sessionId, token, true)
            }
        }
    }

function isInternalPreparationNoticeEntry(entry: ConversationEntry): boolean {
    if (entry.kind !== 'user' || entry.visibility !== 'internal') return false
    if (!Array.isArray(entry.content) || entry.content.length !== 1) return false
    const first = entry.content[0]
    return first?.type === 'text' && typeof first.text === 'string' && first.text.trimStart().startsWith('[System notice]')
}

function resolveResumedRunTrigger(
    entries: readonly ConversationEntry[],
): 'subagent-callback' | 'resume' {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (!entry || entry.kind !== 'user') continue
        if (isInternalPreparationNoticeEntry(entry)) continue
        if (entry.runTrigger === 'subagent-callback') {
            return 'subagent-callback'
        }
        if (entry.runTrigger) {
            return 'resume'
        }
        if (entry.visibility === 'internal') {
            const text = joinUserEntryText(entry)
            if (text.startsWith(SUBAGENT_CALLBACK_PREFIX)) {
                return 'subagent-callback'
            }
        }
        return 'resume'
    }
    return 'resume'
}

function resolveResumedTurnVisibility(
    entries: readonly ConversationEntry[],
    fallbackVisibility?: EntryVisibility,
): EntryVisibility | undefined {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (!entry || entry.kind !== 'user') continue
        if (isInternalPreparationNoticeEntry(entry)) continue
        if (entry.turnVisibility === 'visible' || entry.turnVisibility === 'internal') {
            return entry.turnVisibility
        }
        if (entry.visibility === 'internal') {
            // Legacy fallback for callback entries persisted before UserEntry.turnVisibility existed.
            const text = joinUserEntryText(entry)
            if (text.startsWith(SUBAGENT_CALLBACK_PREFIX) && text.includes('Origin: user_request')) {
                return 'visible'
            }
            return 'internal'
        }
        if (entry.visibility === 'visible') {
            return 'visible'
        }
        return fallbackVisibility
    }
    return fallbackVisibility
}

function applyTurnPauseDelta(entries: readonly ConversationEntry[]): ConversationEntry[] {
    if (!entries || entries.length === 0) return []

    let lastUserIndex = -1
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.kind === 'user') {
            lastUserIndex = i
            break
        }
    }

    const targetIndex = lastUserIndex >= 0 ? lastUserIndex : 0
    const targetEntry = entries[targetIndex]
    if (!targetEntry) return entries.slice()

    const trailingEntries = entries.slice(targetIndex)
    let stoppedAt: number | undefined
    for (const entry of trailingEntries) {
        if (!entry) continue
        if (typeof (entry as any).completedAt === 'number' && Number.isFinite((entry as any).completedAt)) {
            const c = (entry as any).completedAt as number
            stoppedAt = stoppedAt === undefined ? c : Math.max(stoppedAt, c)
        }
        if (typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)) {
            stoppedAt = stoppedAt === undefined ? entry.createdAt : Math.max(stoppedAt, entry.createdAt)
        }
    }

    if (typeof stoppedAt !== 'number' || !Number.isFinite(stoppedAt)) {
        return entries.slice()
    }

    const now = Date.now()
    const pauseDelta = Math.max(0, now - stoppedAt)
    if (pauseDelta <= 0) {
        return entries.slice()
    }

    const currentPaused =
        typeof targetEntry.pausedMs === 'number' && Number.isFinite(targetEntry.pausedMs) && targetEntry.pausedMs > 0
            ? targetEntry.pausedMs
            : 0

    const updatedTarget: ConversationEntry = {
        ...targetEntry,
        pausedMs: currentPaused + pauseDelta,
    }

    const result = entries.slice()
    result[targetIndex] = updatedTarget
    return result
}

    const resumeSession = useCallback(
        async (
            targetSessionId?: string,
            onRunFinishOrOptions?:
                | ((succeeded: boolean) => void)
                | {
                      onRunFinish?: (succeeded: boolean) => void
                      allowedSubAgentIds?: readonly string[]
                  },
            initialPromptRetry?: InitialPromptRetry,
        ): Promise<string | null> => {
            const onRunFinish =
                typeof onRunFinishOrOptions === 'function'
                    ? onRunFinishOrOptions
                    : onRunFinishOrOptions?.onRunFinish
            const allowedSubAgentIds =
                typeof onRunFinishOrOptions === 'object' && onRunFinishOrOptions !== null
                    ? onRunFinishOrOptions.allowedSubAgentIds
                    : undefined
            const allowedSubAgentSet =
                allowedSubAgentIds !== undefined ? new Set(allowedSubAgentIds) : null
            if (!service) return null
            const rt = getRuntime(service)
            if (rt.disposed) return null

            const sessionState = useSessionStore.getState()
            const sessionId =
                targetSessionId ||
                (scopedSessionId !== undefined
                    ? scopedSessionId
                    : sessionState.currentSessionId)
            if (!sessionId) return null
            if (rt.runs.has(sessionId) || rt.inFlightResumes.has(sessionId)) return null

            const session = sessionState.sessions.find((s) => s.id === sessionId)
            if (!session) return null

            if (isBrowserEnvironment() && !getHostBridge()?.SessionDelegateRun) {
                onRunFinish?.(false)
                return null
            }

            rt.inFlightResumes.add(sessionId)
            emit(rt)

            try {
                const startEpoch = getSessionActionEpoch(sessionId)
                const isResumeCancelled = () =>
                    rt.disposed ||
                    rt.deletedSessionIds.has(sessionId) ||
                    !rt.inFlightResumes.has(sessionId) ||
                    !isEpochValid(sessionId, startEpoch) ||
                    rt.runs.has(sessionId) ||
                    (isBrowserEnvironment() && isRemoteSessionRunActive(sessionId)) ||
                    !useSessionStore.getState().sessions.some((s) => s.id === sessionId)

                await ensureSessionSnapshot(sessionId)
                if (isResumeCancelled()) return null
                const rawEntries = useMessageStore.getState().getEntriesSnapshot(sessionId)
                if (initialPromptRetry && !pendingInitialPromptUsers(session, rawEntries, initialPromptRetry)) return null
                const candidateSubAgents = useSubAgentStore.getState().agents.filter(
                    (a) =>
                        a.parentSessionId === sessionId &&
                        !service.subAgents?.isLive?.(a.id) &&
                        (allowedSubAgentSet === null || allowedSubAgentSet.has(a.id)) &&
                        (allowedSubAgentSet !== null || a.executionMode === 'async'
                            ? (a.status === 'running' || a.status === 'queued')
                            : (a.status === 'running' || a.status === 'queued' || a.status === 'aborted')),
                )

                if (!isSessionResumable(rawEntries) && candidateSubAgents.length === 0) {
                    return null
                }

                const entriesWithPause = applyTurnPauseDelta(rawEntries)
                const pendingUsers = pendingInitialPromptUsers(session, entriesWithPause)
                if (pendingUsers && hasLiveFollowUp(rt, sessionId)) return null
                const entries = pendingUsers ?? cleanUnfinishedEntries(entriesWithPause)
                if (entries.length !== rawEntries.length || entries.some((e, i) => e !== rawEntries[i])) {
                    useMessageStore.getState().replaceSessionEntries(sessionId, entries, { historyMutation: 'truncate' })
                    schedulePersist(true)
                }

                // Strictly load and re-verify child subagents before dispatching resume:
                // skip unreadable or already-completed running/queued children (while preserving
                // manual resume semantics for aborted sync subagents).
                const unfinishedSubAgents: SubAgentRecord[] = []
                for (const subAgent of candidateSubAgents) {
                    let childRaw: readonly ConversationEntry[]
                    try {
                        childRaw = await ensureSessionSnapshot(subAgent.sessionId, true)
                    } catch {
                        continue
                    }
                    if (isResumeCancelled()) return null
                    if (
                        (allowedSubAgentSet !== null ||
                            subAgent.executionMode === 'async' ||
                            subAgent.status === 'running' ||
                            subAgent.status === 'queued') &&
                        (subAgent.startHookState === 'rejected' ||
                            !isSubAgentUnfinished(subAgent, childRaw))
                    ) {
                        continue
                    }
                    const childWithPause = applyTurnPauseDelta(childRaw)
                    const childEntries = cleanUnfinishedEntries(childWithPause)
                    if (childEntries.length !== childRaw.length || childEntries.some((e, i) => e !== childRaw[i])) {
                        useMessageStore.getState().replaceSessionEntries(subAgent.sessionId, childEntries, { historyMutation: 'truncate' })
                        schedulePersist(true)
                    }
                    unfinishedSubAgents.push(subAgent)
                }
                if (isResumeCancelled()) return null
                if (!isSessionResumable(rawEntries) && unfinishedSubAgents.length === 0) {
                    return null
                }

                const refreshedEntries = useMessageStore.getState().getEntriesSnapshot(sessionId)
                const cleanedRefreshed = cleanUnfinishedEntries(refreshedEntries)
                if (cleanedRefreshed.length !== refreshedEntries.length || cleanedRefreshed.some((e, i) => e !== refreshedEntries[i])) {
                    useMessageStore.getState().replaceSessionEntries(sessionId, cleanedRefreshed, { historyMutation: 'truncate' })
                    schedulePersist(true)
                }

                if (isBrowserEnvironment()) {
                    const bridge = getHostBridge()
                    if (!bridge?.SessionDelegateRun) {
                        onRunFinish?.(false)
                        return null
                    }
                    try {
                        await flushPendingPersistence()
                    } catch (error) {
                        onRunFinish?.(false)
                        throw error
                    }
                    if (isResumeCancelled()) {
                        onRunFinish?.(false)
                        return null
                    }
                    const optimisticRunId = `delegated-resume-${Date.now()}`
                    useSessionRunStore.getState().setRun(sessionId, {
                        sessionId,
                        status: 'running',
                        runId: optimisticRunId,
                        clientId: 'browser-local',
                        updatedAt: Date.now(),
                    })
                    try {
                        await bridge.SessionDelegateRun({
                            requestId: createId(),
                            sessionId,
                            text: '',
                            action: 'resume',
                        })
                    } catch (error) {
                        const current = useSessionRunStore.getState().activeRuns[sessionId]
                        if (current?.runId === optimisticRunId) {
                            useSessionRunStore.getState().clearRun(sessionId)
                        }
                        onRunFinish?.(false)
                        throw error
                    }
                    return sessionId
                }

                // The host binds before lazy SQLite hydration, so refresh it immediately
                // before replaying a pending spawn call or resuming a child directly.
                hydrateSubAgentHost(service)

                if (!isSessionResumable(cleanedRefreshed)) {
                    // If parent session is not unfinished, resume any unfinished subagents under prepared host
                    const ac = new AbortController()
                    let resumePolicy: SessionRunPolicy | undefined
                    if (HookProvider.hasBeforeSessionRunHooks()) {
                        let policyOutcome: Awaited<ReturnType<typeof HookProvider.executeBeforeSessionRun>>
                        try {
                            policyOutcome = await HookProvider.executeBeforeSessionRun({
                                sessionId: session.id,
                                payload: {
                                    session: {
                                        id: session.id,
                                        botId: session.botId ?? null,
                                        scheduleId: session.scheduleId ?? null,
                                        title: session.title,
                                        modelId: session.modelId,
                                        reasoningEffort: session.reasoningEffort,
                                    },
                                    trigger: 'resume-subagents',
                                    readOnlyPolicy: true,
                                    botId: session.botId ?? null,
                                },
                                signal: ac.signal,
                            })
                        } catch {
                            onRunFinish?.(false)
                            return null
                        }
                        if (!policyOutcome.continue || isResumeCancelled()) {
                            void Promise.resolve(
                                policyOutcome.sessionRunPolicy?.onRunFinish?.(false, policyOutcome.message ?? 'Blocked', { aborted: true }),
                            ).catch(() => {})
                            onRunFinish?.(false)
                            return null
                        }
                        resumePolicy = policyOutcome.sessionRunPolicy
                    }
                    const isolateProjectContext =
                        resumePolicy?.clearProjectContext === true || Boolean(resumePolicy?.botId) || Boolean(session.botId)
                    const effectiveSessionForResume =
                        resumePolicy?.modelId || resumePolicy?.reasoningEffort
                            ? {
                                  ...session,
                                  ...(resumePolicy.modelId ? { modelId: resumePolicy.modelId } : {}),
                                  ...(resumePolicy.reasoningEffort !== undefined
                                      ? { reasoningEffort: resumePolicy.reasoningEffort }
                                      : {}),
                              }
                            : session
                    const settings = resolveSettingsForSession(effectiveSessionForResume)
                    const catalog = useModelCatalogStore.getState().models.slice()
                    const capturedProjectId = isolateProjectContext ? null : (session.projectId ?? null)
                    const capturedProjectPaths = isolateProjectContext ? [] : resolveProjectPathsById(capturedProjectId)
                    let policySettled = false
                    const settleResumePolicy = (
                        succeeded: boolean,
                        errorMessage?: string,
                        meta?: SessionRunFinishMeta,
                    ) => {
                        if (policySettled) return
                        policySettled = true
                        void Promise.resolve(
                            resumePolicy?.onRunFinish?.(succeeded, errorMessage, meta),
                        ).catch(() => {})
                    }
                    let prepResult: PrepareExecutionRunResult
                    try {
                        prepResult = await prepareExecutionRun({
                            service,
                            sessionId: session.id,
                            session: effectiveSessionForResume,
                            settings,
                            catalog,
                            workLocation: isolateProjectContext ? 'local' : session.workLocation,
                            projectPaths: capturedProjectPaths,
                            branch: isolateProjectContext ? null : session.branch,
                            environmentId: isolateProjectContext ? null : session.environmentId,
                            scheduleId: session.scheduleId ?? null,
                            ...(resumePolicy?.workingDirectory !== undefined ? { workingDirectory: resumePolicy.workingDirectory } : {}),
                            ...(resumePolicy?.allowedToolNames !== undefined ? { allowedToolNames: resumePolicy.allowedToolNames } : {}),
                            ...(resumePolicy?.customSystemPrompt !== undefined ? { customSystemPrompt: resumePolicy.customSystemPrompt } : {}),
                            ...(resumePolicy?.appendSystemPrompt !== undefined ? { appendSystemPrompt: resumePolicy.appendSystemPrompt } : {}),
                            ...(resumePolicy?.ignoreGlobalSystemFiles ? { ignoreGlobalSystemFiles: true } : {}),
                            ...(resumePolicy?.requestApproval !== undefined ? { requestApproval: resumePolicy.requestApproval } : {}),
                            ...(resumePolicy?.subagentExecutionMode ? { subagentExecutionMode: resumePolicy.subagentExecutionMode } : {}),
                            ...(resumePolicy?.ensureSubagentsEnabled ? { ensureSubagentsEnabled: true } : {}),
                            ...(resumePolicy?.subagentRoles !== undefined ? { subagentRoles: resumePolicy.subagentRoles } : {}),
                            signal: ac.signal,
                            allowSetup: false,
                            resumeSubAgentsOnly: true,
                        })
                    } catch (error) {
                        const aborted =
                            ac.signal.aborted ||
                            isAbortError(error) ||
                            (error instanceof AgentPreflightError && error.code === 'aborted')
                        const errMsg = error instanceof Error ? error.message : String(error ?? 'Prepare failed')
                        settleResumePolicy(false, errMsg, { aborted })
                        if (!isResumeCancelled() && !aborted) {
                            if (error instanceof AgentPreflightError && isEnhancementFailure(error.code)) {
                                const failureRunId = createId()
                                rememberHostedRunId(rt, failureRunId)
                                const failure: Extract<AgentRunEvent, { type: 'error' }> = {
                                    type: 'error',
                                    sessionId,
                                    runId: failureRunId,
                                    message: String(i18n.t(error.i18nKey, { defaultValue: error.message })),
                                    preflightCode: error.code,
                                }
                                createAgentEventAdapter(useMessageStore).apply(failure)
                                recordEnhancementFailure(failure)
                                void getHostBridge()?.SessionBroadcastStreamEvent(
                                    sessionId,
                                    failureRunId,
                                    failure,
                                )
                                schedulePersist(true)
                            }
                            toastPreflight(error)
                        }
                        onRunFinish?.(false)
                        return null
                    }
                    // Take ownership of the prepared generation snapshot IMMEDIATELY before any cancel check
                    // so cancellation/early return always disposes the snapshot with zero lease leaks.
                    const resumeLease = prepResult.prepared
                        ? service.prepareSubAgentResume?.(session.id, prepResult.prepared)
                        : undefined
                    let anySubAgentFailed = false
                    let cancelledDuringResume = false
                    try {
                        if (!prepResult.ok || !prepResult.prepared || isResumeCancelled()) {
                            cancelledDuringResume = true
                            return null
                        }
                        const asyncToResume = unfinishedSubAgents.filter(
                            (subAgent) =>
                                subAgent.executionMode === 'async' ||
                                resumePolicy?.subagentExecutionMode === 'async',
                        )
                        const syncToResume = unfinishedSubAgents.filter(
                            (subAgent) =>
                                subAgent.executionMode !== 'async' &&
                                resumePolicy?.subagentExecutionMode !== 'async',
                        )
                        const resolveFreshResumableSubAgent = (
                            candidate: SubAgentRecord,
                        ): { record: SubAgentRecord; entries: readonly ConversationEntry[] } | null => {
                            const latest = useSubAgentStore
                                .getState()
                                .agents.find((a) => a.id === candidate.id)
                            if (!latest || service.subAgents?.isLive?.(latest.id)) {
                                return null
                            }
                            if (latest.startHookState === 'rejected') {
                                return null
                            }
                            const isManualAbortedSync =
                                allowedSubAgentSet === null &&
                                candidate.executionMode !== 'async' &&
                                candidate.status === 'aborted' &&
                                latest.executionMode !== 'async' &&
                                latest.status === 'aborted'
                            if (
                                !isManualAbortedSync &&
                                latest.status !== 'running' &&
                                latest.status !== 'queued'
                            ) {
                                return null
                            }
                            const childEntries = useMessageStore
                                .getState()
                                .getEntriesSnapshot(latest.sessionId)
                            if (
                                !isManualAbortedSync &&
                                !isSubAgentUnfinished(latest, childEntries)
                            ) {
                                return null
                            }
                            return { record: latest, entries: childEntries }
                        }
                        // Launch all detached async subagents first so each retains its own config & snapshot before returning.
                        for (const subAgent of asyncToResume) {
                            if (isResumeCancelled()) {
                                cancelledDuringResume = true
                                return null
                            }
                            const fresh = resolveFreshResumableSubAgent(subAgent)
                            if (!fresh) continue
                            if (service.subAgents) {
                                try {
                                    const subRes = await service.subAgents.resumeSubAgent(fresh.record.id, {
                                        entries: fresh.entries,
                                        background: true,
                                        ...(resumeLease?.config ? { config: resumeLease.config } : {}),
                                    })
                                    if (subRes?.isError) {
                                        anySubAgentFailed = true
                                    }
                                } catch (e) {
                                    anySubAgentFailed = true
                                    console.error('Failed to resume async subagent:', e)
                                }
                            }
                        }
                        for (const subAgent of syncToResume) {
                            if (isResumeCancelled()) {
                                cancelledDuringResume = true
                                return null
                            }
                            const fresh = resolveFreshResumableSubAgent(subAgent)
                            if (!fresh) continue
                            if (service.subAgents) {
                                try {
                                    const subRes = await service.subAgents.resumeSubAgent(fresh.record.id, {
                                        signal: ac.signal,
                                        entries: fresh.entries,
                                        ...(resumeLease?.config ? { config: resumeLease.config } : {}),
                                    })
                                    if (subRes?.isError) {
                                        anySubAgentFailed = true
                                    }
                                } catch (e) {
                                    anySubAgentFailed = true
                                    console.error('Failed to resume subagent:', e)
                                }
                            }
                        }
                    } finally {
                        resumeLease?.release()
                        if (cancelledDuringResume) {
                            settleResumePolicy(false, 'Resume cancelled or preflight failed', { aborted: true })
                            onRunFinish?.(false)
                        }
                    }
                    settleResumePolicy(!anySubAgentFailed, undefined, { aborted: false })
                    onRunFinish?.(!anySubAgentFailed)
                    return sessionId
                }

                return await runPreparedChat(
                    sessionId,
                    session,
                    cleanedRefreshed,
                    initialPromptRetry,
                    onRunFinish,
                    allowedSubAgentSet,
                )
            } finally {
                if (rt.inFlightResumes.delete(sessionId)) {
                    emit(rt)
                }
            }
        },
        [service, scopedSessionId],
    )

    const retrySession = useCallback(
        async (
            targetSessionId?: string,
            targetMessageId?: string,
        ): Promise<string | null> => {
            if (!service) return null
            const rt = getRuntime(service)
            if (rt.disposed) return null

            const sessionState = useSessionStore.getState()
            const sessionId =
                targetSessionId ||
                (scopedSessionId !== undefined
                    ? scopedSessionId
                    : sessionState.currentSessionId)
            if (!sessionId) return null
            if (rt.runs.has(sessionId)) return null

            const session = sessionState.sessions.find((s) => s.id === sessionId)
            if (!session) return null

            if (isBrowserEnvironment() && !getHostBridge()?.SessionDelegateRun) {
                return null
            }

            const startEpoch = getSessionActionEpoch(sessionId)
            const isRetryCancelled = () =>
                rt.disposed ||
                rt.deletedSessionIds.has(sessionId) ||
                !isEpochValid(sessionId, startEpoch) ||
                rt.runs.has(sessionId) ||
                (isBrowserEnvironment() && isRemoteSessionRunActive(sessionId)) ||
                !useSessionStore.getState().sessions.some((s) => s.id === sessionId)

            await ensureSessionSnapshot(sessionId)
            if (isRetryCancelled()) return null
            const rawEntries = useMessageStore.getState().getEntriesSnapshot(sessionId)
            if (rawEntries.length === 0) return null

            // Find the last user entry index in rawEntries
            let lastUserIndex = -1
            for (let i = rawEntries.length - 1; i >= 0; i -= 1) {
                if (rawEntries[i]?.kind === 'user') {
                    lastUserIndex = i
                    break
                }
            }

            let cutEntries: ConversationEntry[]
            if (targetMessageId) {
                const targetIndex = rawEntries.findIndex(
                    (e) => e.id === targetMessageId,
                )
                // If target message belongs to an older turn (before the last user message),
                // cut back to that target point. Otherwise, keep the full turn's progress.
                if (targetIndex >= 0 && lastUserIndex >= 0 && targetIndex < lastUserIndex) {
                    cutEntries = rawEntries.slice(0, targetIndex + 1)
                } else {
                    cutEntries = rawEntries.slice()
                }
            } else {
                cutEntries = rawEntries.slice()
            }

            const pendingUsers = pendingInitialPromptUsers(session, cutEntries)
            if (pendingUsers && hasLiveFollowUp(rt, sessionId)) return null
            const cleanedEntries = pendingUsers ?? cleanUnfinishedEntries(cutEntries)
            if (cleanedEntries.length === 0) return null

            let lastUserIdx = -1
            for (let i = cleanedEntries.length - 1; i >= 0; i -= 1) {
                if (cleanedEntries[i]?.kind === 'user') {
                    lastUserIdx = i
                    break
                }
            }
            const refreshedEntries = cleanedEntries.map((entry, idx) => {
                if (idx === lastUserIdx && entry.kind === 'user') {
                    const copy: UserEntry = { ...entry, createdAt: Date.now() }
                    delete copy.pausedMs
                    if (!pendingUsers) delete copy.pendingInitialPrompt
                    return copy
                }
                return entry
            })

            useMessageStore
                .getState()
                .replaceSessionEntries(sessionId, refreshedEntries, { historyMutation: 'truncate' })
            schedulePersist(true)

            if (isBrowserEnvironment()) {
                const bridge = getHostBridge()
                if (!bridge?.SessionDelegateRun) {
                    return null
                }
                await flushPendingPersistence()
                if (isRetryCancelled()) {
                    return null
                }
                const optimisticRunId = `delegated-retry-${Date.now()}`
                useSessionRunStore.getState().setRun(sessionId, {
                    sessionId,
                    status: 'running',
                    runId: optimisticRunId,
                    clientId: 'browser-local',
                    updatedAt: Date.now(),
                })
                try {
                    await bridge.SessionDelegateRun({
                        requestId: createId(),
                        sessionId,
                        text: '',
                        action: 'resume',
                        ...(pendingUsers ? {
                            initialPromptRetry: { id: refreshedEntries[lastUserIdx]!.id, createdAt: refreshedEntries[lastUserIdx]!.createdAt },
                        } : {}),
                    })
                } catch (error) {
                    const current = useSessionRunStore.getState().activeRuns[sessionId]
                    if (current?.runId === optimisticRunId) {
                        useSessionRunStore.getState().clearRun(sessionId)
                    }
                    throw error
                }
                return sessionId
            }

            hydrateSubAgentHost(service)

            return runPreparedChat(sessionId, session, refreshedEntries)
        },
        [service, scopedSessionId],
    )

    useEffect(() => {
        if (service) {
            const rt = getRuntime(service)
            rt.sendHandler = send
            rt.sendInternalHandler = sendInternal
            rt.compactHandler = compact
            rt.resumeHandler = resumeSession
            if (rt.pendingDelegateRuns.length > 0) {
                const pending = rt.pendingDelegateRuns.slice()
                rt.pendingDelegateRuns.length = 0
                for (const req of pending) {
                    void queueDelegateRun(rt, req)
                }
            }
            void hydratePendingSubAgentCallbacks(rt)
            if (!isBrowserEnvironment()) {
                void (async () => {
                    try {
                        const claimed = await getHostBridge()?.SessionClaimPendingDelegateRuns?.()
                        if (claimed && Array.isArray(claimed) && claimed.length > 0 && !rt.disposed) {
                            for (const req of claimed) {
                                if (rt.disposed || !rt.sendHandler) break
                                void queueDelegateRun(rt, req)
                            }
                        }
                    } catch {
                        // Ignore claim error
                    }
                })()
            }
            bindSubAgentHost(service)
            bindNativeSync(service)
            const unsubReconnect = onHostReconnect(() => {
                if (pendingAcks.size > 0) {
                    for (const ackId of Array.from(pendingAcks)) {
                        void ackDelegateRunSafely(ackId)
                    }
                }
            })
            const unregisterController = registerHostAgentController({
                send: (payload, opts) => send(payload, opts),
                stop,
                abort: stop,
                cancelSessionWarmers: (targetSessionId?: string | null) => {
                    void service.cancelSessionWarmers?.(targetSessionId ?? undefined)
                },
                compact: (focus: string, targetSessionId?: string | null) =>
                    compact(focus, targetSessionId ?? undefined),
                retrySession: async (targetSessionId: string) => {
                    await retrySession(targetSessionId)
                },
                resumeSession: async (targetSessionId: string) => {
                    return await resumeSession(targetSessionId)
                },
                isSubAgentLive: (agentId: string) =>
                    Boolean(service.subAgents?.isLive?.(agentId)),
                markSubAgentsCleared: (
                    parentSessionId: string,
                    agentIds: readonly string[],
                    clearedAt: number,
                ) => {
                    service.subAgents?.markCleared?.(parentSessionId, agentIds, clearedAt)
                },
                approveTool,
                rejectTool,
                dequeueMessage: (sId: string, mId: string) => {
                    return dequeueQueuedMessage(rt, sId, mId)
                },
                getPrompts: () => rt.prompts,
                subscribePrompts: (listener: () => void) => {
                    rt.listeners.add(listener)
                    return () => {
                        rt.listeners.delete(listener)
                    }
                },
                getRunState: (sId: string) => {
                    const snap = getSnapshotForSession(rt, sId)
                    return {
                        isStreaming: snap.isStreaming,
                        activeRunId: snap.runId,
                        runState:
                            snap.runStatus !== 'idle'
                                ? { status: snap.runStatus, sessionId: sId, runId: snap.runId }
                                : undefined,
                    }
                },
                subscribeRunState: (_sId: string, listener: () => void) => {
                    rt.listeners.add(listener)
                    return () => {
                        rt.listeners.delete(listener)
                    }
                },
            })
            return () => {
                unsubReconnect()
                unregisterController()
            }
        }
    }, [service, send, stop, compact, retrySession, resumeSession, approveTool, rejectTool])

    return useMemo(
        () => ({
            send,
            resumeSession,
            retrySession,
            stop,
            isStreaming: snap.isStreaming,
            isReady: Boolean(service),
            runStatus: snap.runStatus,
            sessionId: snap.sessionId,
            runId: snap.runId,
            supportsImages,
            skills: snap.skills,
            prompts: snap.prompts,
            lastDiagnostics: snap.lastDiagnostics,
            approveTool,
            rejectTool,
            compact,
        }),
        [
            send,
            resumeSession,
            retrySession,
            stop,
            snap.isStreaming,
            service,
            snap.runStatus,
            snap.sessionId,
            snap.runId,
            supportsImages,
            snap.skills,
            snap.prompts,
            snap.lastDiagnostics,
            approveTool,
            rejectTool,
            compact,
        ],
    )
}

/**
 * Lightweight hook that only subscribes to active skills, avoiding re-renders
 * during high-frequency token streaming.
 */
export function useAgentSkills(): readonly Skill[] {
    const service = useAgentService()
    const getSkills = useCallback((): readonly Skill[] => {
        if (!service) return []
        return getRuntime(service).skills
    }, [service])

    const subscribe = useCallback(
        (listener: () => void) => {
            if (!service) return () => {}
            const rt = getRuntime(service)
            rt.listeners.add(listener)
            return () => {
                rt.listeners.delete(listener)
            }
        },
        [service],
    )

    return useSyncExternalStore(subscribe, getSkills, () => [])
}
