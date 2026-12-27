import { useEffect, useRef } from 'react'
import { createId } from '@/lib/id'
import { isBrowserEnvironment } from '@/lib/platform'
import { getHostBridge, subscribeHostNativeEvents } from '@/application/services/hostTransport'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSessionRunStore } from '@/stores/sessionRunStore'
import { useMessageStore } from '@/stores/messageStore'
import { useSubAgentStore } from '@/stores/subAgentStore'
import { useResumePromptStore } from '@/stores/resumePromptStore'
import { useWorktreeSetupStore } from '@/stores/worktreeSetupStore'
import {
  ensureSessionSnapshot,
  loadSessionData,
  loadSessionEntries,
  saveSessionData,
  schedulePersist,
  withSuppressedPersistence,
} from '@/application/services/persistenceService'
import {
  buildSubAgentTurnDeliveryId,
  isSessionUnfinished,
  isSubAgentUnfinished,
  subAgentParentCallState,
} from '@/features/agent-runtime/session/unfinished'
import type { BotItem, ConversationEntry, SubAgentRecord } from '@cpa/plugin-api'
import type { AssistantEntry } from '@/features/agent-runtime/session/types'
import type { Session } from '@/types/models'
import {
  getSubAgentCallbackSessionEpoch,
  recoverAsyncSubAgentCallback,
} from './useAgentStream'

let hasAutoResumed = false
let activeTimer: ReturnType<typeof setInterval> | null = null

/** Reset flag and timer for unit tests */
export function __resetAutoResumedForTests(): void {
  hasAutoResumed = false
  if (activeTimer) {
    clearInterval(activeTimer)
    activeTimer = null
  }
  useResumePromptStore.getState().closePrompt()
}

export interface ScanResult {
  totalCount: number
  unfinishedSessionIds: string[]
  unfinishedSubAgentIds: string[]
}

/**
 * Extract assistant text strictly from the latest turn (after the final user entry),
 * preventing a silent/failed later turn from borrowing text from an earlier completed turn.
 */
function extractCurrentTurnAssistantText(entries: readonly ConversationEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (!entry) continue
    if (entry.kind === 'user') break
    if (entry.kind !== 'assistant') continue
    const text = entry.content
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim()
    if (text.length > 0) return text
  }
  return ''
}

function hasParentAlreadyReceivedSubAgentCallback(
  parentEntries: readonly ConversationEntry[] | undefined,
  turnDeliveryId: string,
): boolean {
  if (!parentEntries || parentEntries.length === 0) return false
  for (let i = parentEntries.length - 1; i >= 0; i -= 1) {
    const entry = parentEntries[i]
    if (!entry || entry.kind !== 'user' || entry.pendingStatus) continue
    if (
      Array.isArray(entry.subagentCallbackDeliveryIds) &&
      entry.subagentCallbackDeliveryIds.includes(turnDeliveryId)
    ) {
      return true
    }
  }
  return false
}

function healSubAgent(
  subAgent: SubAgentRecord,
  status: 'completed' | 'aborted' | 'error',
  updatedAt: number,
  errorMessage?: string,
): void {
  const healed: SubAgentRecord = {
    ...subAgent,
    status,
    ...(errorMessage ? { errorMessage } : {}),
    completedAt: subAgent.completedAt ?? updatedAt,
    updatedAt,
  }
  useSubAgentStore.getState().mergeHostAgents([healed])
  const bridge = getHostBridge()
  if (bridge?.SessionUpdateSubAgent) {
    void bridge.SessionUpdateSubAgent(healed)
  }
}

const SCAN_FALLBACK_CONCURRENCY = 8

async function mapWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let index = 0
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (index < items.length) {
        const current = items[index++]
        if (current !== undefined) {
          await worker(current)
        }
      }
    },
  )
  await Promise.all(workers)
}

export async function scanUnfinishedTasks(): Promise<ScanResult> {
  let sessions = useSessionStore.getState().sessions

  const bridge = getHostBridge()
  const hasFastScan = typeof bridge?.SessionFindUnfinished === 'function'
  const hasListSessions = typeof bridge?.SessionListSessions === 'function'
  const hasGetActiveRuns = typeof bridge?.SessionGetActiveRuns === 'function'

  let fastScanResult: Awaited<ReturnType<NonNullable<typeof bridge>['SessionFindUnfinished']>> | null = null
  let remoteRuns: Awaited<ReturnType<NonNullable<typeof bridge>['SessionGetActiveRuns']>> | null = null

  if (hasFastScan) {
    const [scanRes, runsRes] = await Promise.all([
      bridge.SessionFindUnfinished!().catch(() => null),
      hasListSessions && sessions.length === 0
        ? bridge.SessionListSessions!().catch(() => null)
        : Promise.resolve(null),
    ])
    fastScanResult = scanRes
    if (Array.isArray(runsRes) && runsRes.length > 0) {
      withSuppressedPersistence(() => {
        for (const s of runsRes) {
          useSessionStore.getState().upsertRemoteSession(s)
        }
      })
      sessions = useSessionStore.getState().sessions
    }
    if (hasGetActiveRuns) {
      try {
        remoteRuns = await bridge.SessionGetActiveRuns!()
      } catch {
        // Ignore
      }
    }
  } else {
    const [remoteSessions, runsRes] = await Promise.all([
      hasListSessions ? bridge.SessionListSessions!().catch(() => null) : Promise.resolve(null),
      hasGetActiveRuns ? bridge.SessionGetActiveRuns!().catch(() => null) : Promise.resolve(null),
    ])
    if (Array.isArray(remoteSessions) && remoteSessions.length > 0) {
      withSuppressedPersistence(() => {
        for (const s of remoteSessions) {
          useSessionStore.getState().upsertRemoteSession(s)
        }
      })
      sessions = useSessionStore.getState().sessions
    }
    remoteRuns = runsRes
  }

  // If fast scan discovered unfinished items for sessions not yet in store, sync session metadata once.
  if (fastScanResult && hasListSessions) {
    const knownSessionIds = new Set(sessions.map((s) => s.id))
    const hasMissingSession =
      fastScanResult.unfinishedSessionIds.some((id) => !knownSessionIds.has(id)) ||
      fastScanResult.fallbackSessionIds.some((id) => !knownSessionIds.has(id)) ||
      fastScanResult.activeSubAgents.some(
        (sa) => Boolean(sa.parentSessionId) && !knownSessionIds.has(sa.parentSessionId!),
      )
    if (hasMissingSession) {
      try {
        const remote = await bridge.SessionListSessions!()
        if (Array.isArray(remote) && remote.length > 0) {
          withSuppressedPersistence(() => {
            for (const s of remote) {
              useSessionStore.getState().upsertRemoteSession(s)
            }
          })
          sessions = useSessionStore.getState().sessions
        }
      } catch {
        // Ignore
      }
    }
  }

  // Exclude active running sessions (status !== 'idle') from unfinished scan
  const activeRunningSessionIds = new Set<string>()
  const localActiveRuns = useSessionRunStore.getState().activeRuns
  for (const [id, run] of Object.entries(localActiveRuns)) {
    if (run && run.status && run.status !== 'idle') {
      activeRunningSessionIds.add(id)
    }
  }

  if (Array.isArray(remoteRuns)) {
    for (const run of remoteRuns) {
      if (run && run.sessionId && run.status && run.status !== 'idle') {
        activeRunningSessionIds.add(run.sessionId)
      }
    }
  }

  // Filter out archived sessions from auto-resume scan
  const activeSessions = sessions.filter((s) => !s.archivedAt)
  const activeSessionById = new Map(activeSessions.map((s) => [s.id, s]))
  const activeSessionIdSet = new Set(activeSessionById.keys())

  const hasWorktreeError = (sessionId: string): boolean => {
    const worktreeSetup =
      useWorktreeSetupStore.getState().getSetup(sessionId) ??
      activeSessionById.get(sessionId)?.worktreeSetup
    return Boolean(worktreeSetup && worktreeSetup.status === 'error')
  }

  const unfinishedSessionIds: string[] = []
  const unfinishedSubAgentIds: string[] = []

  const sessionIdsToScan = new Set(activeSessionIdSet)
  const currentSessionId = useSessionStore.getState().currentSessionId
  if (currentSessionId && activeSessionIdSet.has(currentSessionId)) {
    sessionIdsToScan.add(currentSessionId)
  }

  if (fastScanResult) {
    const diskUnfinishedSet = new Set(fastScanResult.unfinishedSessionIds)
    const diskFallbackSet = new Set(fastScanResult.fallbackSessionIds)
    const sessionsNeedingFallbackLoad: string[] = []

    for (const sessionId of sessionIdsToScan) {
      if (activeRunningSessionIds.has(sessionId) || hasWorktreeError(sessionId)) {
        continue
      }
      const inMemory = useMessageStore.getState().getEntriesSnapshot(sessionId)
      if (inMemory && inMemory.length > 0) {
        if (isSessionUnfinished(inMemory)) {
          unfinishedSessionIds.push(sessionId)
        }
        continue
      }
      if (diskUnfinishedSet.has(sessionId)) {
        unfinishedSessionIds.push(sessionId)
      } else if (diskFallbackSet.has(sessionId)) {
        sessionsNeedingFallbackLoad.push(sessionId)
      }
    }

    await mapWithConcurrency(
      sessionsNeedingFallbackLoad,
      SCAN_FALLBACK_CONCURRENCY,
      async (sessionId) => {
        try {
          const entries = (await loadSessionEntries(sessionId)) ?? []
          if (isSessionUnfinished(entries)) {
            unfinishedSessionIds.push(sessionId)
          }
        } catch {
          // Ignore load failure
        }
      },
    )

    if (
      Array.isArray(fastScanResult.activeSubAgents) &&
      fastScanResult.activeSubAgents.length > 0
    ) {
      const existingAgentIds = new Set(useSubAgentStore.getState().agents.map((a) => a.id))
      const missingAgents = fastScanResult.activeSubAgents.filter(
        (sa) => sa && typeof sa.id === 'string' && !existingAgentIds.has(sa.id),
      )
      if (missingAgents.length > 0) {
        withSuppressedPersistence(() => {
          useSubAgentStore.getState().mergeHostAgents(missingAgents as SubAgentRecord[])
        })
      }
    }
  } else {
    const sessionsToLoadFromDisk: string[] = []

    for (const sessionId of sessionIdsToScan) {
      if (activeRunningSessionIds.has(sessionId) || hasWorktreeError(sessionId)) {
        continue
      }
      const inMemory = useMessageStore.getState().getEntriesSnapshot(sessionId)
      if (inMemory && inMemory.length > 0) {
        if (isSessionUnfinished(inMemory)) {
          unfinishedSessionIds.push(sessionId)
        }
      } else {
        sessionsToLoadFromDisk.push(sessionId)
      }
    }

    await mapWithConcurrency(
      sessionsToLoadFromDisk,
      SCAN_FALLBACK_CONCURRENCY,
      async (sessionId) => {
        try {
          const entries = (await loadSessionEntries(sessionId)) ?? []
          if (isSessionUnfinished(entries)) {
            unfinishedSessionIds.push(sessionId)
          }
        } catch {
          // Ignore load failure
        }
      },
    )
  }

  // Re-fetch all subagents after sessions have been loaded into memory
  const allSubAgents = useSubAgentStore.getState().agents
  for (const sa of allSubAgents) {
    if (sa.status !== 'running' && sa.status !== 'queued') {
      continue
    }
    // Skip subagents whose parent session is archived, not active, or currently running
    if (
      sa.parentSessionId &&
      (!activeSessionIdSet.has(sa.parentSessionId) || activeRunningSessionIds.has(sa.parentSessionId))
    ) {
      continue
    }
    if (activeRunningSessionIds.has(sa.sessionId)) {
      continue
    }
    // Skip subagents if parent session or subagent session had failed worktree setup
    if (sa.parentSessionId) {
      const parentSetup =
        useWorktreeSetupStore.getState().getSetup(sa.parentSessionId) ??
        useSessionStore.getState().sessions.find((s) => s.id === sa.parentSessionId)?.worktreeSetup
      if (parentSetup && parentSetup.status === 'error') {
        continue
      }
    }
    const childSetup =
      useWorktreeSetupStore.getState().getSetup(sa.sessionId) ??
      useSessionStore.getState().sessions.find((s) => s.id === sa.sessionId)?.worktreeSetup
    if (childSetup && childSetup.status === 'error') {
      continue
    }

    // Capture parent session stop epoch and existence BEFORE any async I/O (including parent history load)
    // so stop()/delete invoked at any point during scan pre-checks cancels recovery & healing cleanly.
    const callbackEpochAtScanStart = sa.parentSessionId
      ? getSubAgentCallbackSessionEpoch(sa.parentSessionId)
      : 0
    const parentExistedAtScanStart = sa.parentSessionId
      ? useSessionStore.getState().sessions.some((s) => s.id === sa.parentSessionId)
      : false

    const resolveHealableSubAgent = (): SubAgentRecord | null => {
      if (
        sa.parentSessionId &&
        getSubAgentCallbackSessionEpoch(sa.parentSessionId) !== callbackEpochAtScanStart
      ) {
        return null
      }
      if (
        parentExistedAtScanStart &&
        sa.parentSessionId &&
        !useSessionStore.getState().sessions.some((s) => s.id === sa.parentSessionId)
      ) {
        return null
      }
      const latest = useSubAgentStore.getState().agents.find((a) => a.id === sa.id)
      if (!latest || (latest.status !== 'running' && latest.status !== 'queued')) {
        return null
      }
      return latest
    }

    try {
      const inMemoryParent = sa.parentSessionId
        ? useMessageStore.getState().getEntriesSnapshot(sa.parentSessionId)
        : undefined
      const parentEntries =
        inMemoryParent && inMemoryParent.length > 0
          ? inMemoryParent
          : sa.parentSessionId
            ? (await loadSessionData(sa.parentSessionId, { throwOnError: true }))?.entries
            : undefined
      const parentCallState = subAgentParentCallState(sa, parentEntries)
      // Async background subagents return a fulfilled spawn_agent tool result immediately while
      // continuing to run independently, so only heal fulfilled parent calls for sync subagents.
      const shouldHealFromParent =
        parentCallState === 'missing' ||
        (parentCallState === 'fulfilled' && sa.executionMode !== 'async')
      if (shouldHealFromParent) {
        const latestForParentHeal = resolveHealableSubAgent()
        if (!latestForParentHeal) {
          continue
        }
        const lastParentEntry = parentEntries?.[parentEntries.length - 1]
        const healedAt =
          typeof lastParentEntry?.createdAt === 'number' ? lastParentEntry.createdAt : Date.now()
        healSubAgent(
          latestForParentHeal,
          parentCallState === 'fulfilled' ? 'completed' : 'aborted',
          healedAt,
        )
        continue
      }

      const inMemoryChild = useMessageStore.getState().getEntriesSnapshot(sa.sessionId)
      const childEntries =
        inMemoryChild && inMemoryChild.length > 0
          ? inMemoryChild
          : ((await loadSessionData(sa.sessionId, { throwOnError: true }))?.entries ?? [])

      // Idempotent crash-settlement for a subagent rejected by SubagentStart whose terminal
      // error entry or async error callback had not finished persisting before exit.
      if (sa.startHookState === 'rejected') {
        if (!resolveHealableSubAgent()) {
          continue
        }
        const blockedMsg = sa.errorMessage?.trim() || 'Subagent blocked by hook'
        const completedAt = sa.completedAt ?? sa.updatedAt ?? Date.now()
        const existingErrEntry = childEntries.find(
          (e) =>
            e.kind === 'assistant' &&
            (e.status === 'error' || e.stopReason === 'error'),
        )
        const deterministicEntryId = existingErrEntry?.id ?? `hook-rejected-${sa.id}`
        const hasLingeringUserEntry = childEntries.some((e) => e.kind === 'user')
        if (!existingErrEntry || hasLingeringUserEntry) {
          const blockedErrorEntry: AssistantEntry = {
            id: deterministicEntryId,
            sessionId: sa.sessionId,
            kind: 'assistant',
            createdAt: completedAt,
            completedAt,
            status: 'error',
            stopReason: 'error',
            errorMessage: blockedMsg,
            content: [],
          }
          useMessageStore.getState().replaceSessionEntries(sa.sessionId, [blockedErrorEntry])
          void saveSessionData(sa.sessionId, [blockedErrorEntry])
        }
        if (sa.executionMode === 'async' && sa.parentSessionId) {
          const turnDeliveryId = buildSubAgentTurnDeliveryId(sa.id, deterministicEntryId)
          const alreadyDelivered =
            hasParentAlreadyReceivedSubAgentCallback(parentEntries, turnDeliveryId) ||
            hasParentAlreadyReceivedSubAgentCallback(
              useMessageStore.getState().getEntriesSnapshot(sa.parentSessionId),
              turnDeliveryId,
            )
          if (!alreadyDelivered) {
            if (!resolveHealableSubAgent()) {
              continue
            }
            const recoveryOutcome = await recoverAsyncSubAgentCallback(
              {
                deliveryId: turnDeliveryId,
                parentSessionId: sa.parentSessionId,
                agentId: sa.id,
                agentName: sa.name,
                ...(sa.roleName ? { roleName: sa.roleName } : {}),
                modelId: sa.modelId,
                status: 'error',
                resultText: blockedMsg,
                contextMetrics: {
                  contextTokens: null,
                  contextTokensSource: 'unknown',
                  maxContextTokens: null,
                  usagePercent: null,
                },
                startedAt: sa.createdAt,
                completedAt,
                triggerOrigin: sa.triggerOrigin === 'internal' ? 'internal' : 'user',
              },
              {
                expectedSessionEpoch: callbackEpochAtScanStart,
                isStillValid: () => resolveHealableSubAgent() !== null,
              },
            )
            if (recoveryOutcome !== 'recovered') {
              continue
            }
          }
        }
        const latestRejected = resolveHealableSubAgent()
        if (!latestRejected) {
          continue
        }
        healSubAgent(latestRejected, 'error', completedAt, blockedMsg)
        continue
      }

      if (isSubAgentUnfinished(sa, childEntries)) {
        unfinishedSubAgentIds.push(sa.id)
      } else {
        // Self-heal a persisted active state after the child reached a terminal entry on disk.
        let lastNonCompactionIdx = childEntries.length - 1
        while (
          lastNonCompactionIdx >= 0 &&
          childEntries[lastNonCompactionIdx]?.kind === 'compaction'
        ) {
          lastNonCompactionIdx -= 1
        }
        const lastEntry =
          lastNonCompactionIdx >= 0 ? childEntries[lastNonCompactionIdx] : undefined
        const completedAt =
          lastEntry?.kind === 'assistant' && typeof lastEntry.completedAt === 'number'
            ? lastEntry.completedAt
            : typeof lastEntry?.createdAt === 'number'
              ? lastEntry.createdAt
              : Date.now()

        const isAbortedTurn =
          lastEntry?.kind === 'assistant' &&
          (lastEntry.status === 'aborted' || lastEntry.stopReason === 'aborted')
        const isErrorTurn =
          !isAbortedTurn &&
          lastEntry?.kind === 'assistant' &&
          (lastEntry.status === 'error' || lastEntry.stopReason === 'error')
        const primaryError = isErrorTurn
          ? lastEntry.errorMessage?.trim() || sa.errorMessage?.trim() || `${sa.name} failed`
          : undefined

        // For async subagents whose terminal status was NOT persisted (e.g. KVStore callback write failed
        // before crash), rebuild & durably recover the missing turn-scoped callback BEFORE healing.
        if (sa.executionMode === 'async' && sa.parentSessionId && !isAbortedTurn) {
          const turnDeliveryId = buildSubAgentTurnDeliveryId(
            sa.id,
            lastEntry?.id ?? String(completedAt),
          )
          const alreadyDelivered =
            hasParentAlreadyReceivedSubAgentCallback(parentEntries, turnDeliveryId) ||
            hasParentAlreadyReceivedSubAgentCallback(
              useMessageStore.getState().getEntriesSnapshot(sa.parentSessionId),
              turnDeliveryId,
            )
          if (!alreadyDelivered) {
            if (!resolveHealableSubAgent()) {
              continue
            }
            const currentTurnText = extractCurrentTurnAssistantText(childEntries)
            const resultText = isErrorTurn
              ? currentTurnText
                ? `Error: ${primaryError}\n\nPartial output:\n${currentTurnText}`
                : primaryError!
              : currentTurnText || `${sa.name} finished without a text reply`
            const recoveryOutcome = await recoverAsyncSubAgentCallback(
              {
                deliveryId: turnDeliveryId,
                parentSessionId: sa.parentSessionId,
                agentId: sa.id,
                agentName: sa.name,
                ...(sa.roleName ? { roleName: sa.roleName } : {}),
                modelId: sa.modelId,
                status: isErrorTurn ? 'error' : 'completed',
                resultText,
                contextMetrics: {
                  contextTokens: null,
                  contextTokensSource: 'unknown',
                  maxContextTokens: null,
                  usagePercent: null,
                },
                startedAt: sa.createdAt,
                completedAt,
                triggerOrigin: sa.triggerOrigin === 'internal' ? 'internal' : 'user',
              },
              {
                expectedSessionEpoch: callbackEpochAtScanStart,
                isStillValid: () => resolveHealableSubAgent() !== null,
              },
            )
            if (recoveryOutcome !== 'recovered') {
              // 'failed': keep non-terminal status so next startup retries callback recovery.
              // 'cancelled': parent session was stopped/deleted during scan; do NOT overwrite
              //              its aborted/deleted subagent state with completed/error!
              continue
            }
          }
        }

        // Re-check live store membership, terminal status, parent session existence, and stop epoch
        // after async awaits: never re-insert a deleted subagent or clobber an aborted/stopped one.
        const latestSa = resolveHealableSubAgent()
        if (!latestSa) {
          continue
        }

        const healedStatus: 'completed' | 'aborted' | 'error' = isAbortedTurn
          ? 'aborted'
          : isErrorTurn
            ? 'error'
            : 'completed'
        healSubAgent(latestSa, healedStatus, completedAt, primaryError)

        if (childEntries.length > 0) {
          let updatedChild = false
          const healedEntries = childEntries.map((entry) => {
            if (
              entry.kind === 'assistant' &&
              (entry.status === 'streaming' ||
                entry.stopReason === 'pending' ||
                entry.completedAt === undefined)
            ) {
              updatedChild = true
              return {
                ...entry,
                status: entry.status === 'streaming' ? ('done' as const) : entry.status,
                stopReason:
                  entry.stopReason === 'pending'
                    ? ('stop' as const)
                    : entry.stopReason,
                completedAt: entry.completedAt ?? completedAt,
              }
            }
            return entry
          })
          if (updatedChild) {
            useMessageStore.getState().replaceSessionEntries(sa.sessionId, healedEntries)
            void saveSessionData(sa.sessionId, healedEntries)
          }
        }
      }
    } catch {
      // Storage/transport failure while loading parent or child history: state is unknown, NOT
      // confirmed unfinished. Do not queue for auto-resume (which could re-run a finished turn)
      // and do not heal; let a subsequent scan classify once storage is readable.
    }
  }

  const resumableParentIds = new Set(unfinishedSessionIds)
  const subAgentsById = new Map(allSubAgents.map((agent) => [agent.id, agent]))
  for (const subAgentId of unfinishedSubAgentIds) {
    const subAgent = subAgentsById.get(subAgentId)
    resumableParentIds.add(subAgent?.parentSessionId || subAgent?.sessionId || subAgentId)
  }
  const totalCount = resumableParentIds.size
  return { totalCount, unfinishedSessionIds, unfinishedSubAgentIds }
}

interface BotLookup {
  byId: Map<string, BotItem>
  bySessionId: Map<string, BotItem>
  listed: boolean
}

type AutoResumeTargetKind = 'normal' | 'bot-active' | 'bot-paused'

function createBotLookup(): BotLookup {
  return {
    byId: new Map<string, BotItem>(),
    bySessionId: new Map<string, BotItem>(),
    listed: false,
  }
}

function recordBotItem(lookup: BotLookup, bot: BotItem | null | undefined): void {
  if (!bot || typeof bot !== 'object') return
  if (typeof bot.id === 'string' && bot.id.trim().length > 0) {
    lookup.byId.set(bot.id.trim(), bot)
  }
  if (typeof bot.sessionId === 'string' && bot.sessionId.trim().length > 0) {
    lookup.bySessionId.set(bot.sessionId.trim(), bot)
  }
}

async function loadBotLookup(
  bridge: ReturnType<typeof getHostBridge>,
  sessions: readonly Session[],
  existing?: BotLookup,
): Promise<BotLookup> {
  const lookup = existing ?? createBotLookup()

  if (!lookup.listed && typeof bridge?.BotList === 'function') {
    try {
      const list = await bridge.BotList()
      if (Array.isArray(list)) {
        lookup.listed = true
        for (const bot of list) {
          recordBotItem(lookup, bot)
        }
      }
    } catch {
      // Fall back to per-bot lookup below if available
    }
  }

  if (!lookup.listed && typeof bridge?.BotGet === 'function') {
    const missingBotIds = new Set<string>()
    for (const session of sessions) {
      const botId = typeof session.botId === 'string' ? session.botId.trim() : ''
      if (botId && !lookup.byId.has(botId)) {
        missingBotIds.add(botId)
      }
    }
    for (const botId of missingBotIds) {
      try {
        const bot = await bridge.BotGet(botId)
        recordBotItem(lookup, bot)
      } catch {
        // Ignore transient per-bot lookup failure
      }
    }
  }

  return lookup
}

function classifyAutoResumeTarget(
  sessionId: string,
  sessionsById: ReadonlyMap<string, Session>,
  botLookup: BotLookup,
): AutoResumeTargetKind {
  const session = sessionsById.get(sessionId)
  const sessionBotId =
    typeof session?.botId === 'string' && session.botId.trim().length > 0
      ? session.botId.trim()
      : undefined
  const bot =
    (sessionBotId ? botLookup.byId.get(sessionBotId) : undefined) ??
    botLookup.bySessionId.get(sessionId)

  if (!sessionBotId && !bot) {
    return 'normal'
  }
  // Never prompt for Bot sessions: auto-resume when not paused, skip when paused or unknown.
  return bot && bot.status !== 'paused' ? 'bot-active' : 'bot-paused'
}

function countResumableParents(
  sessionIds: readonly string[],
  subAgentIds: readonly string[],
  agentsById: ReadonlyMap<string, SubAgentRecord>,
): number {
  const parentIds = new Set(sessionIds)
  for (const subAgentId of subAgentIds) {
    const subAgent = agentsById.get(subAgentId)
    parentIds.add(subAgent?.parentSessionId || subAgent?.sessionId || subAgentId)
  }
  return parentIds.size
}

/**
 * Automatically prompts or resumes unfinished conversations and subagents on application start.
 * Bot sessions bypass the user confirmation banner: non-paused Bots auto-resume immediately,
 * while paused Bots are skipped without prompting.
 */
export function useAutoResume(
  resumeSession: (
    sessionId?: string,
    options?: { allowedSubAgentIds?: readonly string[] },
  ) => Promise<string | null>,
  isReady = true,
): void {
  const executedRef = useRef(false)
  const resumeSessionRef = useRef(resumeSession)
  resumeSessionRef.current = resumeSession

  useEffect(() => {
    if (!isReady) {
      if (!hasAutoResumed && !executedRef.current) {
        if (activeTimer) {
          clearInterval(activeTimer)
          activeTimer = null
        }
        useResumePromptStore.getState().closePrompt()
      }
      return
    }
    // Only desktop/Electron environment actively runs unfinished task scanning and countdown control.
    // In web browser environment, prompt visibility and countdown are synchronized from the desktop main process.
    if (isBrowserEnvironment()) {
      return
    }
    if (hasAutoResumed || executedRef.current) return
    executedRef.current = true
    hasAutoResumed = true

    let unsubscribeAction: (() => void) | null = null

    void (async () => {
      const settings = useSettingsStore.getState().settings
      const bridge = getHostBridge()

      const broadcastClose = () => {
        if (typeof bridge?.SessionBroadcastResumePromptState === 'function') {
          void bridge.SessionBroadcastResumePromptState({
            isOpen: false,
            totalCount: 0,
            countdown: 0,
            unfinishedSessionIds: [],
            unfinishedSubAgentIds: [],
          })
        }
      }

      let botLookup = await loadBotLookup(bridge, useSessionStore.getState().sessions)
      const hasActiveBot = Array.from(botLookup.byId.values()).some(
        (bot) => bot.status !== 'paused',
      )

      if (!settings.resumeUnfinishedConversations && !hasActiveBot) {
        broadcastClose()
        return
      }

      const { totalCount, unfinishedSessionIds, unfinishedSubAgentIds } =
        await scanUnfinishedTasks()

      if (totalCount === 0) {
        broadcastClose()
        return
      }

      // Sync lookup in case scanUnfinishedTasks hydrated additional Bot sessions from disk.
      const allSessions = useSessionStore.getState().sessions
      botLookup = await loadBotLookup(bridge, allSessions, botLookup)

      const sessionsById = new Map(allSessions.map((session) => [session.id, session]))
      const agentsById = new Map(
        useSubAgentStore.getState().agents.map((agent) => [agent.id, agent]),
      )

      const promptSessionIds: string[] = []
      const promptSubAgentIds: string[] = []
      const autoResumeBotSessionIds: string[] = []
      const autoResumeBotSubAgentIds: string[] = []

      for (const sessionId of unfinishedSessionIds) {
        const targetKind = classifyAutoResumeTarget(sessionId, sessionsById, botLookup)
        if (targetKind === 'normal') {
          promptSessionIds.push(sessionId)
        } else if (targetKind === 'bot-active') {
          autoResumeBotSessionIds.push(sessionId)
        }
      }

      for (const subAgentId of unfinishedSubAgentIds) {
        const subAgent = agentsById.get(subAgentId)
        const ownerSessionId = subAgent?.parentSessionId || subAgent?.sessionId || subAgentId
        const targetKind = classifyAutoResumeTarget(ownerSessionId, sessionsById, botLookup)
        if (targetKind === 'normal') {
          promptSubAgentIds.push(subAgentId)
        } else if (targetKind === 'bot-active') {
          autoResumeBotSubAgentIds.push(subAgentId)
        }
      }

      const resumeTargetSessions = async (
        targetSessionIds: readonly string[],
        targetSubAgentIds: readonly string[],
      ) => {
        // 1. Strictly load each subagent session and re-verify it is genuinely unfinished
        //    before scheduling resume (never blindly re-run an unreadable or already-finished child).
        const verifiedSubAgentIds: string[] = []
        for (const subAgentId of targetSubAgentIds) {
          const sa = useSubAgentStore.getState().agents.find((a) => a.id === subAgentId)
          if (!sa || sa.startHookState === 'rejected') continue
          try {
            const loadedChildEntries = await ensureSessionSnapshot(sa.sessionId, true)
            if (isSubAgentUnfinished(sa, loadedChildEntries)) {
              verifiedSubAgentIds.push(subAgentId)
            }
          } catch {
            // Skip unreadable child session rather than blindly re-executing
          }
        }

        // 2. Resume every unfinished parent session, with the visible session first
        const agents = useSubAgentStore.getState().agents
        const verifiedByParent = new Map<string, string[]>()
        for (const subAgentId of verifiedSubAgentIds) {
          const parentSessionId = agents.find((agent) => agent.id === subAgentId)?.parentSessionId
          if (!parentSessionId) continue
          const list = verifiedByParent.get(parentSessionId) ?? []
          list.push(subAgentId)
          verifiedByParent.set(parentSessionId, list)
        }
        const targetSessionSet = new Set(targetSessionIds)
        const subAgentParentIds = [...verifiedByParent.keys()]
        const sessionIds = [...new Set([...targetSessionIds, ...subAgentParentIds])]
        const currentSessionId = useSessionStore.getState().currentSessionId
        const orderedSessionIds =
          currentSessionId && sessionIds.includes(currentSessionId)
            ? [currentSessionId, ...sessionIds.filter((id) => id !== currentSessionId)]
            : sessionIds

        for (const sessionId of orderedSessionIds) {
          try {
            const verifiedForParent = verifiedByParent.get(sessionId) ?? []
            const latestAgents = useSubAgentStore.getState().agents
            const stillActiveVerifiedForParent = verifiedForParent.filter((id) => {
              const live = latestAgents.find((a) => a.id === id)
              return Boolean(
                live &&
                  (live.status === 'running' || live.status === 'queued') &&
                  live.startHookState !== 'rejected',
              )
            })
            if (
              !targetSessionSet.has(sessionId) &&
              stillActiveVerifiedForParent.length === 0
            ) {
              continue
            }
            await resumeSessionRef.current(sessionId, {
              allowedSubAgentIds: stillActiveVerifiedForParent,
            })
          } catch (error) {
            console.error(`Failed to resume session ${sessionId}:`, error)
          }
        }
      }

      const hasAutoResumeBotWork =
        autoResumeBotSessionIds.length > 0 || autoResumeBotSubAgentIds.length > 0
      const botResumePromise = hasAutoResumeBotWork
        ? resumeTargetSessions(autoResumeBotSessionIds, autoResumeBotSubAgentIds)
        : null

      const promptTotalCount = countResumableParents(
        promptSessionIds,
        promptSubAgentIds,
        agentsById,
      )

      if (!settings.resumeUnfinishedConversations || promptTotalCount === 0) {
        broadcastClose()
        if (botResumePromise) {
          await botResumePromise
        }
        return
      }

      const doResume = async () => {
        if (activeTimer) {
          clearInterval(activeTimer)
          activeTimer = null
        }
        useResumePromptStore.getState().closePrompt()
        broadcastClose()

        await resumeTargetSessions(promptSessionIds, promptSubAgentIds)
      }

      const doAbort = async () => {
        if (activeTimer) {
          clearInterval(activeTimer)
          activeTimer = null
        }
        useResumePromptStore.getState().closePrompt()
        broadcastClose()

        // 1. Mark unfinished non-Bot sessions as aborted
        for (const sessionId of promptSessionIds) {
          await ensureSessionSnapshot(sessionId)
          const entries = useMessageStore.getState().getEntriesSnapshot(sessionId)
          if (entries.length === 0) continue
          const last = entries[entries.length - 1]
          if (last && last.kind === 'assistant') {
            const updated = entries.map((entry, idx) =>
              idx === entries.length - 1 && entry.kind === 'assistant'
                ? {
                    ...entry,
                    status: 'aborted' as const,
                    stopReason: 'aborted' as const,
                    errorMessage: undefined,
                    completedAt:
                      typeof (entry as any).completedAt === 'number'
                        ? (entry as any).completedAt
                        : Date.now(),
                  }
                : entry,
            )
            useMessageStore.getState().replaceSessionEntries(sessionId, updated)
          } else {
            const abortedEntry: AssistantEntry = {
              id: createId(),
              sessionId,
              createdAt: Date.now(),
              kind: 'assistant',
              content: [],
              stopReason: 'aborted',
              status: 'aborted',
            }
            useMessageStore.getState().appendEntry(abortedEntry)
          }
        }

        // 2. Mark unfinished non-Bot subagents as aborted
        const currentAgents = useSubAgentStore.getState().agents
        const updatedAgents = currentAgents.map((a) =>
          promptSubAgentIds.includes(a.id)
            ? { ...a, status: 'aborted' as const }
            : a,
        )
        useSubAgentStore.getState().replaceAll(updatedAgents)
        schedulePersist(true)
      }

      // Listen for prompt action (continue/abort) delegated from web clients
      unsubscribeAction = subscribeHostNativeEvents((event) => {
        if (event?.kind === 'session:resume-prompt-action' && event.data) {
          try {
            const parsed = JSON.parse(event.data) as { action?: 'continue' | 'abort' }
            if (parsed?.action === 'continue') {
              void doResume()
            } else if (parsed?.action === 'abort') {
              void doAbort()
            }
          } catch {
            // Ignore parse error
          }
        }
      })

      // Open the prompt with 30s countdown for non-Bot unfinished items only
      useResumePromptStore.getState().openPrompt({
        totalCount: promptTotalCount,
        countdown: 30,
        unfinishedSessionIds: promptSessionIds,
        unfinishedSubAgentIds: promptSubAgentIds,
        onContinue: doResume,
        onAbort: doAbort,
      })

      if (typeof bridge?.SessionBroadcastResumePromptState === 'function') {
        void bridge.SessionBroadcastResumePromptState({
          isOpen: true,
          totalCount: promptTotalCount,
          countdown: 30,
          unfinishedSessionIds: promptSessionIds,
          unfinishedSubAgentIds: promptSubAgentIds,
        })
      }

      // Start the 30-second ticker
      if (activeTimer) {
        clearInterval(activeTimer)
      }
      activeTimer = setInterval(() => {
        const currentCountdown = useResumePromptStore.getState().countdown
        if (currentCountdown <= 1) {
          if (activeTimer) {
            clearInterval(activeTimer)
            activeTimer = null
          }
          void doResume()
        } else {
          useResumePromptStore.getState().decrementCountdown()
          const nextCountdown = useResumePromptStore.getState().countdown
          if (typeof bridge?.SessionBroadcastResumePromptState === 'function') {
            void bridge.SessionBroadcastResumePromptState({
              isOpen: true,
              totalCount: promptTotalCount,
              countdown: nextCountdown,
              unfinishedSessionIds: promptSessionIds,
              unfinishedSubAgentIds: promptSubAgentIds,
            })
          }
        }
      }, 1000)

      if (botResumePromise) {
        await botResumePromise
      }
    })()

    return () => {
      if (unsubscribeAction) {
        unsubscribeAction()
      }
    }
  }, [isReady])
}
