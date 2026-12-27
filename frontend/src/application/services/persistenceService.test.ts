import type { ElectronBridgeApi } from '../../../../src/shared/types.js'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type {
  AssistantEntry,
  ConversationEntry,
} from '@/features/agent-runtime/session/types'
import { DEFAULT_SETTINGS } from '@/types/models'
import { setProtectedSessionPredicate, useMessageStore } from '@/stores/messageStore'
import { useSessionRunStore } from '@/stores/sessionRunStore'
import { useWorktreeSetupStore } from '@/stores/worktreeSetupStore'
import { getHostServices } from './createHostServices'
import { BrowserBridgeClient } from '@/features/agent-runtime/native/browserBridge'
import {
  __setCachedBrowserClientForTests,
  canUseHostKvStore,
  isNativeRuntime,
  setHostBridge,
} from './hostTransport'
import {
  __resetPersistenceForTests,
  applyPersistedState,
  awaitSessionWakeBarrier,
  bindPersistence,
  deleteSessionEntries,
  deleteSessionLocalCache,
  detectEntriesPersistUrgency,
  disposePersistence,
  ensureSessionLoaded,
  ensureSessionLoadedStrict,
  flushPendingPersistence,
  hydrateEmptySessionFromDisk,
  invalidateSessionDiskCache,
  isCanonicalHistoryPrefix,
  fastForwardSessionOnWake,
  loadPersistedState,
  loadSessionData,
  loadSessionEntries,
  markRemoteSessionDeleted,
  reloadSessionFromDisk,
  hasUnsavedSessionHistory,
  sanitizeConversationEntries,
  sanitizeSubAgents,
  sanitizeSubagentRoles,
  savePersistedState,
  saveSessionData,
  saveSessionEntries,
  seedIfEmpty,
  serializeAppState,
  withSuppressedPersistence,
  type PersistedAppState,
} from './persistenceService'
import { useProjectStore } from '@/stores/projectStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSubAgentStore } from '@/stores/subAgentStore'
import { useUiStore } from '@/stores/uiStore'

function resetAllStores(): void {
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } })
  useProjectStore.setState({ projects: [] })
  useSessionStore.setState({ sessions: [], currentSessionId: null })
  useMessageStore.setState({ entriesBySession: {} })
  useSubAgentStore.setState({
    agents: [],
    openTabIdsByParent: {},
    focusedIdByParent: {},
  })
  useMessageStore.getState().clearHydrateDiagnostics?.()
  useUiStore.setState({
    collapsedGroups: {},
    sidebarCollapsed: false,
    sidebarWidth: 272,
    rightSidebarCollapsed: true,
    rightSidebarMaximized: false,
    rightSidebarWidth: null,
    pinnedSummaryVisible: true,
    bottomPanelVisible: false,
    bottomPanelHeight: 220,
    settingsOpen: false,
    composerDraft: '',
    toasts: [],
  })
  __resetPersistenceForTests()
}

function assistant(
  id: string,
  sessionId: string,
  status: 'streaming' | 'done' | 'error' | 'aborted',
  text: string,
): ConversationEntry {
  return {
    id,
    sessionId,
    kind: 'assistant',
    version: 1,
    createdAt: 1,
    content: [{ type: 'text', text }],
    status,
    stopReason:
      status === 'streaming'
        ? 'pending'
        : status === 'done'
          ? 'stop'
          : status === 'error'
            ? 'error'
            : 'aborted',
  }
}

/** Flush async persist write queue (write is fire-and-forget). */
async function flushWrites(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('persist pure helpers', () => {
  beforeEach(() => {
    setHostBridge(null)
    resetAllStores()
  })

  afterEach(() => {
    // Hard reset so a hung write cycle cannot block later tests.
    setHostBridge(null)
    __resetPersistenceForTests()
    vi.useRealTimers()
  })

  it('declares the acknowledged history revision in the shared SessionSet contract', () => {
    expectTypeOf<ElectronBridgeApi['SessionSet']>().returns.toEqualTypeOf<Promise<string>>()
  })

  it('sanitizes tool result display metadata needed to restore session-scoped tool state', () => {
    const entries = [{
      id: 'tool-result:s1:call_1',
      sessionId: 's1',
      kind: 'toolResult',
      version: 1,
      createdAt: 2,
      toolCallId: 'call_1|fc_1',
      toolName: 'todo',
      content: [{ type: 'text', text: 'Successfully updated todo list (1 items).' }],
      displayMetadata: {
        todoRevision: 42,
        committedAt: 2,
        todoSnapshot: [
          { id: 1, title: 'Persisted task', description: 'restore after restart', status: 'in-progress' },
        ],
      },
      isError: false,
    }] as ConversationEntry[]

    const sanitized = sanitizeConversationEntries({ s1: entries }).s1
    expect(sanitized[0]).toMatchObject({
      kind: 'toolResult',
      toolName: 'todo',
      displayMetadata: {
        todoRevision: 42,
        todoSnapshot: [
          { id: 1, title: 'Persisted task', description: 'restore after restart', status: 'in-progress' },
        ],
      },
    })
  })

  it('preserves finite non-negative durationMs on toolResult entries and drops invalid values', () => {
    const entries = [
      {
        id: 'tr-positive',
        sessionId: 's1',
        kind: 'toolResult',
        version: 1,
        createdAt: 100,
        toolCallId: 'call_1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        durationMs: 12_345,
      },
      {
        id: 'tr-zero',
        sessionId: 's1',
        kind: 'toolResult',
        version: 1,
        createdAt: 101,
        toolCallId: 'call_2',
        toolName: 'read',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        durationMs: 0,
      },
      {
        id: 'tr-negative',
        sessionId: 's1',
        kind: 'toolResult',
        version: 1,
        createdAt: 102,
        toolCallId: 'call_3',
        toolName: 'bash',
        content: [{ type: 'text', text: 'err' }],
        isError: true,
        durationMs: -50,
      },
      {
        id: 'tr-nan',
        sessionId: 's1',
        kind: 'toolResult',
        version: 1,
        createdAt: 103,
        toolCallId: 'call_4',
        toolName: 'bash',
        content: [{ type: 'text', text: 'err' }],
        isError: true,
        durationMs: Number.NaN,
      },
    ] as unknown as ConversationEntry[]

    const sanitized = sanitizeConversationEntries({ s1: entries }).s1
    expect(sanitized).toHaveLength(4)
    expect((sanitized[0] as any).durationMs).toBe(12_345)
    expect((sanitized[1] as any).durationMs).toBe(0)
    expect('durationMs' in sanitized[2]!).toBe(false)
    expect('durationMs' in sanitized[3]!).toBe(false)
  })

  it('sanitizes per-turn reasoning effort on user and assistant entries', () => {
    const entries = [
      { id: 'u1', sessionId: 's1', createdAt: 1, kind: 'user', content: [], reasoningEffort: 'off' },
      { ...(assistant('a1', 's1', 'done', 'Answer') as AssistantEntry), reasoningEffort: 'high' },
      { id: 'u2', sessionId: 's1', createdAt: 3, kind: 'user', content: [], reasoningEffort: 123 },
      { ...(assistant('a2', 's1', 'done', 'Answer') as AssistantEntry), reasoningEffort: '' },
    ] as ConversationEntry[]

    const sanitized = sanitizeConversationEntries({ s1: entries }).s1
    expect(sanitized.map((entry) => entry.kind === 'user' || entry.kind === 'assistant' ? entry.reasoningEffort : undefined)).toEqual(['off', 'high', undefined, undefined])
  })

  it('deduplicates hydration and merges a stream started during an idle reload', async () => {
    const sessionId = 'reload-stream-race'
    const prefix = assistant('prefix', sessionId, 'done', 'prefix')
    let resolveRead!: (value: unknown) => void
    const SessionGet = vi.fn(() => new Promise((resolve) => { resolveRead = resolve }))
    setHostBridge({ SessionGet } as any)
    const reload = reloadSessionFromDisk(sessionId)
    const ensure = ensureSessionLoaded(sessionId)
    useSessionRunStore.getState().setRun(sessionId, {
      sessionId, runId: 'run', clientId: 'desktop', status: 'running', updatedAt: 1,
    })
    const live = assistant('live', sessionId, 'streaming', 'new chunk')
    useMessageStore.getState().appendEntry(live)
    resolveRead({ entries: [prefix, assistant('live', sessionId, 'done', 'old chunk')] })
    expect(await reload).toEqual([prefix, live])
    expect(await ensure).toEqual([prefix, live])
    expect(SessionGet).toHaveBeenCalledTimes(1)
    useSessionRunStore.getState().clearRun(sessionId)
  })

  it('ignores an obsolete reload response after a newer invalidation and reload', async () => {
    const sessionId = 'reload-order'
    const reads: Array<(value: unknown) => void> = []
    setHostBridge({ SessionGet: vi.fn(() => new Promise((resolve) => reads.push(resolve))) } as any)
    const first = reloadSessionFromDisk(sessionId)
    invalidateSessionDiskCache(sessionId)
    const second = reloadSessionFromDisk(sessionId)
    const latest = assistant('latest', sessionId, 'done', 'latest')
    reads[1]({ entries: [latest], entriesRevision: 'latest-revision' })
    await second
    reads[0]({ entries: [assistant('obsolete', sessionId, 'done', 'obsolete')], entriesRevision: 'old-revision' })
    await first
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([latest])
  })

  it('does not resurrect explicitly removed entries when hydration is pending', async () => {
    const sessionId = 'reload-edit'
    const entries = [assistant('keep', sessionId, 'done', 'keep'), assistant('remove', sessionId, 'done', 'remove')]
    useMessageStore.getState().replaceSessionEntries(sessionId, entries)
    let resolveRead!: (value: unknown) => void
    setHostBridge({ SessionGet: vi.fn(() => new Promise((resolve) => { resolveRead = resolve })) } as any)
    const pending = reloadSessionFromDisk(sessionId)
    useMessageStore.getState().replaceSessionEntries(sessionId, [entries[0]], { historyMutation: 'truncate' })
    resolveRead({ entries })
    await pending
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([entries[0]])
  })

    it('persists the schedule association with session data', async () => {
        const sessionId = 'scheduled-session'
        useSessionStore.setState({ sessions: [{ id: sessionId, title: 'Scheduled', scheduleId: 'task-1' } as any] })
        const SessionSet = vi.fn().mockResolvedValue('revision-1')
        setHostBridge({ SessionSet } as any)
        await saveSessionData(sessionId, [])
        expect(SessionSet).toHaveBeenCalledWith(sessionId, expect.objectContaining({ scheduleId: 'task-1' }))
    })

    it('sends only the sanitized suffix of the last acknowledged immutable history', async () => {
        const id = 'delta'
        const SessionSet = vi.fn().mockResolvedValue('r1')
        const SessionSetDelta = vi.fn().mockResolvedValueOnce('r2').mockResolvedValueOnce('r3').mockResolvedValue('r4')
        setHostBridge({ SessionSet, SessionSetDelta, KVStoreGet: async () => null, KVStoreSet: async () => {} } as any)
        const save = () => savePersistedState(serializeAppState())
        const store = useMessageStore.getState()
        const head = assistant('head', id, 'done', 'large immutable history')
        const next = assistant('next', id, 'streaming', 'partial')
        store.appendEntry(head)
        await save()
        store.appendEntry(Object.assign({}, next, { scratch: 'never cross the bridge' }))
        await save()
        const done = assistant('next', id, 'done', 'complete')
        store.replaceEntry(done)
        await save()
        await save()
        expect(SessionSet).toHaveBeenCalledTimes(1)
        expect(SessionSetDelta).toHaveBeenNthCalledWith(1, id, expect.objectContaining({
            baseLength: 1, entryOffset: 1, expectedEntriesRevision: 'r1', entries: [next],
        }))
        expect(SessionSetDelta).toHaveBeenNthCalledWith(2, id, expect.objectContaining({
            baseLength: 2, entryOffset: 1, expectedEntriesRevision: 'r2', entries: [done],
        }))
        expect(SessionSetDelta).toHaveBeenNthCalledWith(3, id, expect.objectContaining({
            baseLength: 2, entryOffset: 2, expectedEntriesRevision: 'r3', entries: [],
        }))
        store.replaceEntry(assistant('head', id, 'done', 'edited'))
        await save()
        expect(SessionSet).toHaveBeenCalledTimes(2)
        expect(SessionSet.mock.calls[1][1].entries).toHaveLength(2)
        store.replaceSessionEntries(id, [head], { historyMutation: 'truncate' })
        await save()
        expect(SessionSet).toHaveBeenLastCalledWith(id, expect.objectContaining({ entries: [head], removedEntryIds: ['next'] }))
    })

    it('keeps an active assistant and ordered queued suffix incremental without authorizing old edits or removals', async () => {
        const id = 'queue-delta'
        const SessionSet = vi.fn().mockResolvedValue('full')
        const SessionSetDelta = vi.fn().mockResolvedValue('tail')
        setHostBridge({ SessionSet, SessionSetDelta } as any)
        const store = useMessageStore.getState()
        const save = () => saveSessionData(id, useMessageStore.getState().entriesBySession[id])
        const queued = (key: string, pendingStatus: 'steer' | 'queue'): ConversationEntry => ({
            kind: 'user', id: key, sessionId: id, createdAt: 100, version: 1, pendingStatus,
            content: [{ type: 'text', text: key }],
        })
        const old = Array.from({ length: 600 }, (_, index) => assistant('old-' + index, id, 'done', 'immutable'))
        const first = queued('one', 'queue')
        const second = queued('two', 'steer')
        store.replaceSessionEntries(id, [...old, assistant('active', id, 'streaming', 'start'), first, second])
        await save()
        for (const status of ['streaming', 'done'] as const) {
            const answer = assistant('active', id, status, 'update ' + status)
            store.replaceEntry(answer)
            await save()
            expect(SessionSetDelta).toHaveBeenLastCalledWith(id, expect.objectContaining({
                baseLength: 603, entryOffset: 600, entries: [answer, first, second],
            }))
        }
        const tool: ConversationEntry = { id: 'tool', sessionId: id, kind: 'toolResult', version: 1, createdAt: 90,
            toolName: 'read', toolCallId: 'call', content: [], isError: false }
        store.replaceEntry(tool)
        await save()
        expect(SessionSetDelta).toHaveBeenLastCalledWith(id, expect.objectContaining({
            baseLength: 603, entryOffset: 601, entries: [tool, first, second],
        }))
        const next = assistant('next', id, 'streaming', 'next')
        store.replaceEntry(next)
        await save()
        expect(SessionSetDelta).toHaveBeenLastCalledWith(id, expect.objectContaining({
            baseLength: 604, entryOffset: 602, entries: [next, first, second],
        }))
        expect(SessionSet).toHaveBeenCalledOnce()
        store.replaceEntry(assistant('active', id, 'done', 'earlier edit'))
        await save()
        const rows = store.getEntriesSnapshot(id)
        store.replaceSessionEntries(id, [...rows.slice(0, -2), second, first])
        await save()
        store.removeEntry(id, 'one')
        await save()
        expect(SessionSet).toHaveBeenCalledTimes(4)
        expect(SessionSet).toHaveBeenLastCalledWith(id, expect.objectContaining({ removedEntryIds: ['one'] }))
    })

    it('never sends a suffix to an older host or accepts a mutable or duplicate baseline', async () => {
        const id = 'delta-legacy'
        const store = useMessageStore.getState()
        const head = assistant('h', id, 'done', 'head')
        const tail = assistant('t', id, 'done', 'tail')
        const SessionSet = vi.fn().mockResolvedValue('rev')
        const SessionSetDelta = vi.fn().mockRejectedValue(new Error('Unknown RPC method "session:setDelta"'))
        setHostBridge({ SessionSet, SessionSetDelta } as any)
        const save = () => saveSessionData(id, useMessageStore.getState().entriesBySession[id])
        store.appendEntry(head)
        await save()
        store.appendEntry(tail)
        await save()
        expect(SessionSetDelta).toHaveBeenCalledTimes(1)
        expect(SessionSet).toHaveBeenLastCalledWith(id, expect.objectContaining({ entries: [head, tail], expectedEntriesRevision: 'rev' }))
        const mutable = store.getEntries(id)
        const pending = saveSessionData(id, mutable)
        mutable.pop()
        await pending
        expect(SessionSet).toHaveBeenLastCalledWith(id, expect.objectContaining({ entries: [head, tail] }))
        store.replaceSessionEntries(id, [head, tail, head])
        await save()
        await save()
        expect(SessionSetDelta).toHaveBeenCalledTimes(1)
        expect(SessionSet).toHaveBeenLastCalledWith(id, expect.objectContaining({ entries: [head, tail, head] }))
    })

    it('omits acknowledged subagents on history-only deltas but persists new and changed workers', async () => {
        const id = 'delta-agents'
        const SessionSet = vi.fn().mockResolvedValue('base')
        const SessionSetDelta = vi.fn().mockResolvedValue('new')
        setHostBridge({ SessionSet, SessionSetDelta } as any)
        const store = useMessageStore.getState()
        const agent = { id: 'worker', name: 'Worker', parentSessionId: id, sessionId: 'child', modelId: 'm',
            createdAt: 1, updatedAt: 2, status: 'running' as const, icon: 'atom' as const, color: 'blue' }
        useSubAgentStore.setState({ agents: [agent] })
        const save = () => saveSessionData(id, useMessageStore.getState().entriesBySession[id])
        store.appendEntry(assistant('h', id, 'done', 'head'))
        await save()
        expect(SessionSet.mock.calls[0][1].subAgents).toHaveLength(1)
        store.appendEntry(assistant('t', id, 'streaming', 'partial'))
        await save()
        expect(SessionSetDelta.mock.calls[0][1].subAgents).toBeUndefined()
        useSubAgentStore.setState({ agents: [{ ...agent, updatedAt: 3, status: 'completed', lastMessage: 'done' }] })
        await save()
        expect(SessionSetDelta.mock.calls[1][1].subAgents).toMatchObject([{ id: 'worker', lastMessage: 'done' }])
        useSubAgentStore.setState({ agents: [agent, { ...agent, id: 'other', sessionId: 'child-2' }] })
        await save()
        expect(SessionSetDelta.mock.calls[2][1].subAgents).toHaveLength(2)
    })

    it.each(['remove', 'patch', 'hydrate', 'replace'] as const)('releases the acknowledged snapshot after %s evicts or replaces its owner', async (action) => {
        const id = 'cached-' + action
        const store = useMessageStore.getState()
        const SessionSet = vi.fn().mockResolvedValue('saved')
        const SessionSetDelta = vi.fn().mockResolvedValue('delta')
        setHostBridge({ SessionSet, SessionSetDelta } as any)
        useMessageStore.setState({ maxCachedSessions: 1 })
        setProtectedSessionPredicate((sessionId) => sessionId === id)
        try {
            store.appendEntry(assistant('head', id, 'done', 'history'))
            const previous = useMessageStore.getState().entriesBySession[id]
            await saveSessionData(id, previous)
            store.appendEntry(assistant('answer', 'active', 'done', 'complete'))
            store.appendEntry({ kind: 'user', sessionId: 'active', id: 'next', createdAt: 2, pendingStatus: 'queue', content: [] })
            expect(useMessageStore.getState().entriesBySession[id]).toBe(previous)
            setProtectedSessionPredicate(null)
            if (action === 'remove') store.removeEntry('active', 'next')
            if (action === 'patch') store.patchMessage('active', 'answer', { content: 'updated' })
            if (action === 'hydrate') store.hydrate({})
            if (action === 'replace') store.hydrate({ [id]: [assistant('other', id, 'done', 'replacement')] })
            expect(useMessageStore.getState().entriesBySession[id]).not.toBe(previous)
            // Even a caller retaining the old frozen snapshot can no longer use it as a delta base.
            await saveSessionData(id, previous)
            expect(SessionSetDelta).not.toHaveBeenCalled()
            expect(SessionSet).toHaveBeenCalledTimes(2)
        } finally {
            setProtectedSessionPredicate(null)
            useMessageStore.setState({ maxCachedSessions: store.maxCachedSessions })
        }
    })

    it.each([false, true])('only confirms an unchanged JSON history after application startup (migrated: %s)', async (migrated) => {
        const id = 'preload'
        const SessionSet = vi.fn().mockResolvedValue('full')
        const SessionSetDelta = vi.fn().mockResolvedValue('delta')
        const entries = [
            { id: 'user', sessionId: id, kind: 'user', version: 1, createdAt: 1, content: [{ type: 'text', text: 'start' }] },
            { ...assistant('answer', id, migrated ? 'streaming' : 'done', 'reply'), content: [
                { type: 'thinking', thinking: 'reasoning' }, { type: 'text', text: 'reply', signature: 'preserved' },
            ] },
        ]
        setHostBridge({
            KVStoreGet: async () => null, KVStoreSet: async () => {}, SessionSet, SessionSetDelta,
            SessionListSessions: async () => [{ id, title: 'Preloaded', createdAt: 1, updatedAt: 2, pinned: false }],
            SessionGet: async () => ({ entries, entriesRevision: 'saved' }),
        } as any)
        const state = await loadPersistedState()
        expect(state?.currentSessionId).toBe(id)
        applyPersistedState(state!)
        const tail = assistant('new', id, 'done', 'next')
        useMessageStore.getState().appendEntry(tail)
        await saveSessionData(id, useMessageStore.getState().entriesBySession[id])
        if (migrated) {
            expect(SessionSetDelta).not.toHaveBeenCalled()
            expect(SessionSet.mock.calls[0][1].entries[1]).toMatchObject({ status: 'aborted' })
        } else {
            expect(SessionSetDelta).toHaveBeenCalledWith(id, expect.objectContaining({
                expectedEntriesRevision: 'saved', entryOffset: 2, baseLength: 2, entries: [tail],
            }))
            expect(SessionSet).not.toHaveBeenCalled()
            expect(useMessageStore.getState().getEntriesSnapshot(id).slice(0, 2)).toStrictEqual(entries)
        }
    })

    it('can use an exact hydrated history for the first delta but never a migrated or merged prefix', async () => {
        const SessionSet = vi.fn().mockResolvedValue('saved')
        const SessionSetDelta = vi.fn().mockResolvedValue('updated')
        const SessionGet = vi.fn(async (id: string) => ({ entriesRevision: 'loaded', entries: [
            { ...assistant('head', id, 'done', 'stored'), ...(id === 'legacy' ? { runtimeField: true } : {}) },
        ] }))
        setHostBridge({ SessionSet, SessionSetDelta, SessionGet } as any)
        for (const id of ['cold', 'strict', 'legacy', 'merged']) {
            const store = useMessageStore.getState()
            if (id === 'merged') store.appendEntry(assistant('head', id, 'done', 'local'))
            if (id === 'strict') await ensureSessionLoadedStrict(id)
            else await ensureSessionLoaded(id)
            const tail = assistant('answer', id, 'done', 'reply')
            store.appendEntry(tail)
            await saveSessionData(id, useMessageStore.getState().entriesBySession[id])
            if (id === 'cold' || id === 'strict') {
                expect(SessionSetDelta).toHaveBeenCalledWith(id, expect.objectContaining({
                    expectedEntriesRevision: 'loaded', entryOffset: 1, baseLength: 1, entries: [tail],
                }))
            } else {
                expect(SessionSet).toHaveBeenCalledWith(id, expect.objectContaining({ entries: [
                    assistant('head', id, 'done', id === 'merged' ? 'local' : 'stored'), tail,
                ] }))
            }
        }
    })

    it('uses the complete snapshot when the remote capability broker predates delta support', async () => {
        const id = 'legacy-broker'
        const SessionSet = vi.fn().mockResolvedValue('full')
        const SessionSetDelta = vi.fn().mockRejectedValue(new Error('Unknown capability method: session:setDelta'))
        setHostBridge({ SessionSet, SessionSetDelta } as any)
        const store = useMessageStore.getState()
        store.appendEntry(assistant('h', id, 'done', 'head'))
        await saveSessionData(id, useMessageStore.getState().entriesBySession[id])
        store.appendEntry(assistant('t', id, 'done', 'tail'))
        await saveSessionData(id, useMessageStore.getState().entriesBySession[id])
        expect(SessionSetDelta).toHaveBeenCalledOnce()
        expect(SessionSet.mock.calls[1][1]).toMatchObject({ entries: store.getEntries(id), expectedEntriesRevision: 'full' })
    })

    it('advances the delta base to the sent snapshot, never the live state at acknowledgment', async () => {
        const id = 'delta-inflight'
        const store = useMessageStore.getState()
        let finish!: (revision: string) => void
        const SessionSet = vi.fn().mockResolvedValue('r1')
        const SessionSetDelta = vi.fn().mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve }))
            .mockResolvedValue('r3')
        setHostBridge({ SessionSet, SessionSetDelta } as any)
        const save = () => saveSessionData(id, useMessageStore.getState().entriesBySession[id])
        store.appendEntry(assistant('h', id, 'done', 'head'))
        await save()
        store.appendEntry(assistant('t', id, 'streaming', 'partial'))
        const pending = save()
        await flushWrites()
        expect(SessionSetDelta).toHaveBeenCalledOnce()
        const latest = assistant('t', id, 'done', 'final')
        store.replaceEntry(latest)
        finish('r2')
        await pending
        await save()
        expect(SessionSetDelta).toHaveBeenLastCalledWith(id, expect.objectContaining({ entries: [latest], expectedEntriesRevision: 'r2' }))
        store.removeSessionMessages(id)
        store.appendEntry(latest)
        await save()
        expect(SessionSet).toHaveBeenCalledTimes(2)
        markRemoteSessionDeleted(id)
        await save()
        expect(SessionSetDelta).toHaveBeenCalledTimes(2)
    })

    it('uses the complete local snapshot to resolve a delta conflict, without blind retries', async () => {
        const id = 'delta-conflict'
        const head = assistant('h', id, 'done', 'head')
        const tail = assistant('t', id, 'done', 'tail')
        const reply = assistant('remote', id, 'done', 'remote reply')
        const SessionSet = vi.fn().mockResolvedValue('r1')
        const SessionSetDelta = vi.fn().mockRejectedValue(new Error('SESSION_HISTORY_CONFLICT'))
        const SessionGet = vi.fn().mockResolvedValue({ entriesRevision: 'remote', entries: [head, tail, reply] })
        setHostBridge({ SessionSet, SessionSetDelta, SessionGet } as any)
        const store = useMessageStore.getState()
        store.replaceSessionEntries(id, [head, tail])
        const save = () => saveSessionData(id, useMessageStore.getState().entriesBySession[id])
        await save()
        await save()
        expect(SessionSetDelta).toHaveBeenCalledOnce()
        expect(SessionSet).toHaveBeenCalledOnce()
        expect(store.getEntries(id)).toEqual([head, tail, reply])
        expect(useUiStore.getState().toasts).toEqual([])
    })

  it('passes the read baseline and explicit removals for retry and clear, advancing after each save', async () => {
    const sessionId = 'save-edit'
    const entries = [assistant('keep', sessionId, 'done', 'keep'), assistant('retry', sessionId, 'done', 'retry')]
    const SessionSet = vi.fn().mockResolvedValueOnce('revision-2').mockResolvedValueOnce('revision-3')
    setHostBridge({ SessionGet: vi.fn(async () => ({ entries, entriesRevision: 'revision-1' })), SessionSet } as any)
    await ensureSessionLoaded(sessionId)
    useMessageStore.getState().replaceSessionEntries(sessionId, [entries[0]], { historyMutation: 'truncate' })
    await saveSessionData(sessionId, useMessageStore.getState().getEntries(sessionId))
    expect(SessionSet).toHaveBeenNthCalledWith(1, sessionId, expect.objectContaining({
      entries: [entries[0]], expectedEntriesRevision: 'revision-1', removedEntryIds: ['retry'],
    }))
    useMessageStore.getState().replaceSessionEntries(sessionId, [], { historyMutation: 'truncate' })
    await saveSessionData(sessionId, [])
    expect(SessionSet).toHaveBeenNthCalledWith(2, sessionId, expect.objectContaining({
      entries: [], expectedEntriesRevision: 'revision-2', removedEntryIds: ['keep'],
    }))
  })

  it('serializes overlapping writes so the second save uses the acknowledged revision', async () => {
    const sessionId = 'save-order'
    const entry = assistant('entry', sessionId, 'done', 'entry')
    let finishFirst!: (revision: string) => void
    const SessionSet = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
      .mockResolvedValueOnce('revision-2')
    setHostBridge({ SessionSet } as any)
    const first = saveSessionData(sessionId, [entry])
    const second = saveSessionData(sessionId, [entry])
    await flushWrites()
    expect(SessionSet).toHaveBeenCalledTimes(1)
    finishFirst('revision-1')
    await Promise.all([first, second])
    expect(SessionSet).toHaveBeenNthCalledWith(2, sessionId, expect.objectContaining({ expectedEntriesRevision: 'revision-1' }))
  })

  it('preserves a host-appended reply through a real SQLite revision conflict', async () => {
    const { SessionDatabaseService } = await vi.importActual<{ SessionDatabaseService: new (options: { dbPath: string }) => any }>(
      '../../../../plugins/bundled/cpa.core.session-manager/main/sessionDatabaseService',
    )
    const db = new SessionDatabaseService({ dbPath: ':memory:' })
    try {
      const id = 'sqlite-prefix-forward'
      const prompt = assistant('prompt', id, 'done', 'question')
      const answer = assistant('answer', id, 'done', 'answer')
      const baseline = await db.set(id, { id, entries: [prompt] })
      setHostBridge({ SessionGet: (sessionId: string) => db.get(sessionId),
        SessionSet: (sessionId: string, data: unknown) => db.set(sessionId, data) } as any)
      await ensureSessionLoaded(id)
      await db.set(id, { id, entries: [prompt, answer], expectedEntriesRevision: baseline })
      await saveSessionData(id, [prompt])
      expect(useMessageStore.getState().getEntries(id)).toEqual([prompt, answer])
      expect((await db.get(id))?.entries).toEqual([prompt, answer])
      expect(await db.list()).toEqual([id])
      expect(useUiStore.getState().toasts).toEqual([])
    } finally {
      db.close()
    }
  })

  it('silently fast-forwards a saved prefix and uses the new revision for subsequent writes', async () => {
    const id = 'prefix-forward'
    const prompt = assistant('prompt', id, 'done', 'question')
    const answer = assistant('answer', id, 'done', 'answer')
    let disk = { entries: [prompt], entriesRevision: 'r1' }
    const SessionSet = vi.fn().mockRejectedValueOnce(new Error('SESSION_HISTORY_CONFLICT')).mockResolvedValue('r3')
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet } as any)
    await ensureSessionLoaded(id)
    disk = { entries: [prompt, answer], entriesRevision: 'r2' }
    await saveSessionData(id, [prompt])
    expect(useMessageStore.getState().getEntries(id)).toEqual([prompt, answer])
    expect(SessionSet).toHaveBeenCalledTimes(1)
    expect(useUiStore.getState().toasts).toEqual([])
    await saveSessionData(id, [prompt, answer])
    expect(SessionSet).toHaveBeenLastCalledWith(id, expect.objectContaining({
      entries: [prompt, answer], expectedEntriesRevision: 'r2',
    }))
  })

  it('retries a local metadata edit once with complete remote history', async () => {
    const id = 'prefix-metadata'
    const prompt = assistant('prompt', id, 'done', 'question')
    const answer = assistant('answer', id, 'done', 'answer')
    let disk = { entries: [prompt], entriesRevision: 'r1' }
    const SessionSet = vi.fn().mockRejectedValueOnce(new Error('SESSION_HISTORY_CONFLICT')).mockResolvedValue('r3')
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet } as any)
    await ensureSessionLoaded(id)
    bindPersistence({ debounceMs: 100000 })
    withSuppressedPersistence(() => useSessionStore.setState({ sessions: [
      { id, title: 'Old', pinned: false, createdAt: 1, updatedAt: 1 },
    ] }))
    useSessionStore.setState({ sessions: useSessionStore.getState().sessions.map((session) =>
      session.id === id ? { ...session, title: 'Local title', pinned: true } : session) })
    disk = { entries: [prompt, answer], entriesRevision: 'r2' }
    await saveSessionData(id, [prompt])
    expect(SessionSet).toHaveBeenCalledTimes(2)
    expect(SessionSet).toHaveBeenLastCalledWith(id, expect.objectContaining({
      entries: [prompt, answer], expectedEntriesRevision: 'r2', title: 'Local title', pinned: true,
    }))
    expect(useSessionStore.getState().sessions.find((session) => session.id === id)?.title).toBe('Local title')
    expect(useUiStore.getState().toasts).toEqual([])
  })

  it('compares all canonical fields, ignoring object key order but not array order', () => {
    const id = 'canonical-prefix'
    const prompt = assistant('same', id, 'done', 'answer') as AssistantEntry
    const local = { ...prompt, content: [{ type: 'toolCall', id: 'call', name: 'test', arguments: { a: 1, b: [1, 2] } }] } as unknown as ConversationEntry
    const remote = { ...prompt, content: [{ type: 'toolCall', id: 'call', name: 'test', arguments: { b: [1, 2], a: 1 } }] } as unknown as ConversationEntry
    const tail = assistant('tail', id, 'done', 'done')
    expect(isCanonicalHistoryPrefix([local], [remote, tail])).toBe(true)
    expect(isCanonicalHistoryPrefix([local], [{ ...remote, content: [{ type: 'toolCall', id: 'call', name: 'test', arguments: { b: [2, 1], a: 1 } }] } as unknown as ConversationEntry, tail])).toBe(false)
    expect(isCanonicalHistoryPrefix([prompt], [{ ...prompt, status: 'streaming' }, tail])).toBe(false)
    expect(isCanonicalHistoryPrefix([prompt], [prompt, { ...tail, id: 'same' }])).toBe(false)
  })

  it.each([
    [{ type: 'image', data: 'a', mimeType: 'image/png' }, { type: 'image', data: 'b', mimeType: 'image/png' }],
    [{ type: 'thinking', thinking: 'reason', signature: 'sig-a' }, { type: 'thinking', thinking: 'reason', signature: 'sig-b' }],
    [{ type: 'text', text: 'first' }, { type: 'text', text: 'different' }],
  ])('rejects a same-ID prefix whose persisted content differs (%j)', (left, right) => {
    const id = 'semantic-prefix'
    const entry = assistant('entry', id, 'done', 'text')
    const local = { ...entry, content: [left] } as ConversationEntry
    const remote = { ...entry, content: [right] } as ConversationEntry
    expect(isCanonicalHistoryPrefix([local], [remote, assistant('tail', id, 'done', 'tail')])).toBe(false)
  })

  it('does not fast-forward a shortened baseline, even when the remote suffix matches', async () => {
    const id = 'shortened-prefix'
    const first = assistant('first', id, 'done', 'first')
    const second = assistant('second', id, 'done', 'second')
    const tail = assistant('tail', id, 'done', 'tail')
    let disk = { entries: [first, second], entriesRevision: 'r1' }
    const SessionSet = vi.fn().mockRejectedValue(new Error('SESSION_HISTORY_CONFLICT'))
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet } as any)
    await ensureSessionLoaded(id)
    useMessageStore.getState().replaceSessionEntries(id, [first])
    disk = { entries: [first, second, tail], entriesRevision: 'r2' }
    await expect(saveSessionData(id, [first])).rejects.toThrow('SESSION_HISTORY_CONFLICT')
    expect(useMessageStore.getState().getEntries(id)).toEqual([first])
  })

  it('discards an already queued stale prefix after a successful fast-forward', async () => {
    const id = 'queued-prefix'
    const prompt = assistant('prompt', id, 'done', 'question')
    const answer = assistant('answer', id, 'done', 'answer')
    let disk = { entries: [prompt], entriesRevision: 'r1' }
    let rejectWrite!: (error: Error) => void
    const SessionSet = vi.fn(() => new Promise<string>((_resolve, reject) => { rejectWrite = reject }))
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet } as any)
    await ensureSessionLoaded(id)
    const first = saveSessionData(id, [prompt])
    const queued = saveSessionData(id, [prompt])
    await flushWrites()
    disk = { entries: [prompt, answer], entriesRevision: 'r2' }
    rejectWrite(new Error('SESSION_HISTORY_CONFLICT'))
    await Promise.all([first, queued])
    expect(useMessageStore.getState().getEntries(id)).toEqual([prompt, answer])
    expect(SessionSet).toHaveBeenCalledTimes(1)
  })

  it('protects a deletion made during the conflict read instead of restoring the removed entry', async () => {
    const id = 'forward-delete-race'
    const prompt = assistant('prompt', id, 'done', 'question')
    const answer = assistant('answer', id, 'done', 'answer')
    let resolveRead!: (snapshot: unknown) => void
    const SessionGet = vi.fn().mockResolvedValueOnce({ entries: [prompt], entriesRevision: 'r1' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve }))
    setHostBridge({ SessionGet, SessionSet: vi.fn().mockRejectedValue(new Error('SESSION_HISTORY_CONFLICT')) } as any)
    await ensureSessionLoaded(id)
    const save = saveSessionData(id, [prompt])
    await vi.waitFor(() => expect(SessionGet).toHaveBeenCalledTimes(2))
    useMessageStore.getState().removeEntry(id, prompt.id)
    resolveRead({ entries: [prompt, answer], entriesRevision: 'r2' })
    await expect(save).rejects.toThrow('SESSION_HISTORY_PENDING')
    expect(useMessageStore.getState().getEntries(id)).toEqual([])
  })

  it('defers a conflict if a local edit arrives while the remote snapshot is in flight', async () => {
    const id = 'forward-read-race'
    const prompt = assistant('prompt', id, 'done', 'question')
    const answer = assistant('answer', id, 'done', 'answer')
    let resolveRead!: (snapshot: unknown) => void
    const SessionGet = vi.fn().mockResolvedValueOnce({ entries: [prompt], entriesRevision: 'r1' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve }))
    setHostBridge({ SessionGet, SessionSet: vi.fn().mockRejectedValue(new Error('SESSION_HISTORY_CONFLICT')) } as any)
    await ensureSessionLoaded(id)
    const save = saveSessionData(id, [prompt])
    await vi.waitFor(() => expect(SessionGet).toHaveBeenCalledTimes(2))
    useMessageStore.getState().appendEntry(assistant('local', id, 'done', 'new edit'))
    resolveRead({ entries: [prompt, answer], entriesRevision: 'r2' })
    await expect(save).rejects.toThrow('SESSION_HISTORY_PENDING')
    expect(useMessageStore.getState().getEntries(id).map((entry) => entry.id)).toEqual(['prompt', 'local'])
    expect(useUiStore.getState().toasts).toEqual([])
  })

  it('uses a wake barrier to read the complete idle history without writing it back', async () => {
    const id = 'wake-forward'
    const prompt = assistant('prompt', id, 'done', 'question')
    const answer = assistant('answer', id, 'done', 'answer')
    let disk = { entries: [prompt], entriesRevision: 'r1' }
    const SessionSet = vi.fn().mockResolvedValue('r3')
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet } as any)
    await ensureSessionLoaded(id)
    disk = { entries: [prompt, answer], entriesRevision: 'r2' }
    await fastForwardSessionOnWake(id, Promise.resolve(true))
    expect(useMessageStore.getState().getEntries(id)).toEqual([prompt, answer])
    expect(SessionSet).not.toHaveBeenCalled()
    await saveSessionData(id, [prompt, answer])
    expect(SessionSet).toHaveBeenLastCalledWith(id, expect.objectContaining({ expectedEntriesRevision: 'r2' }))
  })

  it('fast-forwards an unversioned browser user entry after a save conflict', async () => {
    const id = 'unversioned-conflict'
    const prompt = { id: 'prompt', sessionId: id, kind: 'user' as const, createdAt: 1,
      content: [{ type: 'text' as const, text: 'question' }] } as ConversationEntry
    const answer = assistant('answer', id, 'done', 'answer')
    let disk = { entries: [] as ConversationEntry[], entriesRevision: 'r0' }
    const SessionSet = vi.fn().mockResolvedValueOnce('r1').mockRejectedValueOnce(new Error('SESSION_HISTORY_CONFLICT'))
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet } as any)
    await ensureSessionLoaded(id)
    useMessageStore.getState().appendEntry(prompt)
    await saveSessionData(id, [prompt])
    disk = { entries: [{ ...prompt, version: 1 }, answer], entriesRevision: 'r2' }
    await expect(saveSessionData(id, [prompt])).resolves.toBeUndefined()
    expect(useMessageStore.getState().getEntries(id)).toHaveLength(2)
  })

  it('refreshes an unversioned browser prompt on wake', async () => {
    const id = 'unversioned-wake'
    const prompt = { id: 'prompt', sessionId: id, kind: 'user' as const, createdAt: 1,
      content: [{ type: 'text' as const, text: 'question' }] } as ConversationEntry
    let disk = { entries: [] as ConversationEntry[], entriesRevision: 'r0' }
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet: vi.fn().mockResolvedValue('r1') } as any)
    await ensureSessionLoaded(id)
    useMessageStore.getState().appendEntry(prompt)
    await saveSessionData(id, [prompt])
    disk = { entries: [{ ...prompt, version: 1 }, assistant('answer', id, 'done', 'answer')], entriesRevision: 'r2' }
    await fastForwardSessionOnWake(id)
    expect(useMessageStore.getState().getEntries(id)).toHaveLength(2)
  })

  it('rejects the wake barrier after repeated deferred history reads', async () => {
    const id = 'repeated-deferred-wake'
    const entry = assistant('p', id, 'done', 'old')
    const SessionGet = vi.fn()
      .mockResolvedValueOnce({ entries: [entry], entriesRevision: 'r1' })
      .mockImplementation(async () => {
        useSessionStore.getState().renameSession(id, `edit-${SessionGet.mock.calls.length}`)
        return { entries: [entry, assistant('answer', id, 'done', 'remote')], entriesRevision: 'r2' }
      })
    setHostBridge({ SessionGet } as any)
    await ensureSessionLoaded(id)
    bindPersistence({ debounceMs: 100000 })
    withSuppressedPersistence(() => useSessionStore.setState({ sessions: [
      { id, title: 'Original', pinned: false, createdAt: 1, updatedAt: 1 },
    ] }))
    const wake = fastForwardSessionOnWake(id)
    await expect(wake).rejects.toThrow('SESSION_HISTORY_PENDING')
    await expect(awaitSessionWakeBarrier(id)).rejects.toThrow('pending retry')
    expect(SessionGet).toHaveBeenCalledTimes(4)
    expect(useMessageStore.getState().getEntries(id)).toEqual([entry])
  })

  it('retries an initial wake read invalidated by a metadata edit', async () => {
    const id = 'unloaded-deferred-wake'
    const entry = assistant('p', id, 'done', 'remote')
    const SessionGet = vi.fn().mockImplementationOnce(async () => {
      useSessionStore.getState().renameSession(id, 'Edited while reading')
      return { entries: [entry], entriesRevision: 'r1' }
    }).mockResolvedValue({ entries: [entry], entriesRevision: 'r1' })
    setHostBridge({ SessionGet } as any)
    bindPersistence({ debounceMs: 100000 })
    withSuppressedPersistence(() => useSessionStore.setState({ sessions: [
      { id, title: 'Original', pinned: false, createdAt: 1, updatedAt: 1 },
    ] }))
    await fastForwardSessionOnWake(id)
    expect(SessionGet).toHaveBeenCalledTimes(2)
    expect(useMessageStore.getState().getEntries(id)).toEqual([entry])
  })

  it('rejects the send barrier when the history read fails', async () => {
    const id = 'failed-wake-read'
    const old = assistant('p', id, 'done', 'old')
    const SessionGet = vi.fn().mockResolvedValueOnce({ entries: [old], entriesRevision: 'r1' })
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValue({ entries: [old], entriesRevision: 'r1' })
    setHostBridge({ SessionGet } as any)
    await ensureSessionLoaded(id)
    const wake = fastForwardSessionOnWake(id, Promise.resolve(true))
    const blocked = awaitSessionWakeBarrier(id)
    await expect(wake).rejects.toThrow('network unavailable')
    await expect(blocked).rejects.toThrow('network unavailable')
    await expect(awaitSessionWakeBarrier(id)).rejects.toThrow('pending retry')
    // A failed barrier must not poison a subsequent wake.
    await expect(fastForwardSessionOnWake(id)).resolves.toBeUndefined()
    await expect(awaitSessionWakeBarrier(id)).resolves.toBeUndefined()
  })

  it('discards a queued partial stream snapshot after a clean-mirror wake', async () => {
    const id = 'queued-stream-wake'
    const partial = assistant('p', id, 'streaming', 'partial')
    const complete = assistant('p', id, 'done', 'complete')
    let resolveRead!: (value: unknown) => void
    const SessionGet = vi.fn().mockResolvedValueOnce({ entries: [partial], entriesRevision: 'r1' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve }))
    const SessionSet = vi.fn().mockResolvedValue('r3')
    setHostBridge({ SessionGet, SessionSet } as any)
    await ensureSessionLoaded(id)
    const wake = fastForwardSessionOnWake(id)
    await vi.waitFor(() => expect(SessionGet).toHaveBeenCalledTimes(2))
    const queued = saveSessionData(id, [partial])
    resolveRead({ entries: [complete], entriesRevision: 'r2' })
    await Promise.all([wake, queued])
    expect(SessionSet.mock.calls.some(([, payload]) => payload.expectedEntriesRevision === 'r2' &&
      payload.entries[0].status === 'streaming')).toBe(false)
  })

  it('discards a queued longer snapshot after a clean-mirror truncation', async () => {
    const id = 'queued-clean-truncation'
    const first = assistant('first', id, 'done', 'keep')
    const removed = assistant('removed', id, 'done', 'old')
    let resolveRead!: (value: unknown) => void
    const SessionGet = vi.fn().mockResolvedValueOnce({ entries: [first, removed], entriesRevision: 'r1' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve }))
    const SessionSet = vi.fn().mockResolvedValue('r3')
    setHostBridge({ SessionGet, SessionSet } as any)
    await ensureSessionLoaded(id)
    const wake = fastForwardSessionOnWake(id)
    await vi.waitFor(() => expect(SessionGet).toHaveBeenCalledTimes(2))
    const queued = saveSessionData(id, [first, removed])
    resolveRead({ entries: [first], entriesRevision: 'r2' })
    await Promise.all([wake, queued])
    expect(useMessageStore.getState().getEntries(id)).toEqual([first])
    expect(SessionSet).not.toHaveBeenCalled()
  })

  it('does not acknowledge an edit newer than the saved queued snapshot', async () => {
    const id = 'queued-newer-edit'
    const old = assistant('p', id, 'streaming', 'old')
    const edited = assistant('p', id, 'streaming', 'local edit')
    const tail = assistant('answer', id, 'done', 'remote answer')
    let disk = { entries: [old], entriesRevision: 'r1' }
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet: vi.fn().mockResolvedValue('r2') } as any)
    await ensureSessionLoaded(id)
    bindPersistence({ debounceMs: 100000 })
    const queued = saveSessionData(id, [old])
    useMessageStore.getState().replaceSessionEntries(id, [edited])
    await queued
    disk = { entries: [old, tail], entriesRevision: 'r3' }
    await expect(fastForwardSessionOnWake(id)).rejects.toThrow('SESSION_HISTORY_PENDING')
    await expect(awaitSessionWakeBarrier(id)).rejects.toThrow('pending retry')
    expect(useMessageStore.getState().getEntries(id)[0]).toEqual(edited)
  })

  it('does not acknowledge a local edit made during the native-store await', async () => {
    const id = 'native-await-edit'
    const old = assistant('p', id, 'streaming', 'old')
    const edited = assistant('p', id, 'streaming', 'local edit')
    let disk = { entries: [old], entriesRevision: 'r1' }
    const SessionSet = vi.fn().mockResolvedValue('r2')
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet,
      KVStoreGet: vi.fn(), KVStoreSet: vi.fn().mockResolvedValue(undefined) } as any)
    await ensureSessionLoaded(id)
    bindPersistence({ debounceMs: 100000 })
    const queued = savePersistedState(serializeAppState())
    useMessageStore.getState().replaceSessionEntries(id, [edited])
    await queued
    expect(SessionSet).toHaveBeenCalledWith(id, expect.objectContaining({ entries: [old] }))
    disk = { entries: [assistant('p', id, 'done', 'remote newer')], entriesRevision: 'r3' }
    await expect(fastForwardSessionOnWake(id)).rejects.toThrow('SESSION_HISTORY_PENDING')
    await expect(awaitSessionWakeBarrier(id)).rejects.toThrow('pending retry')
    expect(useMessageStore.getState().getEntries(id)[0]).toEqual(edited)
  })

  it('does not pair a serialized old history with a fast-forwarded revision', async () => {
    const id = 'native-await-wake'
    const partial = assistant('p', id, 'done', 'partial')
    const complete = assistant('p', id, 'done', 'complete')
    let resolveRead!: (value: unknown) => void
    const SessionGet = vi.fn().mockResolvedValueOnce({ entries: [partial], entriesRevision: 'r1' })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve }))
    const SessionSet = vi.fn().mockResolvedValue('r3')
    setHostBridge({ SessionGet, SessionSet,
      KVStoreGet: vi.fn(), KVStoreSet: vi.fn().mockResolvedValue(undefined) } as any)
    await ensureSessionLoaded(id)
    const wake = fastForwardSessionOnWake(id)
    await vi.waitFor(() => expect(SessionGet).toHaveBeenCalledTimes(2))
    const snapshot = serializeAppState()
    const queued = savePersistedState(snapshot)
    resolveRead({ entries: [complete], entriesRevision: 'r2' })
    await Promise.all([wake, queued])
    expect(useMessageStore.getState().getEntries(id)).toEqual([complete])
    expect(SessionSet.mock.calls.some(([, payload]) => payload.expectedEntriesRevision === 'r2' &&
      payload.entries[0].content[0].text === 'partial')).toBe(false)
  })

  it('does not roll back completed persisted content with a queued stale stream snapshot (SQLite)', async () => {
    const { SessionDatabaseService } = await vi.importActual<{
      SessionDatabaseService: new (options: { dbPath: string }) => {
        get: (id: string) => Promise<{ entries: ConversationEntry[] }>
        set: (id: string, payload: Record<string, unknown>) => Promise<string>
        close: () => void
      }
    }>('../../../../plugins/bundled/cpa.core.session-manager/main/sessionDatabaseService')
    const db = new SessionDatabaseService({ dbPath: ':memory:' })
    try {
      const id = 'queued-sqlite-stream'
      const partial = assistant('p', id, 'streaming', 'partial')
      const complete = assistant('p', id, 'done', 'complete')
      const baseline = await db.set(id, { id, entries: [partial] })
      let readCount = 0
      let resolveRead!: () => void
      setHostBridge({
        SessionGet: async (sessionId: string) => {
          readCount += 1
          if (readCount === 2) await new Promise<void>((resolve) => { resolveRead = resolve })
          return db.get(sessionId)
        },
        SessionSet: (sessionId: string, payload: Record<string, unknown>) => db.set(sessionId, payload),
      } as any)
      await ensureSessionLoaded(id)
      await db.set(id, { id, entries: [complete], expectedEntriesRevision: baseline })
      const wake = fastForwardSessionOnWake(id)
      await vi.waitFor(() => expect(readCount).toBe(2))
      const queued = saveSessionData(id, [partial])
      resolveRead()
      await Promise.all([wake, queued])
      expect((await db.get(id))?.entries).toEqual([complete])
    } finally {
      db.close()
    }
  })

  it('propagates history conflicts without falling back to localStorage or acknowledging removals', async () => {
    const sessionId = 'save-conflict'
    const entry = assistant('remove', sessionId, 'done', 'remove')
    const SessionSet = vi.fn().mockRejectedValue(new Error('SESSION_HISTORY_CONFLICT'))
    const localWrite = vi.spyOn(Storage.prototype, 'setItem')
    setHostBridge({
      SessionGet: vi.fn(async () => ({ entries: [entry], entriesRevision: 'baseline' })),
      SessionSet,
      KVStoreGet: vi.fn(async () => null), KVStoreSet: vi.fn(async () => {}),
    } as any)
    await ensureSessionLoaded(sessionId)
    useMessageStore.getState().replaceSessionEntries(sessionId, [], { historyMutation: 'truncate' })
    await expect(savePersistedState(serializeAppState())).rejects.toThrow('SESSION_HISTORY_CONFLICT')
    expect(SessionSet).toHaveBeenCalledTimes(1)
    expect(localWrite).not.toHaveBeenCalled()
    await expect(saveSessionData(sessionId, [])).rejects.toThrow('SESSION_HISTORY_CONFLICT')
    expect(SessionSet).toHaveBeenLastCalledWith(sessionId, expect.objectContaining({
      expectedEntriesRevision: 'baseline', removedEntryIds: ['remove'],
    }))
    localWrite.mockRestore()
  })

  it('does not rebase merged live history onto a remote truncation', async () => {
    const sessionId = 'remote-truncation'
    const entries = [assistant('keep', sessionId, 'done', 'keep'), assistant('removed-remotely', sessionId, 'done', 'old')]
    const SessionGet = vi.fn()
      .mockResolvedValueOnce({ entries, entriesRevision: 'before-truncation' })
      .mockResolvedValueOnce({ entries: [entries[0]], entriesRevision: 'after-truncation' })
    const SessionSet = vi.fn().mockRejectedValue(new Error('SESSION_HISTORY_CONFLICT'))
    setHostBridge({ SessionGet, SessionSet } as any)
    await ensureSessionLoaded(sessionId)
    useSessionRunStore.getState().setRun(sessionId, {
      sessionId, runId: 'run', clientId: 'remote', status: 'running', updatedAt: 1,
    })
    invalidateSessionDiskCache(sessionId)
    await reloadSessionFromDisk(sessionId)
    await expect(saveSessionData(sessionId, useMessageStore.getState().getEntries(sessionId))).rejects.toThrow('SESSION_HISTORY_PENDING')
    expect(SessionSet).toHaveBeenLastCalledWith(sessionId, expect.objectContaining({ expectedEntriesRevision: 'before-truncation' }))
    useSessionRunStore.getState().clearRun(sessionId)
  })

  it('keeps a removal pending when an older queued snapshot still contains that entry', async () => {
    const sessionId = 'queued-removal'
    const entry = assistant('entry', sessionId, 'done', 'entry')
    const SessionSet = vi.fn().mockResolvedValueOnce('revision-2').mockResolvedValueOnce('revision-3')
    setHostBridge({ SessionGet: vi.fn(async () => ({ entries: [entry], entriesRevision: 'revision-1' })), SessionSet } as any)
    await ensureSessionLoaded(sessionId)
    const first = saveSessionData(sessionId, [entry])
    useMessageStore.getState().removeEntry(sessionId, entry.id)
    const second = saveSessionData(sessionId, [])
    await Promise.all([first, second])
    expect(SessionSet).toHaveBeenNthCalledWith(1, sessionId, expect.objectContaining({ removedEntryIds: [] }))
    expect(SessionSet).toHaveBeenNthCalledWith(2, sessionId, expect.objectContaining({ removedEntryIds: ['entry'], expectedEntriesRevision: 'revision-2' }))
  })

  it('does not authorize removals from ordinary replacements or terminal snapshots', async () => {
    const sessionId = 'partial-reconcile'
    const entries = [assistant('prefix', sessionId, 'done', 'prefix'), assistant('tail', sessionId, 'done', 'tail')]
    const SessionSet = vi.fn().mockResolvedValue('revision-2')
    setHostBridge({ SessionGet: vi.fn(async () => ({ entries, entriesRevision: 'revision-1' })), SessionSet } as any)
    await ensureSessionLoaded(sessionId)
    useMessageStore.getState().replaceSessionEntries(sessionId, [entries[1]])
    await saveSessionData(sessionId, [entries[1]])
    expect(SessionSet).toHaveBeenCalledWith(sessionId, expect.objectContaining({ removedEntryIds: [] }))
  })

  it('automatically rebases a conflicting local edit onto the latest remote revision without pushing a conflict toast', async () => {
    const sessionId = 'recover-conflict'
    const original = assistant('entry', sessionId, 'done', 'original')
    const remote = assistant('entry', sessionId, 'done', 'remote edit')
    const local = assistant('entry', sessionId, 'done', 'local edit')
    let disk = { entries: [original], entriesRevision: 'r1' }
    const KVStoreSet = vi.fn().mockResolvedValue(undefined)
    const SessionSet = vi.fn().mockRejectedValueOnce(new Error('SESSION_HISTORY_CONFLICT'))
      .mockResolvedValueOnce('r3').mockResolvedValueOnce('r4')
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet,
      KVStoreGet: vi.fn(async () => null), KVStoreSet } as any)
    await ensureSessionLoaded(sessionId)
    bindPersistence({ debounceMs: 100000 })
    useMessageStore.getState().replaceEntry(local)
    disk = { entries: [remote], entriesRevision: 'r2' }
    await expect(savePersistedState(serializeAppState())).resolves.toBeUndefined()
    expect(KVStoreSet).toHaveBeenCalledWith('app-state', expect.anything())
    expect(useUiStore.getState().toasts).toEqual([])
    expect(useSessionStore.getState().sessions.some((s) => s.title?.includes('History conflict copy'))).toBe(false)
    expect(SessionSet).toHaveBeenNthCalledWith(2, sessionId, expect.objectContaining({
      entries: [expect.objectContaining({ sessionId, content: (local as AssistantEntry).content })],
      expectedEntriesRevision: 'r2',
    }))
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([local])
    await saveSessionData(sessionId, [local])
    expect(SessionSet).toHaveBeenNthCalledWith(3, sessionId, expect.objectContaining({ expectedEntriesRevision: 'r3' }))
  })

  it('retains in-flight local edits during reload and automatically rebases them on conflict', async () => {
    const sessionId = 'inflight-reload-conflict'
    const original = assistant('entry', sessionId, 'done', 'original')
    const local = assistant('entry', sessionId, 'done', 'local edit')
    const remote = assistant('entry', sessionId, 'done', 'remote edit')
    let disk = { entries: [original], entriesRevision: 'r1' }
    let rejectWrite!: (error: Error) => void
    const SessionSet = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectWrite = reject }))
      .mockResolvedValue('r3')
    setHostBridge({ SessionGet: vi.fn(async () => disk), SessionSet } as any)
    await ensureSessionLoaded(sessionId)
    bindPersistence({ debounceMs: 100000 })
    useMessageStore.getState().replaceEntry(local)
    const save = saveSessionData(sessionId, [local])
    await flushWrites()
    disk = { entries: [remote], entriesRevision: 'r2' }
    await reloadSessionFromDisk(sessionId)
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([local])
    rejectWrite(new Error('SESSION_HISTORY_CONFLICT'))
    await expect(save).resolves.toBeUndefined()
    expect(SessionSet).toHaveBeenNthCalledWith(2, sessionId, expect.objectContaining({
      entries: [expect.objectContaining({ content: (local as AssistantEntry).content })],
      expectedEntriesRevision: 'r2',
    }))
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([local])
  })

  it.each([true, false])('adopts the remote subagent set during automatic conflict reconciliation (nonempty=%s)', async (nonempty) => {
    const sessionId = 'recover-subagents'
    const entry = assistant('entry', sessionId, 'done', 'entry')
    const oldAgent = { id: 'old-agent', sessionId: 'old-agent', parentSessionId: sessionId,
      name: 'Old', status: 'completed' as const, modelId: 'model', createdAt: 1, updatedAt: 1,
      color: '#9b7dff', icon: 'sparkle' as const }
    const remoteAgent = { ...oldAgent, id: 'remote-agent', sessionId: 'remote-agent', name: 'Remote' }
    const remoteAgents = nonempty ? [remoteAgent] : []
    const SessionSet = vi.fn().mockRejectedValueOnce(new Error('SESSION_HISTORY_CONFLICT')).mockResolvedValue('r3')
    setHostBridge({ SessionGet: vi.fn(async () => ({ entries: [entry], entriesRevision: 'r2', subAgents: remoteAgents })), SessionSet } as any)
    useMessageStore.getState().replaceSessionEntries(sessionId, [entry])
    useSubAgentStore.getState().setAgentsForParent(sessionId, [oldAgent])
    await expect(saveSessionData(sessionId, [entry])).resolves.toBeUndefined()
    expect(useSubAgentStore.getState().agents.filter((agent) => agent.parentSessionId === sessionId)).toEqual(remoteAgents)
    await saveSessionData(sessionId, [entry])
    const saved = SessionSet.mock.calls[SessionSet.mock.calls.length - 1][1]
    expect(saved.subAgents ?? []).toEqual(remoteAgents)
    expect(saved.expectedEntriesRevision).toBe('r2')
  })

  it('automatically merges remote prefix history when saving an evicted subagent session without baseline', async () => {
    const sessionId = '03790007-1eef-48e1-ba27-65539c59c59c'
    const prefix0 = { ...assistant('e0', sessionId, 'done', 'turn 1'), createdAt: 10 }
    const prefix1 = { ...assistant('e1', sessionId, 'done', 'turn 2'), createdAt: 20 }
    const tail2 = { ...assistant('e2', sessionId, 'done', 'turn 3 after eviction'), createdAt: 30 }
    const SessionSet = vi.fn()
      .mockRejectedValueOnce(new Error('SESSION_HISTORY_CONFLICT: A complete history baseline is required'))
      .mockResolvedValueOnce('r2')
    setHostBridge({
      SessionSet,
      SessionGet: vi.fn(async () => ({ entries: [prefix0, prefix1], entriesRevision: 'r1' })),
    } as any)
    useMessageStore.getState().replaceSessionEntries(sessionId, [tail2])
    await expect(saveSessionData(sessionId, [tail2])).resolves.toBeUndefined()
    expect(SessionSet).toHaveBeenNthCalledWith(2, sessionId, expect.objectContaining({
      entries: [prefix0, prefix1, tail2],
      expectedEntriesRevision: 'r1',
    }))
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([prefix0, prefix1, tail2])
    expect(useUiStore.getState().toasts).toEqual([])
  })

  it('propagates storage error and preserves local removal intent if automatic rebase write fails', async () => {
    const sessionId = 'failed-rebase'
    const entry = assistant('entry', sessionId, 'done', 'original')
    const remote = assistant('remote', sessionId, 'done', 'remote')
    const SessionGet = vi.fn()
      .mockResolvedValueOnce({ entries: [entry], entriesRevision: 'r1' })
      .mockResolvedValueOnce({ entries: [entry, remote], entriesRevision: 'r2' })
    const SessionSet = vi.fn().mockRejectedValueOnce(new Error('SESSION_HISTORY_CONFLICT'))
      .mockRejectedValueOnce(new Error('disk full'))
    setHostBridge({ SessionGet, SessionSet } as any)
    await ensureSessionLoaded(sessionId)
    useMessageStore.getState().replaceSessionEntries(sessionId, [], { historyMutation: 'truncate' })
    await expect(saveSessionData(sessionId, [])).rejects.toThrow('disk full')
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([])
    expect(hasUnsavedSessionHistory(sessionId)).toBe(true)
    expect(useSessionStore.getState().sessions).toEqual([])
  })

  it('does not overwrite newer local edits made while an automatic rebase write is in flight', async () => {
    const sessionId = 'rebase-race'
    const remote = assistant('entry', sessionId, 'done', 'remote')
    const entry = assistant('entry', sessionId, 'done', 'local')
    let finishRebase!: (revision: string) => void
    const SessionSet = vi.fn().mockRejectedValueOnce(new Error('SESSION_HISTORY_CONFLICT'))
      .mockImplementationOnce(() => new Promise((resolve) => { finishRebase = resolve }))
    setHostBridge({ SessionGet: vi.fn(async () => ({ entries: [remote], entriesRevision: 'r1' })), SessionSet } as any)
    bindPersistence({ debounceMs: 100000 })
    useMessageStore.getState().replaceEntry(entry)
    const save = saveSessionData(sessionId, [entry])
    await vi.waitFor(() => expect(SessionSet).toHaveBeenCalledTimes(2))
    const changed = assistant('entry', sessionId, 'done', 'new local edit')
    useMessageStore.getState().replaceEntry(changed)
    finishRebase('r2')
    await expect(save).resolves.toBeUndefined()
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([changed])
    expect(hasUnsavedSessionHistory(sessionId)).toBe(true)
  })

  it('invalidates queued writes and waits for the in-flight write before deleting', async () => {
    const sessionId = 'delete-queue'
    const entry = assistant('entry', sessionId, 'done', 'old')
    let finishWrite!: (revision: string) => void
    const SessionSet = vi.fn(() => new Promise((resolve) => { finishWrite = resolve }))
    const SessionDelete = vi.fn().mockResolvedValue(undefined)
    setHostBridge({ SessionSet, SessionDelete, SessionGet: vi.fn().mockResolvedValue(null) } as any)
    const first = saveSessionData(sessionId, [entry])
    const queued = saveSessionData(sessionId, [entry])
    await flushWrites()
    const deletion = deleteSessionEntries(sessionId)
    expect(SessionDelete).not.toHaveBeenCalled()
    finishWrite('r1')
    await Promise.all([first, queued, deletion])
    await saveSessionData(sessionId, [entry])
    expect(SessionSet).toHaveBeenCalledTimes(1)
    expect(SessionDelete).toHaveBeenCalledWith(sessionId)
  })

  it('retains pending removals and in-flight histories under LRU pressure after switching sessions', async () => {
    const previousLimit = useMessageStore.getState().maxCachedSessions
    setProtectedSessionPredicate(hasUnsavedSessionHistory)
    useMessageStore.setState({ maxCachedSessions: 1 })
    try {
      const sessionId = 'background-edit'
      const entry = assistant('remove', sessionId, 'done', 'remove')
      let finishWrite!: (revision: string) => void
      const SessionSet = vi.fn(() => new Promise((resolve) => { finishWrite = resolve }))
      setHostBridge({ SessionGet: vi.fn(async () => ({ entries: [entry], entriesRevision: 'r1' })), SessionSet } as any)
      await ensureSessionLoaded(sessionId)
      useMessageStore.getState().removeEntry(sessionId, entry.id)
      useMessageStore.getState().replaceSessionEntries('foreground', [assistant('other', 'foreground', 'done', 'other')])
      expect(useMessageStore.getState().entriesBySession[sessionId]).toEqual([])
      const save = saveSessionData(sessionId, [])
      await flushWrites()
      useMessageStore.getState().replaceSessionEntries('another', [])
      expect(useMessageStore.getState().entriesBySession[sessionId]).toEqual([])
      expect(SessionSet).toHaveBeenCalledWith(sessionId, expect.objectContaining({ removedEntryIds: ['remove'], expectedEntriesRevision: 'r1' }))
      finishWrite('r2')
      await save
      expect(hasUnsavedSessionHistory(sessionId)).toBe(false)
    } finally {
      setProtectedSessionPredicate(null)
      useMessageStore.setState({ maxCachedSessions: previousLimit })
    }
  })

  it('normalizes a missing Web Server password to empty string', () => {
    const legacy = serializeAppState()
    legacy.settings = {
      ...legacy.settings,
      webServer: {
        enabled: true,
        host: '0.0.0.0',
        port: 18080,
      },
    } as typeof legacy.settings

    applyPersistedState(legacy)

    expect(useSettingsStore.getState().settings.webServer).toEqual({
      enabled: true,
      host: '0.0.0.0',
      port: 18080,
      password: '',
    })
  })

  it('serializes and hydrates the exact Web Server password', () => {
    useSettingsStore.getState().setWebServer({ password: '  lan secret  ' })

    const snapshot = serializeAppState()
    expect(snapshot.settings.webServer?.password).toBe('  lan secret  ')

    resetAllStores()
    applyPersistedState(snapshot)

    expect(useSettingsStore.getState().settings.webServer?.password).toBe(
      '  lan secret  ',
    )
  })

  it('serialize then apply restores sessions and canonical entries', () => {
    useSettingsStore.getState().setTheme('light')
    useSettingsStore.getState().setLocale('en')
    useSettingsStore.getState().setReasoningLevel('high')
    useSettingsStore.getState().setSpeed('fast')
    const projectId = useProjectStore.getState().addProject({
      name: 'Demo',
      path: '/demo',
    })
    const sessionId = useSessionStore.getState().createSession({
      title: 'Session A',
      projectId,
    })
    useMessageStore.getState().appendEntry({
      id: 'u1',
      sessionId,
      kind: 'user',
      version: 1,
      createdAt: 1,
      content: [{ type: 'text', text: 'hello' }],
    })
    useUiStore.getState().toggleGroup('pinned')

    const snapshot = serializeAppState()
    expect(snapshot.version).toBe(2)
    expect(snapshot.sessions).toHaveLength(1)
    expect(snapshot.messagesBySession[sessionId]).toHaveLength(1)
    expect(snapshot.messagesBySession[sessionId][0]).toMatchObject({
      kind: 'user',
      content: [{ type: 'text', text: 'hello' }],
    })

    resetAllStores()
    expect(useSessionStore.getState().sessions).toHaveLength(0)

    applyPersistedState(snapshot)

    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(useSessionStore.getState().currentSessionId).toBe(sessionId)
    expect(useProjectStore.getState().projects).toHaveLength(1)
    expect(useMessageStore.getState().getEntries(sessionId)).toHaveLength(1)
    expect(useSettingsStore.getState().settings.theme).toBe('light')
    expect(useSettingsStore.getState().settings.locale).toBe('en')
    expect(useSettingsStore.getState().settings.reasoningLevel).toBe('high')
    expect(useSettingsStore.getState().settings.speed).toBe('fast')
    expect(useUiStore.getState().collapsedGroups.pinned).toBe(true)
  })

  it('serialize then apply restores right sidebar and pinned summary chrome', () => {
    useUiStore.getState().setRightSidebarCollapsed(false)
    useUiStore.getState().setRightSidebarMaximized(true)
    useUiStore.getState().setPinnedSummaryVisible(false)
    useUiStore.getState().setSidebarWidth(360)
    useUiStore.getState().setRightSidebarWidth(480)
    useUiStore.getState().setBottomPanelVisible(true)
    useUiStore.getState().setBottomPanelHeight(320)

    const snapshot = serializeAppState()
    expect(snapshot.rightSidebarCollapsed).toBe(false)
    expect(snapshot.rightSidebarMaximized).toBe(true)
    expect(snapshot.pinnedSummaryVisible).toBe(false)
    expect(snapshot.sidebarWidth).toBe(360)
    expect(snapshot.rightSidebarWidth).toBe(480)
    expect(snapshot.bottomPanelVisible).toBe(true)
    expect(snapshot.bottomPanelHeight).toBe(320)

    resetAllStores()
    expect(useUiStore.getState().rightSidebarCollapsed).toBe(true)
    expect(useUiStore.getState().rightSidebarMaximized).toBe(false)
    expect(useUiStore.getState().pinnedSummaryVisible).toBe(true)
    expect(useUiStore.getState().sidebarWidth).toBe(272)
    expect(useUiStore.getState().rightSidebarWidth).toBeNull()
    expect(useUiStore.getState().bottomPanelVisible).toBe(false)
    expect(useUiStore.getState().bottomPanelHeight).toBe(220)

    applyPersistedState(snapshot)
    expect(useUiStore.getState().rightSidebarCollapsed).toBe(false)
    expect(useUiStore.getState().rightSidebarMaximized).toBe(true)
    expect(useUiStore.getState().pinnedSummaryVisible).toBe(false)
    expect(useUiStore.getState().sidebarWidth).toBe(360)
    expect(useUiStore.getState().rightSidebarWidth).toBe(480)
    expect(useUiStore.getState().bottomPanelVisible).toBe(true)
    expect(useUiStore.getState().bottomPanelHeight).toBe(320)
  })

  it('accepts version 1 and missing version snapshots', () => {
    const v1 = {
      version: 1,
      settings: {
        theme: 'dark',
        locale: 'zh-CN',
        modelId: 'cpa-mock-pro',
      },
      projects: [],
      sessions: [],
      messagesBySession: {
        s1: [
          {
            id: 'm1',
            sessionId: 's1',
            role: 'assistant',
            content: 'done',
            status: 'done',
            createdAt: 13,
          },
        ],
      },
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState

    applyPersistedState(v1)
    expect(useMessageStore.getState().getEntries('s1')[0]).toMatchObject({
      kind: 'assistant',
      status: 'done',
    })

    resetAllStores()
    const missingVersion = {
      settings: { ...DEFAULT_SETTINGS },
      projects: [],
      sessions: [],
      messagesBySession: {
        s2: [
          {
            id: 'u1',
            sessionId: 's2',
            role: 'user',
            content: 'hi',
            createdAt: 1,
          },
        ],
      },
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState
    applyPersistedState(missingVersion)
    expect(useMessageStore.getState().getEntries('s2')).toHaveLength(1)
  })

  it('uses default composer preferences for legacy snapshots', () => {
    const legacyState = {
      version: 1,
      settings: {
        theme: 'dark',
        locale: 'zh-CN',
        modelId: 'cpa-mock-pro',
      },
      projects: [],
      sessions: [],
      messagesBySession: {},
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState

    applyPersistedState(legacyState)

    expect(useSettingsStore.getState().settings.reasoningLevel).toBe(
      DEFAULT_SETTINGS.reasoningLevel,
    )
    expect(useSettingsStore.getState().settings.speed).toBe(DEFAULT_SETTINGS.speed)
    expect(
      useSettingsStore.getState().settings.compactionThresholdPercent,
    ).toBe(DEFAULT_SETTINGS.compactionThresholdPercent)
  })

  it('restores CLIProxyAPI settings', () => {
    useSettingsStore.getState().setCliProxyApi({
      baseUrl: 'http://127.0.0.1:8317',
      apiKey: 'secret-key',
    })
    const snapshot = serializeAppState()

    resetAllStores()
    applyPersistedState(snapshot)

    expect(useSettingsStore.getState().settings.cliProxyApi).toEqual({
      baseUrl: 'http://127.0.0.1:8317',
      apiKey: 'secret-key',
    })
  })

  it('preserves cliProxyApi.tunnelEnabled and tunnelUuid across serialize and hydrate', () => {
    expect(Boolean(useSettingsStore.getState().settings.cliProxyApi.tunnelEnabled)).toBe(false)

    useSettingsStore.getState().setCliProxyApi({
      baseUrl: 'http://127.0.0.1:8317',
      apiKey: 'secret-key',
      tunnelEnabled: true,
      tunnelUuid: 'tunnel-uuid-9876',
    })
    const snapshot = serializeAppState()

    resetAllStores()
    applyPersistedState(snapshot)

    expect(useSettingsStore.getState().settings.cliProxyApi).toEqual({
      baseUrl: 'http://127.0.0.1:8317',
      apiKey: 'secret-key',
      tunnelEnabled: true,
      tunnelUuid: 'tunnel-uuid-9876',
    })
  })

  it('fills CLIProxyAPI defaults for legacy snapshots', () => {
    const legacyState = {
      version: 1,
      settings: {
        theme: 'dark',
        locale: 'zh-CN',
        modelId: 'cpa-mock-pro',
        reasoningLevel: 'medium',
        speed: 'standard',
      },
      projects: [],
      sessions: [],
      messagesBySession: {},
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState

    applyPersistedState(legacyState)

    expect(useSettingsStore.getState().settings.cliProxyApi).toEqual({
      baseUrl: '',
      apiKey: '',
    })
  })

  it('normalizes malformed CLIProxyAPI settings', () => {
    const state = {
      ...serializeAppState(),
      settings: {
        ...DEFAULT_SETTINGS,
        cliProxyApi: { baseUrl: 123, apiKey: null },
      },
    } as unknown as PersistedAppState

    applyPersistedState(state)

    expect(useSettingsStore.getState().settings.cliProxyApi).toEqual({
      baseUrl: '',
      apiKey: '',
    })
  })

  it('preserves unknown reasoning efforts for remote model preferences', () => {
    const state = {
      ...serializeAppState(),
      settings: { ...DEFAULT_SETTINGS, reasoningLevel: 'custom-effort' },
    } as PersistedAppState

    applyPersistedState(state)

    expect(useSettingsStore.getState().settings.reasoningLevel).toBe(
      'custom-effort',
    )
  })

  it('uses default composer preferences for unknown persisted values', () => {
    const state = {
      version: 2,
      settings: {
        ...DEFAULT_SETTINGS,
        cliProxyApi: { baseUrl: '', apiKey: '' },
        reasoningLevel: 'unknown',
        speed: 'unknown',
      },
      projects: [],
      sessions: [],
      messagesBySession: {},
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState

    applyPersistedState(state)

    expect(useSettingsStore.getState().settings.reasoningLevel).toBe('unknown')
    expect(useSettingsStore.getState().settings.speed).toBe(DEFAULT_SETTINGS.speed)
  })

  it('normalizes invalid locale to default locale', () => {
    const state = {
      version: 2,
      settings: {
        ...DEFAULT_SETTINGS,
        locale: 'invalid-locale',
      },
      projects: [],
      sessions: [],
      messagesBySession: {},
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState

    applyPersistedState(state)

    expect(useSettingsStore.getState().settings.locale).toBe(DEFAULT_SETTINGS.locale)
  })

  it('updates composer preferences with their setters', () => {
    useSettingsStore.getState().setReasoningLevel('ultraHigh')
    useSettingsStore.getState().setSpeed('max')
    useSettingsStore.getState().setCompactionThresholdPercent(80)
    useSettingsStore.getState().setFastContextCompaction(false)

    expect(useSettingsStore.getState().settings.reasoningLevel).toBe('ultraHigh')
    expect(useSettingsStore.getState().settings.speed).toBe('max')
    expect(useSettingsStore.getState().settings.compactionThresholdPercent).toBe(80)
    expect(useSettingsStore.getState().settings.fastContextCompaction).toBe(false)
  })

  it('preserves and sanitizes subagent roles across persisted state load and save', async () => {
    const customRoles = [
      {
        id: 'custom-role-1',
        name: 'Security Auditor',
        description: 'Audits code changes for security vulnerabilities.',
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
      },
      {
        id: 'custom-role-2',
        name: 'Doc Writer',
        description: 'Writes documentation and guides.',
        modelId: 'gpt-5.5',
        reasoningEffort: 'medium',
      },
    ]

    useSettingsStore.getState().setSubagentSettings({
      enabled: true,
      concurrency: 12,
      maxPerSession: 4,
      maxDepth: 2,
      roles: customRoles,
    })

    const snapshot = serializeAppState()
    expect(snapshot.settings.subagents?.roles).toEqual(customRoles)

    resetAllStores()

    applyPersistedState(snapshot)

    const restoredSettings = useSettingsStore.getState().settings.subagents
    expect(restoredSettings?.enabled).toBe(true)
    expect(restoredSettings?.concurrency).toBe(12)
    expect(restoredSettings?.maxPerSession).toBe(4)
    expect(restoredSettings?.maxDepth).toBe(2)
    expect(restoredSettings?.roles).toEqual(customRoles)
  })

  it('falls back to empty subagent roles when roles are missing in legacy state', () => {
    const legacyState = {
      version: 2,
      settings: {
        ...DEFAULT_SETTINGS,
        subagents: {
          enabled: true,
          concurrency: 8,
          maxPerSession: 2,
          maxDepth: 1,
        },
      },
      projects: [],
      sessions: [],
      messagesBySession: {},
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState

    applyPersistedState(legacyState)

    const restored = useSettingsStore.getState().settings.subagents
    expect(restored?.concurrency).toBe(8)
    expect(Array.isArray(restored?.roles)).toBe(true)
    expect(restored?.roles).toEqual([])
  })

  it('preserves empty subagent roles list when explicitly configured by user', () => {
    useSettingsStore.getState().setSubagentSettings({
      roles: [],
    })

    const snapshot = serializeAppState()
    expect(snapshot.settings.subagents?.roles).toEqual([])

    resetAllStores()
    applyPersistedState(snapshot)

    expect(useSettingsStore.getState().settings.subagents?.roles).toEqual([])
  })

  it('sanitizeSubagentRoles cleans invalid fields and generates id when missing', () => {
    const dirty = [
      {
        name: '  Trimmed Name  ',
        description: 'Some description',
        modelId: 'gpt-5.5',
        reasoningEffort: 'high',
      },
      'not-an-object',
      null,
      {
        id: 'explicit-id',
        name: 123 as any,
        description: null as any,
        modelId: 456 as any,
        reasoningEffort: undefined,
      },
    ]

    const sanitized = sanitizeSubagentRoles(dirty)
    expect(sanitized).toHaveLength(2)
    expect(sanitized[0].id).toBeTruthy()
    expect(sanitized[0].name).toBe('Trimmed Name')
    expect(sanitized[0].description).toBe('Some description')
    expect(sanitized[0].modelId).toBe('gpt-5.5')
    expect(sanitized[0].reasoningEffort).toBe('high')

    expect(sanitized[1].id).toBe('explicit-id')
    expect(sanitized[1].name).toBe('')
    expect(sanitized[1].description).toBe('')
    expect(sanitized[1].modelId).toBe('')
    expect(sanitized[1].reasoningEffort).toBe('default')
  })

  it('defaults missing fast context compaction to enabled', () => {
    const legacySettings = { ...DEFAULT_SETTINGS } as Partial<typeof DEFAULT_SETTINGS>
    delete legacySettings.fastContextCompaction

    applyPersistedState({
      ...serializeAppState(),
      settings: legacySettings as typeof DEFAULT_SETTINGS,
    })

    expect(useSettingsStore.getState().settings.fastContextCompaction).toBe(true)
  })

  it('clamps persisted compaction threshold percents', () => {
    applyPersistedState({
      ...serializeAppState(),
      settings: {
        ...DEFAULT_SETTINGS,
        compactionThresholdPercent: 140,
      },
    })
    expect(useSettingsStore.getState().settings.compactionThresholdPercent).toBe(
      100,
    )

    applyPersistedState({
      ...serializeAppState(),
      settings: {
        ...DEFAULT_SETTINGS,
        compactionThresholdPercent: 10,
      },
    })
    expect(useSettingsStore.getState().settings.compactionThresholdPercent).toBe(
      10,
    )

    applyPersistedState({
      ...serializeAppState(),
      settings: {
        ...DEFAULT_SETTINGS,
        compactionThresholdPercent: 0,
      },
    })
    expect(useSettingsStore.getState().settings.compactionThresholdPercent).toBe(
      95,
    )

    applyPersistedState({
      ...serializeAppState(),
      settings: {
        ...DEFAULT_SETTINGS,
        terminalPosition: 'right',
      },
    })
    expect(useSettingsStore.getState().settings.terminalPosition).toBe('right')

    applyPersistedState({
      ...serializeAppState(),
      settings: {
        ...DEFAULT_SETTINGS,
        // @ts-expect-error test fallback
        terminalPosition: 'invalid',
      },
    })
    expect(useSettingsStore.getState().settings.terminalPosition).toBe('bottom')
  })

  it('persists and restores git and worktree settings', () => {
    useSettingsStore.getState().setGitSettings({
      branchPrefix: 'task/',
      mergeMethod: 'squash',
      alwaysForcePush: true,
      createDraftPr: false,
      reviewPresentation: 'inline',
      autoMergeWhenReady: true,
      autoMergeInstructions: 'auto merge test',
      commitInstructions: 'commit instructions test',
      prInstructions: 'pr instructions test',
    })
    useSettingsStore.getState().setWorktreeSettings({
      rootDir: '/path/to/worktrees',
      fetchUpstream: true,
      autoDeleteOld: false,
      deleteLimit: 25,
    })

    const snapshot = serializeAppState()
    resetAllStores()
    applyPersistedState(snapshot)

    expect(useSettingsStore.getState().settings.git).toEqual({
      branchPrefix: 'task/',
      mergeMethod: 'squash',
      alwaysForcePush: true,
      createDraftPr: false,
      reviewPresentation: 'inline',
      autoMergeWhenReady: true,
      autoMergeInstructions: 'auto merge test',
      commitInstructions: 'commit instructions test',
      prInstructions: 'pr instructions test',
    })
    expect(useSettingsStore.getState().settings.worktrees).toEqual({
      rootDir: '/path/to/worktrees',
      fetchUpstream: true,
      autoDeleteOld: false,
      deleteLimit: 25,
    })
  })

  it('normalizes malformed git and worktree settings', () => {
    const malformedState = {
      version: 2,
      settings: {
        ...DEFAULT_SETTINGS,
        git: {
          branchPrefix: 123,
          mergeMethod: 'unknown-method',
          alwaysForcePush: 'yes',
        },
        worktrees: {
          rootDir: 456,
          deleteLimit: -5,
        },
      },
      projects: [],
      sessions: [],
      messagesBySession: {},
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState

    applyPersistedState(malformedState)

    expect(useSettingsStore.getState().settings.git?.branchPrefix).toBe('cpa/')
    expect(useSettingsStore.getState().settings.git?.mergeMethod).toBe('merge')
    expect(useSettingsStore.getState().settings.git?.alwaysForcePush).toBe(false)
    expect(useSettingsStore.getState().settings.worktrees?.rootDir).toBe(
      '~/.coding-professional-agent/worktrees'
    )
    expect(useSettingsStore.getState().settings.worktrees?.deleteLimit).toBe(15)
  })

  it('persists and restores editor settings', () => {
    useSettingsStore.getState().setEditorSettings({
      showContextUsage: false,
      sendShortcut: 'enter',
      followUpMode: 'queue',
    })

    const snapshot = serializeAppState()
    resetAllStores()
    applyPersistedState(snapshot)

    expect(useSettingsStore.getState().settings.editor).toEqual({
      showContextUsage: false,
      sendShortcut: 'enter',
      followUpMode: 'queue',
    })
  })

  it('normalizes malformed editor settings', () => {
    const malformedState = {
      version: 2,
      settings: {
        ...DEFAULT_SETTINGS,
        editor: {
          showContextUsage: 0,
          sendShortcut: 'invalid-shortcut',
          followUpMode: 'invalid-mode',
        },
      },
      projects: [],
      sessions: [],
      messagesBySession: {},
      currentSessionId: null,
      collapsedGroups: {},
    } as unknown as PersistedAppState

    applyPersistedState(malformedState)

    expect(useSettingsStore.getState().settings.editor).toEqual({
      showContextUsage: true,
      sendShortcut: 'cmdEnter',
      followUpMode: 'steer',
    })
  })

  it('seedIfEmpty creates demo projects when empty', () => {
    seedIfEmpty()

    const projects = useProjectStore.getState().projects
    const sessions = useSessionStore.getState().sessions

    expect(projects.length).toBeGreaterThanOrEqual(1)
    expect(projects.some((p) => p.name === 'CLIProxyAPI')).toBe(true)
    expect(projects.some((p) => p.name === 'CLIProxyAPIHome')).toBe(true)
    expect(projects.every((project) => project.path === undefined)).toBe(true)
    expect(sessions.length).toBeGreaterThanOrEqual(1)
    expect(useSessionStore.getState().currentSessionId).not.toBeNull()
  })

  it('seedIfEmpty is a no-op when projects already exist', () => {
    useProjectStore.getState().addProject({ name: 'Existing' })
    seedIfEmpty()
    expect(useProjectStore.getState().projects).toHaveLength(1)
    expect(useProjectStore.getState().projects[0].name).toBe('Existing')
    expect(useSessionStore.getState().sessions).toHaveLength(0)
  })

  it('applyPersistedState migrates full legacy snapshot without resetting other stores incorrectly', () => {
    const state: PersistedAppState = {
      version: 1,
      settings: {
        theme: 'system',
        locale: 'zh-CN',
        modelId: 'cpa-mock-fast',
        reasoningLevel: 'high',
        speed: 'fast',
        compactionThresholdPercent: 95,
        fastContextCompaction: true,
        showInMenuBar: true,
        showBottomPanel: true,
        terminalPosition: 'bottom',
        cliProxyApi: { baseUrl: '', apiKey: '' },
      },
      projects: [
        {
          id: 'p1',
          name: 'CLIProxyAPI',
          path: '/demo/CLIProxyAPI',
          pinned: true,
          createdAt: 10,
          updatedAt: 10,
        },
        {
          id: 'p2',
          name: 'Repo',
          path: '/workspace/repo',
          pinned: false,
          createdAt: 9,
          updatedAt: 9,
        },
      ],
      sessions: [
        {
          id: 's1',
          projectId: 'p1',
          title: 'Fix auth middleware',
          pinned: false,
          createdAt: 11,
          updatedAt: 12,
        },
      ],
      messagesBySession: {
        s1: [
          {
            id: 'm1',
            sessionId: 's1',
            role: 'assistant',
            content: 'done',
            status: 'done',
            createdAt: 13,
          } as unknown as ConversationEntry,
        ],
      },
      currentSessionId: 's1',
      collapsedGroups: { p1: true },
    }

    applyPersistedState(state)

    expect(useSettingsStore.getState().settings.modelId).toBe('cpa-mock-fast')
    expect(useSettingsStore.getState().settings.reasoningLevel).toBe('high')
    expect(useSettingsStore.getState().settings.speed).toBe('fast')
    expect(useProjectStore.getState().projects[0]).toMatchObject({
      name: 'CLIProxyAPI',
      path: undefined,
      paths: [],
    })
    expect(useProjectStore.getState().projects[1]).toMatchObject({
      name: 'Repo',
      path: '/workspace/repo',
      paths: ['/workspace/repo'],
    })
    expect(useSessionStore.getState().sessions).toHaveLength(1)
    expect(useMessageStore.getState().getEntries('s1')[0]).toMatchObject({
      kind: 'assistant',
      status: 'done',
    })
    expect(useUiStore.getState().collapsedGroups.p1).toBe(true)
  })

  it('sanitize strips scratch fields, cycles, functions and keeps image base64', () => {
    const cyclic: Record<string, unknown> = {
      id: 'a1',
      sessionId: 's1',
      kind: 'assistant',
      version: 1,
      createdAt: 1,
      status: 'done',
      stopReason: 'stop',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'image', data: 'base64-IMAGE-DATA', mimeType: 'image/png' },
      ],
      partialJson: '{"x":1}',
      runtimeDetails: { signal: {} },
    }
    cyclic.self = cyclic

    const sanitized = sanitizeConversationEntries({
      s1: [cyclic as unknown as ConversationEntry],
    })
    const entry = sanitized.s1[0] as unknown as Record<string, unknown>
    expect(entry.partialJson).toBeUndefined()
    expect(entry.runtimeDetails).toBeUndefined()
    expect(entry.self).toBeUndefined()
    expect(entry.content).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'image', data: 'base64-IMAGE-DATA', mimeType: 'image/png' },
    ])
    expect(() => JSON.stringify(sanitized)).not.toThrow()
  })

  it('debounces streaming deltas and flushes terminal/tool/compaction immediately', async () => {
    vi.useFakeTimers()
    let writeCount = 0

    bindPersistence({
      write: async () => {
        writeCount += 1
      },
      debounceMs: 400,
    })

    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'streaming', 'h'))
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'streaming', 'he'))
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'streaming', 'hel'))
    expect(writeCount).toBe(0)

    await vi.advanceTimersByTimeAsync(399)
    expect(writeCount).toBe(0)
    await vi.advanceTimersByTimeAsync(2)
    expect(writeCount).toBe(1)

    writeCount = 0
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'done', 'hello'))
    await flushWrites()
    expect(writeCount).toBe(1)

    writeCount = 0
    useMessageStore.getState().appendEntry({
      id: 'tr1',
      sessionId: 's1',
      kind: 'toolResult',
      version: 1,
      createdAt: 2,
      toolCallId: 'tc1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    })
    await flushWrites()
    expect(writeCount).toBe(1)

    writeCount = 0
    useMessageStore.getState().appendEntry({
      id: 'c1',
      sessionId: 's1',
      kind: 'compaction',
      version: 1,
      createdAt: 3,
      summary: 'sum',
      firstKeptEntryId: 'a1',
    })
    await flushWrites()
    expect(writeCount).toBe(1)

    writeCount = 0
    useMessageStore.getState().appendEntry({
      id: 'u1',
      sessionId: 's1',
      kind: 'user',
      version: 1,
      createdAt: 0,
      content: [{ type: 'text', text: 'user' }],
    })
    await flushWrites()
    expect(writeCount).toBe(1)
  })

  it('cancels debounced snapshot when immediate terminal arrives for same session', async () => {
    vi.useFakeTimers()
    const payloads: Array<Record<string, ConversationEntry[]>> = []
    bindPersistence({
      write: async (state) => {
        payloads.push(state.messagesBySession)
      },
      debounceMs: 400,
    })

    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'streaming', 'a'))
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'streaming', 'ab'))
    // Immediate terminal must flush latest, not stale debounced 'ab' only if later.
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'done', 'abc'))
    await flushWrites()
    expect(payloads).toHaveLength(1)
    expect(
      (payloads[0].s1.find((e) => e.id === 'a1') as { content: { text: string }[] })
        .content[0].text,
    ).toBe('abc')

    await vi.advanceTimersByTimeAsync(500)
    // No second write from the cancelled debounce.
    expect(payloads).toHaveLength(1)
  })

  it('multi-session dirty writes do not drop sibling sessions', async () => {
    vi.useFakeTimers()
    const payloads: Array<Record<string, ConversationEntry[]>> = []
    bindPersistence({
      write: async (state) => {
        payloads.push(structuredClone(state.messagesBySession))
      },
      debounceMs: 400,
    })

    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'streaming', 's1'))
    useMessageStore.getState().appendEntry(assistant('a2', 's2', 'done', 's2-done'))
    await flushWrites()
    // s2 immediate should include current s1 streaming state.
    expect(payloads.length).toBeGreaterThanOrEqual(1)
    const last = payloads[payloads.length - 1]
    expect(last.s2?.[0]).toMatchObject({ id: 'a2', status: 'done' })
    expect(last.s1?.[0]).toMatchObject({ id: 'a1' })

    await vi.advanceTimersByTimeAsync(500)
    const final = payloads[payloads.length - 1]
    expect(final.s1?.[0]).toMatchObject({ id: 'a1' })
    expect(final.s2?.[0]).toMatchObject({ id: 'a2' })
  })

  it('write failure is retried and does not throw unhandled', async () => {
    vi.useFakeTimers()
    let attempts = 0
    bindPersistence({
      write: async () => {
        attempts += 1
        if (attempts < 2) throw new Error('disk full')
      },
      debounceMs: 10,
      retryMs: 20,
    })

    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'done', 'ok'))
    await flushWrites()
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(25)
    expect(attempts).toBe(2)
  })

  it('flushPendingPersistence and dispose clear timers safely', async () => {
    vi.useFakeTimers()
    let writes = 0
    bindPersistence({
      write: async () => {
        writes += 1
      },
      debounceMs: 400,
    })
    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'streaming', 'x'))
    await flushPendingPersistence()
    expect(writes).toBe(1)
    await disposePersistence()
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'streaming', 'xy'))
    await vi.advanceTimersByTimeAsync(1000)
    // Disposed: no additional automatic writes.
    expect(writes).toBe(1)
  })

  it('urgency compare tolerates cycles and BigInt without throwing', () => {
    const shared = { n: 1 as unknown }
    const cyclic: Record<string, unknown> = {
      id: 'a1',
      sessionId: 's1',
      kind: 'assistant',
      version: 1,
      createdAt: 1,
      status: 'streaming',
      stopReason: 'pending',
      content: [
        {
          type: 'toolCall',
          id: 't1',
          name: 'bash',
          arguments: {
            shared,
            alsoShared: shared,
            big: BigInt(10),
          },
        },
      ],
    }
    cyclic.self = cyclic

    const next = { s1: [cyclic as unknown as ConversationEntry] }
    const prev = { s1: [] as ConversationEntry[] }
    expect(() => detectEntriesPersistUrgency(next, prev)).not.toThrow()
    expect(detectEntriesPersistUrgency(next, prev)).toBe('debounce')
  })

  it('sanitize preserves shared refs, cycles become null, BigInt becomes tagged string', () => {
    const shared = { keep: true }
    const args: Record<string, unknown> = {
      left: shared,
      right: shared,
      big: BigInt(42),
    }
    args.loop = args

    const sanitized = sanitizeConversationEntries({
      s1: [
        {
          id: 'a1',
          sessionId: 's1',
          kind: 'assistant',
          version: 1,
          createdAt: 1,
          status: 'done',
          stopReason: 'stop',
          content: [
            {
              type: 'toolCall',
              id: 't1',
              name: 'bash',
              arguments: args as Record<string, unknown>,
            },
          ],
        } as ConversationEntry,
      ],
    })
    const tool = (sanitized.s1[0] as {
      content: Array<{ arguments: Record<string, unknown> }>
    }).content[0]
    expect(tool.arguments.left).toEqual({ keep: true })
    expect(tool.arguments.right).toEqual({ keep: true })
    expect(tool.arguments.big).toEqual({ $type: 'bigint', value: '42' })
    expect(tool.arguments.loop).toBeNull()
    expect(() => JSON.stringify(sanitized)).not.toThrow()
  })

  it('rewrites latest snapshot when state changes during an in-flight write', async () => {
    vi.useFakeTimers()
    const payloads: string[] = []
    const releases: Array<() => void> = []
    bindPersistence({
      write: async (state) => {
        await new Promise<void>((resolve) => {
          releases.push(resolve)
        })
        const entry = state.messagesBySession.s1?.[0] as {
          content: Array<{ text: string }>
        }
        payloads.push(entry.content[0].text)
      },
      debounceMs: 10,
    })

    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'done', 'first'))
    await flushWrites()
    expect(releases.length).toBe(1)
    // State changes while first write is still in-flight.
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'done', 'second'))
    await flushWrites()
    // Complete the first write; generation loop should immediately rewrite.
    releases[0]()
    await flushWrites()
    expect(releases.length).toBeGreaterThanOrEqual(2)
    releases[1]()
    await flushWrites()
    expect(payloads[payloads.length - 1]).toBe('second')
  })

  it('dangerous session keys round-trip through sanitize without pollution', () => {
    const entry = assistant('a1', '__proto__', 'done', 'x')
    const input = Object.create(null) as Record<string, ConversationEntry[]>
    input['__proto__'] = [entry]
    input['constructor'] = [assistant('a2', 'constructor', 'done', 'y')]
    input['prototype'] = [assistant('a3', 'prototype', 'done', 'z')]
    const sanitized = sanitizeConversationEntries(input)
    expect(
      Object.prototype.hasOwnProperty.call(sanitized, '__proto__'),
    ).toBe(true)
    expect(
      Object.prototype.hasOwnProperty.call(sanitized, 'constructor'),
    ).toBe(true)
    expect(sanitized['__proto__'][0]).toMatchObject({ id: 'a1' })
    expect(sanitized['constructor'][0]).toMatchObject({ id: 'a2' })
    expect(sanitized['prototype'][0]).toMatchObject({ id: 'a3' })
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
  })

  it('permanent backend failure rejects flush after exact bounded attempts and leaves no timers', async () => {
    const handles = new Map<number, { fn: () => void; ms: number }>()
    let nextHandle = 1
    const attempts: string[] = []
    const diagnostics: Array<{ attempt: number; error: unknown }> = []
    const retryDelaysSeen: number[] = []

    // Seed before bind so flush owns the only write generation (exact 3 attempts).
    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'done', 'payload-v1'))
    bindPersistence({
      write: async (state) => {
        const text = (
          state.messagesBySession.s1?.[0] as {
            content: Array<{ text: string }>
          } | undefined
        )?.content?.[0]?.text ?? ''
        attempts.push(text)
        throw new Error('permanent-fail')
      },
      debounceMs: 10,
      maxRetryAttempts: 3,
      retryDelaysMs: [5, 7],
      onWriteError: (error, attempt) => {
        diagnostics.push({ attempt, error })
      },
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextHandle++
          handles.set(id, { fn, ms })
          return id
        },
        clearTimeout: (id) => {
          handles.delete(id as number)
        },
      },
    })

    const pumpUntil = async <T,>(pending: Promise<T>): Promise<T> => {
      const box: {
        settled: { ok: true; value: T } | { ok: false; error: unknown } | null
      } = { settled: null }
      void pending.then(
        (value) => {
          box.settled = { ok: true, value }
        },
        (error: unknown) => {
          box.settled = { ok: false, error }
        },
      )
      for (let i = 0; i < 100 && !box.settled; i += 1) {
        await Promise.resolve()
        await Promise.resolve()
        if (handles.size > 0) {
          // One-shot like real timers: remove handle before invoking.
          const [id, handle] = [...handles.entries()][0]
          handles.delete(id)
          if (handle.ms === 5 || handle.ms === 7 || handle.ms === 1) {
            retryDelaysSeen.push(handle.ms)
          }
          handle.fn()
        }
        await Promise.resolve()
      }
      const settled = box.settled
      if (!settled) {
        throw new Error('timed out pumping persist timers')
      }
      if (!settled.ok) throw settled.error
      return settled.value
    }

    await expect(pumpUntil(flushPendingPersistence())).rejects.toThrow(
      /permanent-fail/,
    )
    expect(attempts).toEqual(['payload-v1', 'payload-v1', 'payload-v1'])
    expect(diagnostics.map((d) => d.attempt)).toEqual([1, 2, 3])
    expect(handles.size).toBe(0)
    expect(retryDelaysSeen).toEqual([5, 7])

    // Fresh state change starts a new generation cycle with latest payload.
    attempts.length = 0
    diagnostics.length = 0
    retryDelaysSeen.length = 0
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'done', 'payload-v2'))
    await expect(pumpUntil(flushPendingPersistence())).rejects.toThrow(
      /permanent-fail/,
    )
    expect(diagnostics.map((d) => d.attempt).slice(-3)).toEqual([1, 2, 3])
    expect(attempts.filter((text) => text === 'payload-v2').slice(-3)).toEqual([
      'payload-v2',
      'payload-v2',
      'payload-v2',
    ])
    expect(handles.size).toBe(0)
  })

  it('dispose rejects after retry exhaustion and clears all timer handles', async () => {
    const handles = new Map<number, { fn: () => void; ms: number }>()
    let nextHandle = 1
    const attempts: number[] = []

    bindPersistence({
      write: async () => {
        attempts.push(1)
        throw new Error('permanent-fail')
      },
      debounceMs: 10,
      maxRetryAttempts: 3,
      retryDelaysMs: [1, 1],
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextHandle++
          handles.set(id, { fn, ms })
          return id
        },
        clearTimeout: (id) => {
          handles.delete(id as number)
        },
      },
    })

    const pumpUntil = async <T,>(pending: Promise<T>): Promise<T> => {
      const box: {
        settled: { ok: true; value: T } | { ok: false; error: unknown } | null
      } = { settled: null }
      void pending.then(
        (value) => {
          box.settled = { ok: true, value }
        },
        (error: unknown) => {
          box.settled = { ok: false, error }
        },
      )
      for (let i = 0; i < 100 && !box.settled; i += 1) {
        await Promise.resolve()
        await Promise.resolve()
        if (handles.size > 0) {
          const [id, handle] = [...handles.entries()][0]
          handles.delete(id)
          handle.fn()
        }
        await Promise.resolve()
      }
      const settled = box.settled
      if (!settled) {
        throw new Error('timed out pumping persist timers')
      }
      if (!settled.ok) throw settled.error
      return settled.value
    }

    // Trigger a pending write cycle, then dispose while it is active.
    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'done', 'x'))
    await expect(pumpUntil(disposePersistence())).rejects.toThrow(/permanent-fail/)
    expect(attempts.length).toBeGreaterThanOrEqual(1)
    expect(handles.size).toBe(0)
  })

  it('stale timer callbacks no-op and never duplicate writes after generation change', async () => {
    const handles = new Map<number, { fn: () => void; ms: number; cleared?: boolean }>()
    let nextHandle = 1
    const writes: string[] = []

    bindPersistence({
      write: async (state) => {
        const text = (
          state.messagesBySession.s1?.[0] as {
            content: Array<{ text: string }>
          }
        ).content[0].text
        writes.push(text)
      },
      debounceMs: 50,
      maxRetryAttempts: 3,
      retryDelaysMs: [10, 10],
      timers: {
        setTimeout: (fn, ms) => {
          const id = nextHandle++
          handles.set(id, { fn, ms })
          return id
        },
        clearTimeout: (id) => {
          const handle = handles.get(id as number)
          if (handle) handle.cleared = true
          handles.delete(id as number)
        },
      },
    })

    useMessageStore.getState().appendEntry(assistant('a1', 's1', 'streaming', 'v1'))
    expect(handles.size).toBe(1)
    const stale = [...handles.values()][0]

    // Immediate terminal cancels debounce and writes once.
    useMessageStore.getState().replaceEntry(assistant('a1', 's1', 'done', 'v2'))
    await flushWrites()
    expect(writes).toEqual(['v2'])
    expect(stale.cleared).toBe(true)

    // Manually fire the stale debounce callback; must no-op.
    stale.fn()
    await flushWrites()
    expect(writes).toEqual(['v2'])
    // At most one active debounce/retry handle of each kind (none when idle).
    expect(handles.size).toBe(0)
  })

  it('serializes and hydrates cachedModels correctly', async () => {
    const customModels = [
      {
        id: 'remote-custom-model',
        label: 'Remote Custom Model',
        supportsFast: true,
        reasoningLevels: [{ id: 'high', requestValue: 'high' }],
        input: ['text'] as const,
        contextWindow: 200_000,
        maxTokens: 32_000,
        cpaCapabilities: { webSearch: true },
      },
    ]

    const state: PersistedAppState = {
      version: 2,
      settings: { ...DEFAULT_SETTINGS, modelId: 'remote-custom-model', reasoningLevel: 'high' },
      projects: [],
      sessions: [],
      messagesBySession: {},
      currentSessionId: null,
      collapsedGroups: {},
      cachedModels: customModels,
    }

    applyPersistedState(state)

    const { useModelCatalogStore } = await import('@/stores/modelCatalogStore')
    expect(useModelCatalogStore.getState().models).toEqual(customModels)

    const serialized = serializeAppState()
    expect(serialized.cachedModels).toEqual(customModels)
    expect(serialized.settings.modelId).toBe('remote-custom-model')
    expect(serialized.settings.reasoningLevel).toBe('high')
  })

  describe('individual session storage and on-demand loading', () => {
    it('saves and loads individual session files via host bridge', async () => {
      const savedSessions: Record<string, unknown> = {}
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async (id: string) => {
          delete savedSessions[id]
        }),
        SessionList: vi.fn(async () => Object.keys(savedSessions)),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const entries = [
        assistant('a1', 'session-custom', 'done', 'hello from split session'),
      ]

      useSessionStore.setState({
        sessions: [
          {
            id: 'session-custom',
            projectId: 'proj-123',
            title: 'Custom Session',
            pinned: false,
            createdAt: 100,
            updatedAt: 100,
          },
        ],
      })
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          speed: 'fast',
          reasoningLevel: 'high',
          modelId: 'gpt-5.4',
        },
      })

      await saveSessionEntries('session-custom', entries)
      expect(mockBridge.SessionSet).toHaveBeenCalledWith('session-custom', expect.objectContaining({
        id: 'session-custom',
        projectId: 'proj-123',
        speed: 'fast',
        reasoningEffort: 'high',
        modelId: 'gpt-5.4',
        entries: expect.arrayContaining([expect.objectContaining({ id: 'a1' })]),
      }))

      const loaded = await loadSessionEntries('session-custom')
      expect(loaded).toHaveLength(1)
      expect(loaded?.[0].id).toBe('a1')

      // Ensure on-demand loading populates messageStore
      expect(useMessageStore.getState().entriesBySession['session-custom']).toBeUndefined()
      await ensureSessionLoaded('session-custom')
      expect(useMessageStore.getState().entriesBySession['session-custom']).toHaveLength(1)

      // Test delete
      await deleteSessionEntries('session-custom')
      expect(mockBridge.SessionDelete).toHaveBeenCalledWith('session-custom')
      setHostBridge(null)
    })

    it('round-trips per-turn reasoning effort through session storage', async () => {
      let saved: unknown = null
      setHostBridge({
        SessionSet: vi.fn(async (_id: string, data: unknown) => { saved = data }),
        SessionGet: vi.fn(async () => saved),
      } as any)
      const entries: ConversationEntry[] = [
        { id: 'u1', sessionId: 's1', createdAt: 1, kind: 'user', reasoningEffort: 'low', content: [{ type: 'text', text: 'First' }] },
        { ...(assistant('a1', 's1', 'done', 'Answer') as AssistantEntry), reasoningEffort: 'high' },
      ]

      await saveSessionEntries('s1', entries)
      expect((saved as { entries: ConversationEntry[] }).entries.map((entry) => entry.kind === 'user' || entry.kind === 'assistant' ? entry.reasoningEffort : undefined)).toEqual(['low', 'high'])
      expect((await loadSessionEntries('s1'))?.map((entry) => entry.kind === 'user' || entry.kind === 'assistant' ? entry.reasoningEffort : undefined)).toEqual(['low', 'high'])
    })

    it('persists only changed session payloads without cloning every cached conversation', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async (_id: string, _data: unknown) => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useMessageStore.getState().replaceSessionEntries('session-a', [
        assistant('a1', 'session-a', 'streaming', 'latest'),
      ])
      useMessageStore.getState().replaceSessionEntries('session-b', [
        assistant('b1', 'session-b', 'done', 'cached'),
      ])

      const rawEntries = useMessageStore.getState().entriesBySession
      const snapshot = serializeAppState()
      expect(snapshot.messagesBySession).toBe(rawEntries)

      await savePersistedState(snapshot, {
        sessionIds: new Set(['session-a']),
      })

      expect(mockBridge.SessionSet).toHaveBeenCalledTimes(1)
      expect(mockBridge.SessionSet).toHaveBeenCalledWith(
        'session-a',
        expect.objectContaining({
          entries: [expect.objectContaining({ id: 'a1' })],
        }),
      )
      setHostBridge(null)
    })

    it('tracks the changed message session through the persistence queue', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async (_id: string, _data: unknown) => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)
      useMessageStore.getState().replaceSessionEntries('session-a', [
        assistant('a1', 'session-a', 'streaming', 'before'),
      ])
      useMessageStore.getState().replaceSessionEntries('session-b', [
        assistant('b1', 'session-b', 'done', 'cached'),
      ])

      bindPersistence()
      useMessageStore
        .getState()
        .replaceEntry(assistant('a1', 'session-a', 'done', 'after'))
      await flushPendingPersistence()

      expect(mockBridge.SessionSet).toHaveBeenCalled()
      expect(
        mockBridge.SessionSet.mock.calls.map(([sessionId]) => sessionId),
      ).toEqual(['session-a'])
      setHostBridge(null)
    })

    it('keeps recorded session runtime settings when global selections change', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.setState({
        sessions: [
          {
            id: 'interrupted-session',
            title: 'Interrupted',
            pinned: false,
            modelId: 'gpt-5.6-sol',
            reasoningEffort: 'xhigh',
            speed: 'standard',
            createdAt: 100,
            updatedAt: 100,
          },
        ],
        currentSessionId: null,
      })
      useSettingsStore.getState().hydrate({
        modelId: 'gemini-3.7-flash',
        reasoningLevel: 'high',
        speed: 'fast',
      })

      await saveSessionData('interrupted-session', [
        assistant('a1', 'interrupted-session', 'streaming', 'partial response'),
      ])

      expect(mockBridge.SessionSet).toHaveBeenCalledWith(
        'interrupted-session',
        expect.objectContaining({
          modelId: 'gpt-5.6-sol',
          reasoningEffort: 'xhigh',
          speed: 'standard',
        }),
      )
      setHostBridge(null)
    })

    it.each(['standard', 'fast', 'max', undefined] as const)('saves and restores executed child speed %s ahead of session and global preferences', async (speed) => {
        const saved: Record<string, any> = {}
        const bridge = {
            SessionGet: vi.fn(async (id: string) => saved[id] ?? null),
            SessionSet: vi.fn(async (id: string, data: unknown) => { saved[id] = data }),
        }
        setHostBridge(bridge as any)
        useSettingsStore.getState().hydrate({ speed: 'fast' })
        useSessionStore.setState({ sessions: [{
            id: 'speed-child', title: 'Child', pinned: false, createdAt: 1, updatedAt: 2,
            speed: speed === 'standard' ? 'fast' : 'standard',
        }] })
        useSubAgentStore.setState({ agents: [{
            id: 'speed-agent', sessionId: 'speed-child', parentSessionId: 'speed-parent',
            name: 'Worker', modelId: 'model', status: 'completed', speed,
            color: '#9b7dff', icon: 'sparkle', createdAt: 1, updatedAt: 2,
        }] })
        await saveSessionData('speed-child', [])
        await saveSessionData('speed-parent', [])
        expect(saved['speed-child'].speed).toBe(speed)
        if (speed === undefined) expect(saved['speed-child']).not.toHaveProperty('speed')
        resetAllStores()
        useSettingsStore.getState().hydrate({ speed: 'fast' })
        expect((await loadSessionData('speed-child'))?.speed).toBe(speed)
        await ensureSessionLoaded('speed-parent')
        expect(useSubAgentStore.getState().agents[0]?.speed).toBe(speed)
        setHostBridge(null)
    })

    it('saves subagents inside the parent session file and loads them on demand', async () => {
      const savedSessions: Record<string, unknown> = {}
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async (id: string) => {
          delete savedSessions[id]
        }),
        SessionList: vi.fn(async () => Object.keys(savedSessions)),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const parentSessionId = 'parent-sess-1'
      const childSessionId = 'child-subagent-1'

      const subAgent = {
        id: childSessionId,
        parentSessionId,
        sessionId: childSessionId,
        name: 'Worker',
        modelId: 'gpt-5.6',
        status: 'completed' as const,
        color: '#9b7dff',
        icon: 'sparkle' as const,
        createdAt: 100,
        updatedAt: 200,
        lastMessage: 'Task finished',
      }

      useSubAgentStore.setState({ agents: [subAgent] })

      await saveSessionEntries(parentSessionId, [
        assistant('a1', parentSessionId, 'done', 'main chat message'),
      ])

      expect(mockBridge.SessionSet).toHaveBeenCalledWith(
        parentSessionId,
        expect.objectContaining({
          id: parentSessionId,
          subAgents: expect.arrayContaining([
            expect.objectContaining({ id: childSessionId, name: 'Worker' }),
          ]),
        }),
      )

      // Clear store to verify on-demand loading
      resetAllStores()
      expect(useSubAgentStore.getState().agents).toHaveLength(0)

      const loadedData = await loadSessionData(parentSessionId)
      expect(loadedData?.subAgents).toHaveLength(1)
      expect(loadedData?.subAgents?.[0].id).toBe(childSessionId)

      await ensureSessionLoaded(parentSessionId)
      expect(useSubAgentStore.getState().agents).toHaveLength(1)
      expect(useSubAgentStore.getState().agents[0].name).toBe('Worker')

      setHostBridge(null)
    })

    it('sets isSubagent, parentSessionId, and inherits parent projectId when saving subagent session', async () => {
      const savedSessions: Record<string, unknown> = {}
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async (id: string) => {
          delete savedSessions[id]
        }),
        SessionList: vi.fn(async () => Object.keys(savedSessions)),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.setState({
        sessions: [
          {
            id: 'parent-123',
            projectId: 'proj-omega',
            title: 'Parent Session',
            pinned: false,
            createdAt: 100,
            updatedAt: 100,
          },
        ],
      })

      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          modelId: 'settings-global-model',
          reasoningLevel: 'medium',
        },
      })

      useSubAgentStore.setState({
        agents: [
          {
            id: 'agent-sub-1',
            name: 'Sub Explorer',
            color: '#4f46e5',
            icon: 'sparkle',
            modelId: 'gpt-4o',
            reasoningEffort: 'high',
            parentSessionId: 'parent-123',
            sessionId: 'child-session-1',
            status: 'completed',
            createdAt: 100,
            updatedAt: 100,
          },
        ],
      })

      const entries = [
        assistant('a1', 'child-session-1', 'done', 'child response'),
      ]

      await saveSessionData('child-session-1', entries)

      expect(mockBridge.SessionSet).toHaveBeenCalledWith(
        'child-session-1',
        expect.objectContaining({
          id: 'child-session-1',
          isSubagent: true,
          parentSessionId: 'parent-123',
          projectId: 'proj-omega',
          modelId: 'gpt-4o',
          reasoningEffort: 'high',
        }),
      )

      setHostBridge(null)
    })

    it('saveSessionData includes session title from useSessionStore in payload', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.getState().hydrate({
        sessions: [
          {
            id: 'title-sess-1',
            title: 'Custom Saved Title',
            pinned: false,
            createdAt: 100,
            updatedAt: 100,
          },
        ],
      })

      const entries = [
        assistant('a1', 'title-sess-1', 'done', 'assistant response'),
      ]

      await saveSessionData('title-sess-1', entries)

      expect(mockBridge.SessionSet).toHaveBeenCalledWith(
        'title-sess-1',
        expect.objectContaining({
          id: 'title-sess-1',
          title: 'Custom Saved Title',
        }),
      )

      setHostBridge(null)
    })

    it('saveSessionData includes session rightSidebar from useSessionStore in payload', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const rightSidebar = {
        collapsed: true,
        maximized: false,
        width: 320,
        activeTab: 'files',
        openTabs: ['files'],
        tabParams: { files: { rootPath: '/src' } },
      }

      useSessionStore.getState().hydrate({
        sessions: [
          {
            id: 'sidebar-sess-1',
            title: 'Sidebar Sess',
            pinned: false,
            createdAt: 100,
            updatedAt: 100,
            rightSidebar,
          },
        ],
      })

      const entries = [
        assistant('a1', 'sidebar-sess-1', 'done', 'assistant response'),
      ]

      await saveSessionData('sidebar-sess-1', entries)

      expect(mockBridge.SessionSet).toHaveBeenCalledWith(
        'sidebar-sess-1',
        expect.objectContaining({
          id: 'sidebar-sess-1',
          title: 'Sidebar Sess',
          rightSidebar,
        }),
      )

      setHostBridge(null)
    })

    it('saveSessionData includes explicit unread state in payload to ensure read state is reliably persisted to database', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.getState().hydrate({
        sessions: [
          {
            id: 'read-sess-1',
            title: 'Read Session',
            pinned: false,
            unread: undefined,
            createdAt: 100,
            updatedAt: 100,
          },
          {
            id: 'unread-sess-2',
            title: 'Unread Session',
            pinned: false,
            unread: true,
            createdAt: 100,
            updatedAt: 100,
          },
        ],
      })

      const entries = [
        assistant('a1', 'read-sess-1', 'done', 'response'),
      ]

      await saveSessionData('read-sess-1', entries)
      expect(mockBridge.SessionSet).toHaveBeenCalledWith(
        'read-sess-1',
        expect.objectContaining({
          id: 'read-sess-1',
          unread: false,
        }),
      )

      await saveSessionData('unread-sess-2', entries)
      expect(mockBridge.SessionSet).toHaveBeenCalledWith(
        'unread-sess-2',
        expect.objectContaining({
          id: 'unread-sess-2',
          unread: true,
        }),
      )

      setHostBridge(null)
    })

    it('cascade deletes child subagent sessions when parent session is deleted', async () => {
      const savedSessions: Record<string, unknown> = {}
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async (id: string) => {
          delete savedSessions[id]
        }),
        SessionList: vi.fn(async () => Object.keys(savedSessions)),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const parentSessionId = 'parent-sess-del'
      const childSessionId = 'child-agent-del'

      useSubAgentStore.setState({
        agents: [
          {
            id: childSessionId,
            parentSessionId,
            sessionId: childSessionId,
            name: 'ChildWorker',
            modelId: 'gpt-5.6',
            status: 'completed',
            color: '#9b7dff',
            icon: 'sparkle',
            createdAt: 100,
            updatedAt: 200,
          },
        ],
      })
      useMessageStore.getState().replaceSessionEntries(parentSessionId, [
        assistant('m1', parentSessionId, 'done', 'parent message'),
      ])
      useMessageStore.getState().replaceSessionEntries(childSessionId, [
        assistant('c1', childSessionId, 'done', 'child message'),
      ])

      await deleteSessionEntries(parentSessionId)

      // Both child and parent sessions should be deleted via bridge
      expect(mockBridge.SessionDelete).toHaveBeenCalledWith(childSessionId)
      expect(mockBridge.SessionDelete).toHaveBeenCalledWith(parentSessionId)

      // Stores should be cleaned up
      expect(useSubAgentStore.getState().agents).toHaveLength(0)
      expect(useMessageStore.getState().entriesBySession[parentSessionId]).toBeUndefined()
      expect(useMessageStore.getState().entriesBySession[childSessionId]).toBeUndefined()

      setHostBridge(null)
    })

    it('cascade deletes child subagent sessions even when parent was never loaded in memory', async () => {
      const savedSessions: Record<string, unknown> = {
        'unloaded-parent': {
          id: 'unloaded-parent',
          version: 2,
          entries: [{ id: 'm1', kind: 'user', content: [{ type: 'text', text: 'hi' }] }],
          subAgents: [
            {
              id: 'unloaded-child',
              sessionId: 'unloaded-child',
              parentSessionId: 'unloaded-parent',
              name: 'DiskChild',
              modelId: 'gpt-5.6',
              status: 'completed',
            },
          ],
        },
        'unloaded-child': {
          id: 'unloaded-child',
          version: 2,
          entries: [{ id: 'cm1', kind: 'assistant', content: [{ type: 'text', text: 'child reply' }] }],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async (id: string) => {
          delete savedSessions[id]
        }),
        SessionList: vi.fn(async () => Object.keys(savedSessions)),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      // Parent was never loaded into store
      expect(useSubAgentStore.getState().agents).toHaveLength(0)

      await deleteSessionEntries('unloaded-parent')

      // Bridge should have deleted both disk child and parent
      expect(mockBridge.SessionDelete).toHaveBeenCalledWith('unloaded-child')
      expect(mockBridge.SessionDelete).toHaveBeenCalledWith('unloaded-parent')

      setHostBridge(null)
    })

    it('savePersistedState never overwrites unvisited sessions and never puts subAgents into app-data.json', async () => {
      let savedKvState: any = null
      const savedSessions: Record<string, unknown> = {
        'unvisited-sess': {
          id: 'unvisited-sess',
          version: 2,
          entries: [{ id: 'u1', kind: 'user', content: [{ type: 'text', text: 'preserved' }] }],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async (id: string) => {
          delete savedSessions[id]
        }),
        SessionList: vi.fn(async () => Object.keys(savedSessions)),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async (_k: string, val: unknown) => {
          savedKvState = val
        }),
      }
      setHostBridge(mockBridge as any)

      const activeSessId = 'active-sess'
      useSessionStore.setState({
        sessions: [
          { id: activeSessId, title: 'Active', pinned: false, createdAt: 1, updatedAt: 1 },
          { id: 'unvisited-sess', title: 'Unvisited', pinned: false, createdAt: 2, updatedAt: 2 },
        ],
        currentSessionId: activeSessId,
      })
      useMessageStore.getState().replaceSessionEntries(activeSessId, [
        assistant('a1', activeSessId, 'done', 'active message'),
      ])

      const snapshot = serializeAppState()
      expect((snapshot as any).subAgents).toBeUndefined()

      await savePersistedState(snapshot)

      // KV store should NOT contain subAgents
      expect(savedKvState).not.toBeNull()
      expect(savedKvState.subAgents).toBeUndefined()

      // Active session should be saved
      expect(mockBridge.SessionSet).toHaveBeenCalledWith(activeSessId, expect.anything())
      // Unvisited session must NOT have been called with empty array
      expect(mockBridge.SessionSet).not.toHaveBeenCalledWith('unvisited-sess', expect.anything())

      setHostBridge(null)
    })

    it('ensureSessionLoaded preserves live in-memory entries while loading subagents', async () => {
      const parentSessionId = 'live-sess-1'
      const savedSessions: Record<string, unknown> = {
        [parentSessionId]: {
          id: parentSessionId,
          version: 2,
          entries: [assistant('old-1', parentSessionId, 'done', 'old snapshot')],
          subAgents: [
            {
              id: 'child-1',
              sessionId: 'child-1',
              parentSessionId,
              name: 'LiveChild',
              modelId: 'gpt-5.6',
              status: 'completed',
            },
          ],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async (id: string) => {
          delete savedSessions[id]
        }),
        SessionList: vi.fn(async () => Object.keys(savedSessions)),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      // Set live in-memory entries (e.g. active stream)
      useMessageStore.getState().replaceSessionEntries(parentSessionId, [
        assistant('live-1', parentSessionId, 'streaming', 'live text chunk'),
      ])

      await ensureSessionLoaded(parentSessionId)

      // Live messages in memory must NOT be overwritten by old snapshot
      const currentEntries = useMessageStore.getState().entriesBySession[parentSessionId]
      expect(currentEntries.map((entry) => entry.id)).toEqual(['old-1', 'live-1'])

      // But subagents from disk must be loaded
      expect(useSubAgentStore.getState().agents).toHaveLength(1)
      expect(useSubAgentStore.getState().agents[0].name).toBe('LiveChild')

      setHostBridge(null)
    })

    it.each(['standard', 'fast', 'max'])('restores executed subagent speed %s without reading global preferences', (speed) => {
      const [record] = sanitizeSubAgents([{
        id: 'speed-child', sessionId: 'speed-child', parentSessionId: 'parent',
        name: 'Worker', modelId: 'model', status: 'completed', speed,
        color: '#9b7dff', icon: 'sparkle', createdAt: 1, updatedAt: 2,
      }])
      expect(record?.speed).toBe(speed)
    })

    it('sanitizeSubAgents properly cleans up invalid fields and timestamps while preserving running and queued statuses', () => {
      const dirtyAgents = [
        {
          id: 'ag-1',
          sessionId: 'ag-1',
          name: 'Valid',
          parentSessionId: 'p-1',
          modelId: 'm-1',
          status: 'running' as const,
          color: '#123456',
          icon: 'unknown_icon' as any,
          reasoningEffort: 'off' as any,
        },
        {
          id: 'ag-ultra',
          sessionId: 'ag-ultra',
          name: 'Ultra',
          parentSessionId: 'p-1',
          modelId: 'm-ultra',
          status: 'queued' as const,
          icon: 'atom' as const,
          reasoningEffort: 'ultra' as any,
        },
        {
          id: 'ag-invalid-status',
          sessionId: 'ag-invalid-status',
          name: 'InvalidStatus',
          parentSessionId: 'p-1',
          status: 'weird_status' as any,
        },
        {
          // missing id - should be dropped
          sessionId: 'ag-2',
          name: 'Invalid',
        } as any,
      ]

      const sanitized = sanitizeSubAgents(dirtyAgents)
      expect(sanitized).toHaveLength(3)
      expect(sanitized[0].id).toBe('ag-1')
      expect(sanitized[0].status).toBe('running') // running preserved
      expect(sanitized[0].icon).toBe('sparkle') // fallback icon
      expect(sanitized[0].reasoningEffort).toBe('off') // preserved off effort
      expect(sanitized[0].createdAt).toBe(0) // default timestamp

      expect(sanitized[1].id).toBe('ag-ultra')
      expect(sanitized[1].status).toBe('queued') // queued preserved
      expect(sanitized[1].reasoningEffort).toBe('ultra') // preserved ultra effort

      expect(sanitized[2].id).toBe('ag-invalid-status')
      expect(sanitized[2].status).toBe('aborted') // invalid status coerced to aborted
    })

    it('mergeHostAgents preserves subagents from other parent sessions', () => {
      const agentA = {
        id: 'child-a',
        sessionId: 'child-a',
        parentSessionId: 'parent-a',
        name: 'Agent A',
        modelId: 'gpt-5.6',
        status: 'completed' as const,
        color: '#9b7dff',
        icon: 'sparkle' as const,
        createdAt: 1,
        updatedAt: 1,
      }
      const agentB = {
        id: 'child-b',
        sessionId: 'child-b',
        parentSessionId: 'parent-b',
        name: 'Agent B',
        modelId: 'gpt-5.6',
        status: 'completed' as const,
        color: '#3dd68c',
        icon: 'atom' as const,
        createdAt: 2,
        updatedAt: 2,
      }

      useSubAgentStore.setState({ agents: [agentA, agentB] })

      // Host for parent A emits updated agentA only
      const updatedAgentA = { ...agentA, lastMessage: 'Updated message' }
      useSubAgentStore.getState().mergeHostAgents([updatedAgentA])

      // Both agentA (updated) and agentB (retained) must be present
      const storeAgents = useSubAgentStore.getState().agents
      expect(storeAgents).toHaveLength(2)
      expect(storeAgents.find((a) => a.id === 'child-a')?.lastMessage).toBe('Updated message')
      expect(storeAgents.find((a) => a.id === 'child-b')?.name).toBe('Agent B')
    })

    it('migrates legacy app-data subagents to unvisited parent sessions without wiping entries', async () => {
      const savedSessions: Record<string, unknown> = {
        'unvisited-legacy-parent': {
          id: 'unvisited-legacy-parent',
          version: 2,
          entries: [
            assistant('u1', 'unvisited-legacy-parent', 'done', 'original entries'),
          ],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async (id: string) => {
          delete savedSessions[id]
        }),
        SessionList: vi.fn(async () => Object.keys(savedSessions)),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const legacySubAgent = {
        id: 'legacy-child-1',
        sessionId: 'legacy-child-1',
        parentSessionId: 'unvisited-legacy-parent',
        name: 'LegacyWorker',
        modelId: 'gpt-5.6',
        status: 'running' as const, // Should be sanitized to aborted
        color: '#9b7dff',
        icon: 'sparkle' as const,
        createdAt: 10,
        updatedAt: 20,
      }

      // applyPersistedState with legacy subAgents in app-state
      applyPersistedState({
        version: 2,
        settings: { ...DEFAULT_SETTINGS },
        projects: [],
        sessions: [
          { id: 'unvisited-legacy-parent', title: 'Legacy Parent', pinned: false, createdAt: 1, updatedAt: 1 },
        ],
        messagesBySession: {},
        currentSessionId: null,
        collapsedGroups: {},
        subAgents: [legacySubAgent],
      })

      // Store should have merged and sanitized the subagent
      expect(useSubAgentStore.getState().agents).toHaveLength(1)
      expect(useSubAgentStore.getState().agents[0].status).toBe('aborted')

      // Trigger persist write
      await savePersistedState(serializeAppState())

      // unvisited-legacy-parent session file should now have entries preserved AND subAgents updated
      const updatedFile = savedSessions['unvisited-legacy-parent'] as any
      expect(updatedFile).toBeDefined()
      expect(updatedFile.entries).toHaveLength(1)
      expect(updatedFile.entries[0].id).toBe('u1')
      expect(updatedFile.subAgents).toHaveLength(1)
      expect(updatedFile.subAgents[0].name).toBe('LegacyWorker')

      setHostBridge(null)
    })

    it('ensureSessionLoaded protects entries appended during loadSessionData await', async () => {
      const parentSessionId = 'race-parent-sess'
      let resolveSessionGet: (data: unknown) => void
      const getPromise = new Promise((resolve) => {
        resolveSessionGet = resolve
      })

      const mockBridge = {
        SessionGet: vi.fn(async () => getPromise),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      // Start loading
      const ensurePromise = ensureSessionLoaded(parentSessionId)

      // In flight, user sends a message
      useMessageStore.getState().appendEntry(assistant('live-append', parentSessionId, 'streaming', 'user chunk'))

      // Now resolve the disk read with old snapshot
      resolveSessionGet!({
        id: parentSessionId,
        version: 2,
        entries: [
          assistant('disk-old', parentSessionId, 'done', 'old data'),
          assistant('live-append', parentSessionId, 'done', 'stale data'),
        ],
        subAgents: [
          {
            id: 'child-race',
            sessionId: 'child-race',
            parentSessionId,
            name: 'RaceChild',
            modelId: 'gpt-5.6',
            status: 'completed',
          },
        ],
      })

      await ensurePromise

      // Live message must NOT be replaced
      const entries = useMessageStore.getState().entriesBySession[parentSessionId]
      expect(entries.map((entry) => entry.id)).toEqual(['disk-old', 'live-append'])
      expect(entries[1]).toEqual(assistant('live-append', parentSessionId, 'streaming', 'user chunk'))

      // Subagent must be loaded
      expect(useSubAgentStore.getState().agents).toHaveLength(1)
      expect(useSubAgentStore.getState().agents[0].name).toBe('RaceChild')

      setHostBridge(null)
    })

    it('ensureSessionLoaded preserves live spawned subagents while merging missing disk subagents', async () => {
      const parentSessionId = 'live-spawn-parent'
      const savedSessions: Record<string, unknown> = {
        [parentSessionId]: {
          id: parentSessionId,
          version: 2,
          entries: [assistant('m1', parentSessionId, 'done', 'hello')],
          subAgents: [
            {
              id: 'disk-sub-1',
              sessionId: 'disk-sub-1',
              parentSessionId,
              name: 'DiskSub',
              modelId: 'gpt-5.6',
              status: 'completed',
            },
          ],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      // Live newly spawned subagent in store before ensureSessionLoaded resolves
      useSubAgentStore.setState({
        agents: [
          {
            id: 'live-sub-1',
            sessionId: 'live-sub-1',
            parentSessionId,
            name: 'LiveSub',
            modelId: 'gpt-5.6',
            status: 'running',
            color: '#9b7dff',
            icon: 'sparkle',
            createdAt: 50,
            updatedAt: 50,
          },
        ],
      })

      await ensureSessionLoaded(parentSessionId)

      const storeAgents = useSubAgentStore.getState().agents
      expect(storeAgents).toHaveLength(2)
      expect(storeAgents.find((a) => a.id === 'live-sub-1')?.name).toBe('LiveSub')
      expect(storeAgents.find((a) => a.id === 'disk-sub-1')?.name).toBe('DiskSub')

      setHostBridge(null)
    })

    it('savePersistedState saves settings.json with stripped projects and cachedModels, and saves them to separate keys', async () => {
      const savedKvStore: Record<string, any> = {}
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async (k: string, val: unknown) => {
          savedKvStore[k] = val
        }),
      }
      setHostBridge(mockBridge as any)

      const testProject = {
        id: 'p-1',
        name: 'Project 1',
        path: '/test/path',
        pinned: true,
        createdAt: 100,
        updatedAt: 200,
      }
      const testModel = {
        id: 'gpt-4o',
        name: 'GPT-4o',
        provider: 'openai',
      }

      useProjectStore.setState({ projects: [testProject] })
      useSessionStore.setState({ sessions: [], currentSessionId: null })

      const snapshot = serializeAppState()
      snapshot.cachedModels = [testModel as any]
      await savePersistedState(snapshot)

      // projects, cachedModels, shortcuts, and ui should be saved to separate keys
      expect(savedKvStore['projects']).toEqual([testProject])
      expect(savedKvStore['cachedModels']).toEqual([testModel])
      expect(Array.isArray(savedKvStore['shortcuts'])).toBe(true)
      expect(savedKvStore['ui']).toBeDefined()
      expect(savedKvStore['ui'].theme).toBeDefined()

      // In app-state (settings.json), sessions, projects, cachedModels, subAgents, and UI settings should be stripped
      expect(savedKvStore['app-state']).not.toBeNull()
      expect(savedKvStore['app-state'].sessions).toEqual([])
      expect(savedKvStore['app-state'].projects).toBeUndefined()
      expect(savedKvStore['app-state'].cachedModels).toBeUndefined()
      expect(savedKvStore['app-state'].subAgents).toBeUndefined()
      expect(savedKvStore['app-state'].sidebarWidth).toBeUndefined()
      expect(savedKvStore['app-state'].settings.theme).toBeUndefined()

      setHostBridge(null)
    })

    it('loadPersistedState loads projects, cachedModels, and shortcuts from separate keys', async () => {
      const testProject = {
        id: 'p-separate',
        name: 'Separate Project',
        path: '/test/sep',
        pinned: false,
        createdAt: 100,
        updatedAt: 200,
      }
      const testModel = {
        id: 'claude-3-5-sonnet',
        name: 'Claude 3.5 Sonnet',
        provider: 'anthropic',
      }
      const testShortcuts = [
        {
          id: 'new-chat',
          shortcuts: [
            { ctrl: false, alt: false, shift: false, meta: true, key: 'N' },
            { ctrl: true, alt: false, shift: false, meta: false, key: 'N' },
          ],
        },
      ]

      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async (key: string) => {
          if (key === 'app-state') {
            return {
              version: 2,
              settings: { ...DEFAULT_SETTINGS },
              projects: [],
              sessions: [],
              messagesBySession: {},
              currentSessionId: null,
              collapsedGroups: {},
            }
          }
          if (key === 'projects') {
            return [testProject]
          }
          if (key === 'cachedModels') {
            return [testModel]
          }
          if (key === 'shortcuts') {
            return testShortcuts
          }
          if (key === 'ui') {
            return {
              theme: 'light',
              accentColor: '#123456',
              sidebarWidth: 350,
              showBottomPanel: true,
            }
          }
          return null
        }),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const loaded = await loadPersistedState()
      expect(loaded).not.toBeNull()
      expect(loaded?.projects).toEqual([testProject])
      expect(loaded?.cachedModels).toEqual([testModel])
      expect(loaded?.settings.shortcuts?.['new-chat']).toEqual([
        { ctrl: false, alt: false, shift: false, meta: true, key: 'N' },
        { ctrl: true, alt: false, shift: false, meta: false, key: 'N' },
      ])
      expect(loaded?.settings.theme).toBe('light')
      expect(loaded?.settings.accentColor).toBe('#123456')
      expect(loaded?.sidebarWidth).toBe(350)
      expect(loaded?.settings.showBottomPanel).toBe(true)

      setHostBridge(null)
    })

    it('savePersistedState saves app-data.json with empty sessions array without calling SessionSetMeta', async () => {
      let savedKvState: any = null
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async (_k: string, val: unknown) => {
          savedKvState = val
        }),
      }
      setHostBridge(mockBridge as any)

      const session1 = {
        id: 's-1',
        title: 'Session One',
        projectId: 'p-1',
        branch: 'main',
        pinned: true,
        createdAt: 100,
        updatedAt: 200,
      }
      const session2 = {
        id: 's-2',
        title: 'Session Two',
        pinned: false,
        createdAt: 300,
        updatedAt: 400,
      }

      useSessionStore.setState({
        sessions: [session1, session2],
        currentSessionId: 's-1',
      })

      const snapshot = serializeAppState()
      await savePersistedState(snapshot)

      // In app-data.json (KVStore), sessions must be empty array and messagesBySession empty
      expect(savedKvState).not.toBeNull()
      expect(savedKvState.sessions).toEqual([])
      expect(savedKvState.messagesBySession).toEqual({})
      expect(savedKvState.subAgents).toBeUndefined()

      // SessionSetMeta should NOT be called during global persist
      expect(mockBridge.SessionSetMeta).not.toHaveBeenCalled()

      setHostBridge(null)
    })

    it('loadPersistedState populates sessions directly from SessionListSessions', async () => {
      const sqliteSessions = [
        {
          id: 'sqlite-s1',
          title: 'SQLite Session 1',
          projectId: 'p-1',
          branch: 'dev',
          pinned: true,
          createdAt: 100,
          updatedAt: 200,
        },
        {
          id: 'sqlite-s2',
          title: 'SQLite Session 2',
          pinned: false,
          createdAt: 300,
          updatedAt: 400,
        },
      ]

      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['sqlite-s1', 'sqlite-s2']),
        SessionListSessions: vi.fn(async () => sqliteSessions),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => ({
          version: 2,
          settings: { ...DEFAULT_SETTINGS },
          projects: [],
          sessions: [], // stripped in app-data.json
          messagesBySession: {},
          currentSessionId: 'sqlite-s1',
          collapsedGroups: {},
        })),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const loaded = await loadPersistedState()
      expect(loaded).not.toBeNull()
      expect(loaded?.sessions).toEqual(sqliteSessions)
      expect(loaded?.currentSessionId).toBe('sqlite-s1')

      setHostBridge(null)
    })

    it('loadPersistedState does not migrate legacy sessions from settings.json / app-data.json to SQLite via SessionSetMeta when SQLite is empty', async () => {
      const legacySessions = [
        {
          id: 'legacy-s1',
          title: 'Legacy Session 1',
          pinned: false,
          createdAt: 100,
          updatedAt: 200,
        },
      ]
      const sqliteStore = new Map<string, any>()

      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => Array.from(sqliteStore.keys())),
        SessionListSessions: vi.fn(async () => Array.from(sqliteStore.values())),
        SessionSetMeta: vi.fn(async (meta: any) => {
          sqliteStore.set(meta.id, {
            ...meta,
            unread: meta.unread === true ? true : undefined,
          })
        }),
        KVStoreGet: vi.fn(async () => ({
          version: 2,
          settings: { ...DEFAULT_SETTINGS },
          projects: [],
          sessions: legacySessions,
          messagesBySession: {},
          currentSessionId: 'legacy-s1',
          collapsedGroups: {},
        })),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const loaded = await loadPersistedState()
      expect(loaded).not.toBeNull()
      expect(loaded?.sessions).toEqual([])
      expect(mockBridge.SessionSetMeta).not.toHaveBeenCalled()

      setHostBridge(null)
    })

    it('loadPersistedState uses authoritative SQLite sessions and ignores legacy metadata in settings.json', async () => {
      const legacySessions = [
        {
          id: 's-1',
          title: 'Customized Title From App Data',
          pinned: true,
          branch: 'feat/legacy-branch',
          createdAt: 100,
          updatedAt: 300,
        },
      ]

      const sqliteStore = new Map<string, any>([
        [
          's-1',
          {
            id: 's-1',
            title: 'Initial DB Title',
            pinned: false,
            createdAt: 100,
            updatedAt: 200,
          },
        ],
        [
          's-2',
          {
            id: 's-2',
            title: 'Session Two In SQLite',
            pinned: false,
            createdAt: 200,
            updatedAt: 250,
          },
        ],
      ])

      const callOrder: string[] = []

      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => Array.from(sqliteStore.keys())),
        SessionListSessions: vi.fn(async () => {
          callOrder.push('SessionListSessions')
          return Array.from(sqliteStore.values())
        }),
        SessionSetMeta: vi.fn(async (meta: any) => {
          callOrder.push(`SessionSetMeta:${meta.id}`)
          const existing = sqliteStore.get(meta.id) ?? {}
          sqliteStore.set(meta.id, {
            ...existing,
            ...meta,
            unread: meta.unread === true ? true : undefined,
          })
        }),
        KVStoreGet: vi.fn(async () => ({
          version: 2,
          settings: { ...DEFAULT_SETTINGS },
          projects: [],
          sessions: legacySessions,
          messagesBySession: {},
          currentSessionId: 's-1',
          collapsedGroups: {},
        })),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const loaded = await loadPersistedState()
      expect(loaded).not.toBeNull()
      // SessionSetMeta should NOT be called
      expect(mockBridge.SessionSetMeta).not.toHaveBeenCalled()
      // SQLite store retains its original data without overwrite
      expect(sqliteStore.get('s-1')).toEqual(
        expect.objectContaining({
          id: 's-1',
          title: 'Initial DB Title',
          pinned: false,
        }),
      )
      // Authoritative list returned from SQLite
      expect(loaded?.sessions).toHaveLength(2)
      expect(loaded?.sessions.find((s) => s.id === 's-1')?.title).toBe('Initial DB Title')

      setHostBridge(null)
    })

    it('preserves and loads cliProxyApi settings when app-state in KVStore lacks projects array', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async (key: string) => {
          if (key === 'app-state') {
            return {
              version: 2,
              settings: {
                ...DEFAULT_SETTINGS,
                cliProxyApi: {
                  baseUrl: 'http://127.0.0.1:8317',
                  apiKey: 'sk-persisted-secret-key',
                },
              },
            }
          }
          if (key === 'projects') return []
          return null
        }),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const loaded = await loadPersistedState()
      expect(loaded).not.toBeNull()
      expect(loaded?.settings.cliProxyApi).toEqual({
        baseUrl: 'http://127.0.0.1:8317',
        apiKey: 'sk-persisted-secret-key',
      })

      setHostBridge(null)
    })

    it('loads desktop cliProxyApi through browser host KV store without Electron native runtime', async () => {
      const originalWebSocket = globalThis.WebSocket
      class MockWebSocket {
        static OPEN = 1
        readyState = 1
        send = vi.fn()
        close = vi.fn()
        addEventListener = vi.fn()
        removeEventListener = vi.fn()
      }
      globalThis.WebSocket = MockWebSocket as any

      setHostBridge(null)
      __setCachedBrowserClientForTests(null)
      expect(isNativeRuntime()).toBe(false)

      const client = new BrowserBridgeClient()
      client.invoke = vi.fn(async (_handle: string, method: string, args?: unknown[]) => {
        if (method === 'kvstore:get') {
          const key = Array.isArray(args) ? args[0] : undefined
          if (key === 'app-state') {
            return {
              version: 2,
              settings: {
                ...DEFAULT_SETTINGS,
                cliProxyApi: {
                  baseUrl: 'http://127.0.0.1:8317',
                  apiKey: 'sk-browser-reuse-key',
                },
              },
              sessions: [],
              messagesBySession: {},
              currentSessionId: null,
              collapsedGroups: {},
            }
          }
          if (key === 'projects') return []
          return null
        }
        if (method === 'session:listSessions') return []
        return undefined
      }) as typeof client.invoke

      __setCachedBrowserClientForTests(client)
      expect(isNativeRuntime()).toBe(false)
      expect(canUseHostKvStore()).toBe(true)

      const loaded = await loadPersistedState()
      expect(loaded?.settings.cliProxyApi).toEqual({
        baseUrl: 'http://127.0.0.1:8317',
        apiKey: 'sk-browser-reuse-key',
      })

      __setCachedBrowserClientForTests(null)
      client.dispose()
      globalThis.WebSocket = originalWebSocket
    })

    it('loadPersistedState loads sessions from SQLite when settings.json / app-data.json data is null or empty', async () => {
      const sqliteSessions = [
        {
          id: 'fresh-db-s1',
          title: 'Fresh DB Session',
          pinned: false,
          createdAt: 500,
          updatedAt: 600,
        },
      ]

      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['fresh-db-s1']),
        SessionListSessions: vi.fn(async () => sqliteSessions),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null), // settings.json is missing/empty
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const loaded = await loadPersistedState()
      expect(loaded).not.toBeNull()
      expect(loaded?.sessions).toEqual(sqliteSessions)
      expect(loaded?.currentSessionId).toBe('fresh-db-s1')

      setHostBridge(null)
    })

    it('persists and loads unread session state via SessionSetMeta and SessionListSessions', async () => {
      const syncedMeta: any[] = []
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['unread-s1']),
        SessionListSessions: vi.fn<() => Promise<any[]>>(async () => [
          {
            id: 'unread-s1',
            title: 'Unread Chat',
            pinned: false,
            unread: true,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ]),
        SessionSetMeta: vi.fn(async (meta: unknown) => {
          syncedMeta.push(meta)
        }),
        KVStoreGet: vi.fn(async () => ({
          version: 2,
          settings: { ...DEFAULT_SETTINGS },
          projects: [],
          sessions: [],
          messagesBySession: {},
          currentSessionId: 'unread-s1',
          collapsedGroups: {},
        })),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.setState({
        sessions: [
          {
            id: 'unread-s1',
            title: 'Unread Chat',
            pinned: false,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        currentSessionId: 'unread-s1',
      })

      // Mark unread triggers SessionService.update -> SessionSetMeta({ id: 'unread-s1', unread: true })
      await getHostServices().sessions.update('unread-s1', { unread: true })

      expect(mockBridge.SessionSetMeta).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'unread-s1',
          unread: true,
        }),
      )

      const loaded = await loadPersistedState()
      expect(loaded?.sessions[0].unread).toBe(true)

      // Mark read and verify SessionSetMeta called with unread: false
      mockBridge.SessionListSessions.mockResolvedValueOnce([
        {
          id: 'unread-s1',
          title: 'Unread Chat',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ])

      await getHostServices().sessions.update('unread-s1', { unread: false })

      expect(mockBridge.SessionSetMeta).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: 'unread-s1',
          unread: false,
        }),
      )

      const loadedAfterRead = await loadPersistedState()
      expect(loadedAfterRead?.sessions[0].unread).toBeUndefined()

      setHostBridge(null)
    })

    it('reloadSessionFromDisk replaces session entries in messageStore even if session was already loaded', async () => {
      const diskEntries = [
        assistant('m-disk-1', 's-reload', 'done', 'fresh text from disk'),
      ]
      const diskSubAgents = [
        {
          id: 'sub-disk-1',
          sessionId: 'sub-disk-1',
          parentSessionId: 's-reload',
          name: 'FreshSub',
          modelId: 'gpt-5.6',
          status: 'completed' as const,
        },
      ]

      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => {
          if (id === 's-reload') {
            return {
              id: 's-reload',
              version: 2,
              entries: diskEntries,
              subAgents: diskSubAgents,
            }
          }
          return null
        }),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['s-reload']),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      // Pre-populate messageStore with stale entries
      useMessageStore.getState().replaceSessionEntries('s-reload', [
        assistant('m-stale-1', 's-reload', 'done', 'stale text'),
      ])
      // Ensure session is marked as already loaded
      await ensureSessionLoaded('s-reload')
      expect(useMessageStore.getState().entriesBySession['s-reload'].map((entry) => entry.id)).toEqual(['m-disk-1', 'm-stale-1'])

      // Call reloadSessionFromDisk
      const result = await reloadSessionFromDisk('s-reload')

      expect(result).toHaveLength(1)
      expect(result[0].id).toBe('m-disk-1')

      // Message store entries must be replaced with fresh disk entries
      const currentEntries = useMessageStore.getState().entriesBySession['s-reload']
      expect(currentEntries).toHaveLength(1)
      expect(currentEntries[0].id).toBe('m-disk-1')

      // Subagent store must have subagent merged
      const agents = useSubAgentStore.getState().agents
      expect(agents.some((a) => a.id === 'sub-disk-1')).toBe(true)

      setHostBridge(null)
    })

    it('removeRemoteSession cleans local cache without calling SessionDelete on bridge', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.setState({
        sessions: [
          { id: 'sess-remote-del', title: 'Remote Del', pinned: false, createdAt: 1, updatedAt: 1 },
        ],
        currentSessionId: 'sess-remote-del',
      })

      useMessageStore.getState().replaceSessionEntries('sess-remote-del', [
        assistant('m1', 'sess-remote-del', 'done', 'hello'),
      ])

      useSubAgentStore.setState({
        agents: [
          {
            id: 'child-remote-1',
            sessionId: 'child-remote-1',
            parentSessionId: 'sess-remote-del',
            name: 'Child',
            modelId: 'gpt-4o',
            status: 'completed',
            color: '#9b7dff',
            icon: 'sparkle',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      })

      bindPersistence()

      // Call removeRemoteSession
      useSessionStore.getState().removeRemoteSession('sess-remote-del')

      // Flush microtasks for store subscriber
      await Promise.resolve()
      await Promise.resolve()

      // SessionDelete must NOT be called on bridge
      expect(mockBridge.SessionDelete).not.toHaveBeenCalled()

      // Local memory / cache must be cleaned
      expect(useSessionStore.getState().sessions).toHaveLength(0)
      expect(useMessageStore.getState().entriesBySession['sess-remote-del']).toBeUndefined()
      expect(useSubAgentStore.getState().agents).toHaveLength(0)

      // Directly invoking deleteSessionLocalCache should also be safe and idempotent
      await deleteSessionLocalCache('sess-remote-del')
      expect(mockBridge.SessionDelete).not.toHaveBeenCalled()
      mockBridge.SessionSet.mockClear()
      await saveSessionData('sess-remote-del', [assistant('late', 'sess-remote-del', 'done', 'late')])
      expect(mockBridge.SessionSet).not.toHaveBeenCalled()

      setHostBridge(null)
    })

    it('loadPersistedState does not sync legacy metadata from settings.json with explicit unread boolean', async () => {
      const syncedMeta: any[] = []
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['legacy-s1', 'legacy-s2']),
        SessionListSessions: vi.fn(async () => [
          {
            id: 'legacy-s1',
            title: 'Legacy S1',
            pinned: false,
            createdAt: 100,
            updatedAt: 200,
          },
          {
            id: 'legacy-s2',
            title: 'Legacy S2',
            pinned: true,
            unread: true,
            createdAt: 300,
            updatedAt: 400,
          },
        ]),
        SessionSetMeta: vi.fn(async (meta: any) => {
          if (meta.id === 'legacy-fail') {
            throw new Error('Individual meta sync failure')
          }
          syncedMeta.push(meta)
        }),
        KVStoreGet: vi.fn(async () => ({
          version: 2,
          settings: { ...DEFAULT_SETTINGS },
          projects: [],
          sessions: [
            {
              id: 'legacy-s1',
              title: 'Legacy S1',
              pinned: false,
              createdAt: 100,
              updatedAt: 200,
            },
            {
              id: 'legacy-fail',
              title: 'Legacy Fail',
              pinned: false,
              createdAt: 200,
              updatedAt: 250,
            },
            {
              id: 'legacy-s2',
              title: 'Legacy S2',
              pinned: true,
              unread: true,
              createdAt: 300,
              updatedAt: 400,
            },
          ],
          messagesBySession: {},
          currentSessionId: 'legacy-s1',
          collapsedGroups: {},
        })),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const loaded = await loadPersistedState()
      expect(loaded).not.toBeNull()
      expect(mockBridge.SessionSetMeta).not.toHaveBeenCalled()
      expect(loaded?.sessions).toHaveLength(2)
      expect(loaded?.sessions[0].id).toBe('legacy-s1')
      expect(loaded?.sessions[1].id).toBe('legacy-s2')

      setHostBridge(null)
    })

    it('reloadSessionFromDisk suppresses persistence and does not trigger SessionSet echo loop', async () => {
      __resetPersistenceForTests()
      const savedSessions: Record<string, unknown> = {
        's-echo': {
          id: 's-echo',
          version: 2,
          entries: [assistant('m-disk', 's-echo', 'done', 'disk content')],
          subAgents: [
            {
              id: 'sub-echo-1',
              sessionId: 'sub-echo-1',
              parentSessionId: 's-echo',
              name: 'DiskSub',
              modelId: 'gpt-5.6',
              status: 'completed',
              color: '#9b7dff',
              icon: 'sparkle',
              createdAt: 10,
              updatedAt: 20,
            },
          ],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: vi.fn(async (id: string, data: unknown) => {
          savedSessions[id] = data
        }),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['s-echo']),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      bindPersistence()

      // Initial entries in message store
      useMessageStore.getState().replaceSessionEntries('s-echo', [
        assistant('m-init', 's-echo', 'done', 'initial content'),
      ])

      // Flush debounce timer from initial setup
      await flushPendingPersistence()
      mockBridge.SessionSet.mockClear()

      // Reload from disk
      await reloadSessionFromDisk('s-echo')

      // Wait past debounce time
      await new Promise((resolve) => setTimeout(resolve, 500))

      // SessionSet must NOT have been called due to reloadDepth suppression
      expect(mockBridge.SessionSet).not.toHaveBeenCalled()

      setHostBridge(null)
    })

    it('invalidateSessionDiskCache allows ensureSessionLoaded to fetch fresh data from disk', async () => {
      let fetchCount = 0
      const savedSessions: Record<string, unknown> = {
        s1: {
          id: 's1',
          version: 2,
          entries: [assistant('m1', 's1', 'done', 'first disk read')],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => {
          fetchCount += 1
          return savedSessions[id] ?? null
        }),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['s1']),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      // 1. Call ensureSessionLoaded('s1') when disk has msg-1 (memory now has msg-1).
      const first = await ensureSessionLoaded('s1')
      expect(first).toHaveLength(1)
      expect(first[0].id).toBe('m1')
      expect(useMessageStore.getState().getEntries('s1')[0].id).toBe('m1')
      expect(fetchCount).toBe(1)

      // Calling ensureSessionLoaded again while cached does not re-fetch
      await ensureSessionLoaded('s1')
      expect(fetchCount).toBe(1)

      // 2. Invalidate cache with invalidateSessionDiskCache('s1').
      invalidateSessionDiskCache('s1')

      // 3. Update disk mock to return msg-2.
      savedSessions['s1'] = {
        id: 's1',
        version: 2,
        entries: [assistant('m2', 's1', 'done', 'fresh disk read')],
      }

      // 4. Call ensureSessionLoaded('s1') again.
      const second = await ensureSessionLoaded('s1')

      // 5. Assert that ensureSessionLoaded('s1') returns msg-2 and useMessageStore.getState().getEntries('s1') has msg-2.
      expect(fetchCount).toBe(2)
      expect(second).toHaveLength(1)
      expect(second[0].id).toBe('m2')
      const freshEntries = useMessageStore.getState().getEntries('s1')
      expect(freshEntries).toHaveLength(1)
      expect(freshEntries[0].id).toBe('m2')

      setHostBridge(null)
    })

    it('ensureSessionLoaded guards against stale disk overwrite while session is running', async () => {
      let fetchCount = 0
      const savedSessions: Record<string, unknown> = {
        's-running': {
          id: 's-running',
          version: 2,
          entries: [{ ...assistant('m-disk', 's-running', 'done', 'old disk version'), createdAt: 10 }],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => {
          fetchCount += 1
          return savedSessions[id] ?? null
        }),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['s-running']),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      // Put live in-memory entry
      useMessageStore
        .getState()
        .replaceSessionEntries('s-running', [
          { ...assistant('m-live', 's-running', 'done', 'live in-memory message'), createdAt: 20 },
        ])

      // Mark session as actively running
      useSessionRunStore.getState().setRun('s-running', {
        sessionId: 's-running',
        runId: 'run-1',
        status: 'running',
        clientId: 'c1',
        updatedAt: Date.now(),
      })

      // Invalidate disk cache
      invalidateSessionDiskCache('s-running')

      // Call ensureSessionLoaded while running — merges disk entries while preserving live entry
      const runningEntries = await ensureSessionLoaded('s-running')
      expect(fetchCount).toBe(1)
      expect(runningEntries).toHaveLength(2)
      expect(runningEntries.map((e) => e.id)).toEqual(['m-disk', 'm-live'])
      expect(useMessageStore.getState().getEntries('s-running').map((e) => e.id)).toEqual(['m-disk', 'm-live'])

      // Now session becomes idle
      useSessionRunStore.getState().clearRun('s-running')

      // Call ensureSessionLoaded when idle — returns cached merged entries
      const idleEntries = await ensureSessionLoaded('s-running')
      expect(fetchCount).toBe(1)
      expect(idleEntries).toHaveLength(2)
      expect(idleEntries.map((e) => e.id)).toEqual(['m-disk', 'm-live'])

      setHostBridge(null)
    })

    it('markRemoteSessionDeleted prevents SessionDelete when session is removed from store', async () => {
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.setState({
        sessions: [
          { id: 'sess-marked', title: 'Marked Session', pinned: false, createdAt: 1, updatedAt: 1 },
        ],
        currentSessionId: 'sess-marked',
      })

      bindPersistence()

      // Mark session as remotely deleted
      markRemoteSessionDeleted('sess-marked')

      // Remove from sessionStore
      useSessionStore.setState({
        sessions: [],
        currentSessionId: null,
      })

      await Promise.resolve()
      await Promise.resolve()

      // SessionDelete must NOT have been called on bridge
      expect(mockBridge.SessionDelete).not.toHaveBeenCalled()

      setHostBridge(null)
    })

    it('withSuppressedPersistence suppresses project, message, and subagent store persistence callbacks', async () => {
      const writeSpy = vi.fn(async () => {})
      bindPersistence({ write: writeSpy, debounceMs: 10 })

      withSuppressedPersistence(() => {
        useProjectStore.getState().hydrate([
          {
            id: 'project-suppressed',
            name: 'Remote Project',
            path: '/workspace/remote-project',
            pinned: false,
            createdAt: 1,
            updatedAt: 1,
          },
        ])
        useMessageStore.getState().appendEntry(assistant('m-suppressed', 's-test', 'done', 'hello'))
      })

      await new Promise((r) => setTimeout(r, 50))
      expect(writeSpy).not.toHaveBeenCalled()
    })

    it('hydrateEmptySessionFromDisk preserves live stream entry appended during await and prepends missing disk history', async () => {
      let resolveSessionGet!: (value: unknown) => void
      const sessionGetPromise = new Promise((resolve) => {
        resolveSessionGet = resolve
      })

      const diskPayload = {
        id: 's-race',
        version: 2,
        entries: [
          {
            id: 'u-disk-1',
            sessionId: 's-race',
            kind: 'user',
            version: 1,
            createdAt: 10,
            content: [{ type: 'text', text: 'Disk user prompt' }],
          },
        ],
      }

      const mockBridge = {
        SessionGet: vi.fn(async () => {
          await sessionGetPromise
          return diskPayload
        }),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['s-race']),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      // Initial in-memory state is empty
      useMessageStore.setState({ entriesBySession: { 's-race': [] } })

      // Start hydration (stays in-flight waiting for SessionGet)
      const hydratePromise = hydrateEmptySessionFromDisk('s-race')

      // Live streaming assistant entry arrives while hydration is in flight
      const liveEntry = {
        ...assistant('a-live-1', 's-race', 'streaming', 'Streaming token response...'),
        createdAt: 20,
      }
      useMessageStore.getState().appendEntry(liveEntry)

      // Resolve disk read
      resolveSessionGet(diskPayload)
      const finalEntries = await hydratePromise

      // Live entry preserved, disk entry prepended before it
      expect(finalEntries).toHaveLength(2)
      expect(finalEntries[0]?.id).toBe('u-disk-1')
      expect(finalEntries[1]?.id).toBe('a-live-1')
      expect((finalEntries[1] as AssistantEntry).content[0]).toMatchObject({
        type: 'text',
        text: 'Streaming token response...',
      })

      const storeEntries = useMessageStore.getState().getEntries('s-race')
      expect(storeEntries).toHaveLength(2)
      expect(storeEntries[0]?.id).toBe('u-disk-1')
      expect(storeEntries[1]?.id).toBe('a-live-1')

      setHostBridge(null)
    })

    it('ensureSessionLoaded on a running session with empty memory loads disk entries safely', async () => {
      const diskPayload = {
        id: 's-running-init',
        version: 2,
        entries: [
          {
            id: 'u-init-prompt',
            sessionId: 's-running-init',
            kind: 'user',
            version: 1,
            createdAt: 100,
            content: [{ type: 'text', text: 'Initial prompt from disk' }],
          },
        ],
      }

      const mockBridge = {
        SessionGet: vi.fn(async () => diskPayload),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => ['s-running-init']),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.setState({
        sessions: [
          { id: 's-running-init', title: 'Running Session', pinned: false, createdAt: 100, updatedAt: 100 },
        ],
        currentSessionId: 's-running-init',
      })

      // Mark session as running
      useSessionRunStore.getState().setRun('s-running-init', {
        sessionId: 's-running-init',
        runId: 'run-running-1',
        status: 'running',
        clientId: 'client-runner',
        updatedAt: Date.now(),
      })

      // In-memory entries empty
      useMessageStore.setState({ entriesBySession: { 's-running-init': [] } })

      const entries = await ensureSessionLoaded('s-running-init')
      expect(entries).toHaveLength(1)
      expect(entries[0]?.id).toBe('u-init-prompt')
      expect(useMessageStore.getState().getEntries('s-running-init')[0]?.id).toBe('u-init-prompt')

      setHostBridge(null)
    })

    it('savePersistedState in browser environment skips saving session data for sessions that are currently running remotely', async () => {
      const originalUa = navigator.userAgent
      Object.defineProperty(navigator, 'userAgent', {
        value: 'Mozilla/5.0 Chrome/120.0 Safari/537.36',
        configurable: true,
      })

      const savedSessions: Record<string, unknown> = {}
      const sessionSetSpy = vi.fn(async (id: string, payload: unknown) => {
        savedSessions[id] = payload
      })

      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
        SessionSet: sessionSetSpy,
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => []),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      const remoteRunningSessionId = 'sess-remote-running'
      const localIdleSessionId = 'sess-local-idle'

      // Set active remote run for sess-remote-running
      useSessionRunStore.getState().setRun(remoteRunningSessionId, {
        sessionId: remoteRunningSessionId,
        runId: 'run-remote-1',
        status: 'running',
        clientId: 'remote-client-1',
        updatedAt: Date.now(),
      })

      const snapshot: PersistedAppState = {
        version: 2,
        settings: { ...DEFAULT_SETTINGS },
        projects: [],
        sessions: [
          { id: remoteRunningSessionId, title: 'Remote Running', pinned: false, createdAt: 1, updatedAt: 1 },
          { id: localIdleSessionId, title: 'Local Idle', pinned: false, createdAt: 1, updatedAt: 1 },
        ],
        messagesBySession: {
          [remoteRunningSessionId]: [assistant('m-remote', remoteRunningSessionId, 'streaming', 'partial mirror text')],
          [localIdleSessionId]: [assistant('m-idle', localIdleSessionId, 'done', 'completed text')],
        },
        currentSessionId: remoteRunningSessionId,
        collapsedGroups: {},
      }

      await savePersistedState(snapshot)

      // sessionSetSpy must NOT be called for remote running session, but MUST be called for local idle session
      const savedIds = sessionSetSpy.mock.calls.map((call) => call[0])
      expect(savedIds).not.toContain(remoteRunningSessionId)
      expect(savedIds).toContain(localIdleSessionId)

      Object.defineProperty(navigator, 'userAgent', {
        value: originalUa,
        configurable: true,
      })
      setHostBridge(null)
    })

    it('ensureSessionLoaded on a running session with existing in-memory user entry merges missing disk assistant entries safely without destroying live streaming entries', async () => {
      const sessionId = 's-running-merge'
      const diskPayload = {
        id: sessionId,
        version: 2,
        entries: [
          {
            id: 'u-disk-hist',
            sessionId,
            kind: 'user',
            version: 1,
            createdAt: 100,
            content: [{ type: 'text', text: 'Historical question from disk' }],
          },
          {
            id: 'a-disk-hist',
            sessionId,
            kind: 'assistant',
            version: 1,
            createdAt: 200,
            content: [{ type: 'text', text: 'Historical answer from disk' }],
            status: 'done',
            stopReason: 'stop',
          },
        ],
      }

      const mockBridge = {
        SessionGet: vi.fn(async () => diskPayload),
        SessionSet: vi.fn(async () => {}),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => [sessionId]),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      useSessionStore.setState({
        sessions: [
          { id: sessionId, title: 'Running Merge Session', pinned: false, createdAt: 100, updatedAt: 100 },
        ],
        currentSessionId: sessionId,
      })

      // Mark session as actively running
      useSessionRunStore.getState().setRun(sessionId, {
        sessionId,
        runId: 'run-merge-1',
        status: 'running',
        clientId: 'client-active',
        updatedAt: Date.now(),
      })

      // Live in-memory entries: new user prompt and active streaming assistant response
      const liveUserEntry = {
        id: 'u-live-new',
        sessionId,
        kind: 'user' as const,
        version: 1 as const,
        createdAt: 300,
        content: [{ type: 'text' as const, text: 'Follow up question' }],
      }
      const liveStreamingAssistant = {
        ...assistant('a-live-streaming', sessionId, 'streaming', 'Streaming follow up answer...'),
        createdAt: 400,
      }
      useMessageStore.setState({
        entriesBySession: {
          [sessionId]: [liveUserEntry, liveStreamingAssistant],
        },
      })

      const entries = await ensureSessionLoaded(sessionId)

      // Merges disk historical entries and keeps live entries in deterministic createdAt order
      expect(entries).toHaveLength(4)
      expect(entries.map((e) => e.id)).toEqual([
        'u-disk-hist',
        'a-disk-hist',
        'u-live-new',
        'a-live-streaming',
      ])

      const storeEntries = useMessageStore.getState().getEntries(sessionId)
      expect(storeEntries).toHaveLength(4)
      expect(storeEntries.map((e) => e.id)).toEqual([
        'u-disk-hist',
        'a-disk-hist',
        'u-live-new',
        'a-live-streaming',
      ])
      // Live streaming entry is preserved intact
      expect((storeEntries[3] as AssistantEntry).status).toBe('streaming')

      setHostBridge(null)
    })

    it('persists and restores failed and ready worktree setups across session hydration', async () => {
      const sessionId = 'wt-persist-session-1'
      const failedSetup = {
        sessionId,
        status: 'error' as const,
        stepWorkspace: 'done' as const,
        stepCheckout: 'done' as const,
        stepEnvironment: 'error' as const,
        worktreePath: '/worktrees/persisted-failed',
        sourceTreePath: '/projects/repo',
        branch: 'codex/fix-something',
        environmentId: 'proj-1',
        environmentName: 'My Project',
        logs: 'Exit code 127: command not found: make',
        exitCode: 127,
        error: 'Exit code 127',
        expandedDetails: true,
      }

      useSessionStore.setState({
        sessions: [
          {
            id: sessionId,
            title: 'Failed Worktree Session',
            pinned: false,
            workLocation: 'worktree',
            worktreePath: '/worktrees/persisted-failed',
            environmentId: 'proj-1',
            worktreeSetup: failedSetup,
            createdAt: 100,
            updatedAt: 100,
          },
        ],
        currentSessionId: sessionId,
      })
      useWorktreeSetupStore.setState({
        setups: {
          [sessionId]: failedSetup,
        },
      })

      // 1. Test savePersistedState saves worktreeSetup into payload
      let savedPayload: unknown = null
      const mockBridge = {
        SessionGet: vi.fn(async () => null),
        SessionSet: vi.fn(async (_sid: string, data: unknown) => {
          savedPayload = data
        }),
        SessionDelete: vi.fn(async () => {}),
        SessionList: vi.fn(async () => [sessionId]),
        SessionListSessions: vi.fn(async () => []),
        SessionSetMeta: vi.fn(async () => {}),
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet: vi.fn(async () => {}),
      }
      setHostBridge(mockBridge as any)

      await saveSessionData(sessionId, [])
      expect(savedPayload).toMatchObject({
        id: sessionId,
        workLocation: 'worktree',
        worktreePath: '/worktrees/persisted-failed',
        environmentId: 'proj-1',
        worktreeSetup: failedSetup,
      })

      // 2. Simulate application restart with applyPersistedState
      useWorktreeSetupStore.setState({ setups: {} })
      expect(useWorktreeSetupStore.getState().getSetup(sessionId)).toBeUndefined()

      applyPersistedState({
        version: 2,
        settings: { ...DEFAULT_SETTINGS },
        projects: [],
        sessions: [
          {
            id: sessionId,
            title: 'Failed Worktree Session',
            pinned: false,
            workLocation: 'worktree',
            worktreePath: '/worktrees/persisted-failed',
            environmentId: 'proj-1',
            worktreeSetup: failedSetup,
            createdAt: 100,
            updatedAt: 100,
          },
        ],
        messagesBySession: {},
        currentSessionId: sessionId,
        collapsedGroups: {},
      })

      // Setup state must be fully restored in worktreeSetupStore and remain in failed position
      const restoredSetup = useWorktreeSetupStore.getState().getSetup(sessionId)
      expect(restoredSetup).toBeDefined()
      expect(restoredSetup?.status).toBe('error')
      expect(restoredSetup?.stepEnvironment).toBe('error')
      expect(restoredSetup?.logs).toContain('command not found: make')
      expect(restoredSetup?.exitCode).toBe(127)

      setHostBridge(null)
    })

    it('hydrates a legacy worktree session with sourceTreePath from its project', () => {
      const sessionId = 'legacy-worktree-session'
      applyPersistedState({
        version: 2,
        settings: { ...DEFAULT_SETTINGS },
        projects: [{
          id: 'project-1',
          name: 'Repo',
          path: '/projects/repo',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        }],
        sessions: [{
          id: sessionId,
          projectId: 'project-1',
          title: 'Legacy worktree',
          pinned: false,
          workLocation: 'worktree',
          worktreePath: '/worktrees/repo-session',
          createdAt: 1,
          updatedAt: 1,
        }],
        messagesBySession: {},
        currentSessionId: sessionId,
        collapsedGroups: {},
      })

      expect(useWorktreeSetupStore.getState().getSetup(sessionId)).toMatchObject({
        status: 'ready',
        worktreePath: '/worktrees/repo-session',
        sourceTreePath: '/projects/repo',
      })
    })

    it('hydrates a worktree session whose setup JSON lacks sourceTreePath and synchronizes to session store', () => {
      const sessionId = 'setup-without-source-path'
      applyPersistedState({
        version: 2,
        settings: { ...DEFAULT_SETTINGS },
        projects: [{
          id: 'project-1',
          name: 'Repo',
          path: '/projects/repo',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        }],
        sessions: [{
          id: sessionId,
          projectId: 'project-1',
          title: 'Worktree with incomplete setup',
          pinned: false,
          workLocation: 'worktree',
          worktreePath: '/worktrees/repo-session',
          worktreeSetup: {
            sessionId,
            status: 'ready',
            stepWorkspace: 'done',
            stepCheckout: 'done',
            stepEnvironment: 'done',
            worktreePath: '/worktrees/repo-session',
            logs: '',
            expandedDetails: false,
          },
          createdAt: 1,
          updatedAt: 1,
        }],
        messagesBySession: {},
        currentSessionId: sessionId,
        collapsedGroups: {},
      })

      expect(useWorktreeSetupStore.getState().getSetup(sessionId)).toMatchObject({
        status: 'ready',
        worktreePath: '/worktrees/repo-session',
        sourceTreePath: '/projects/repo',
      })
      expect(useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.worktreeSetup).toMatchObject({
        status: 'ready',
        worktreePath: '/worktrees/repo-session',
        sourceTreePath: '/projects/repo',
      })
    })

    it('syncs loaded worktree setup missing sourceTreePath and backfills from project', async () => {
      const sessionId = 'loaded-worktree-missing-source'
      const savedSessions: Record<string, unknown> = {
        [sessionId]: {
          version: 2,
          entries: [],
          workLocation: 'worktree',
          worktreePath: '/worktrees/loaded-session',
          worktreeSetup: {
            sessionId,
            status: 'ready',
            stepWorkspace: 'done',
            stepCheckout: 'done',
            stepEnvironment: 'done',
            worktreePath: '/worktrees/loaded-session',
            logs: '',
            expandedDetails: false,
          },
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
      }
      setHostBridge(mockBridge as any)

      useProjectStore.setState({
        projects: [{
          id: 'proj-1',
          name: 'Repo',
          path: '/projects/loaded-repo',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        }],
      })
      useSessionStore.setState({
        sessions: [{
          id: sessionId,
          projectId: 'proj-1',
          title: 'Loaded Session',
          pinned: false,
          workLocation: 'worktree',
          worktreePath: '/worktrees/loaded-session',
          createdAt: 1,
          updatedAt: 1,
        }],
        currentSessionId: sessionId,
      })

      const data = await loadSessionData(sessionId)
      expect(data).toBeDefined()
      expect(useWorktreeSetupStore.getState().getSetup(sessionId)).toMatchObject({
        status: 'ready',
        worktreePath: '/worktrees/loaded-session',
        sourceTreePath: '/projects/loaded-repo',
      })
      expect(useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.worktreeSetup).toMatchObject({
        status: 'ready',
        worktreePath: '/worktrees/loaded-session',
        sourceTreePath: '/projects/loaded-repo',
      })

      setHostBridge(null)
    })

    it('keeps workLocation as local and does not import setup when persisted local session has stale worktree metadata', () => {
      const sessionId = 'stale-local-session'
      applyPersistedState({
        version: 2,
        settings: { ...DEFAULT_SETTINGS },
        projects: [{
          id: 'project-1',
          name: 'Repo',
          path: '/projects/repo',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        }],
        sessions: [{
          id: sessionId,
          projectId: 'project-1',
          title: 'Local with stale worktree',
          pinned: false,
          workLocation: 'local',
          worktreePath: '/worktrees/stale-worktree',
          worktreeSetup: {
            sessionId,
            status: 'ready',
            stepWorkspace: 'done',
            stepCheckout: 'done',
            stepEnvironment: 'done',
            worktreePath: '/worktrees/stale-worktree',
            sourceTreePath: '/projects/repo',
            logs: '',
            expandedDetails: false,
          },
          createdAt: 1,
          updatedAt: 1,
        }],
        messagesBySession: {},
        currentSessionId: sessionId,
        collapsedGroups: {},
      })

      const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId)
      expect(session?.workLocation).toBe('local')
      expect(useWorktreeSetupStore.getState().getSetup(sessionId)).toBeUndefined()
    })

    it('syncs loaded local session without switching to worktree or repopulating setup store', async () => {
      const sessionId = 'loaded-stale-local-session'
      const savedSessions: Record<string, unknown> = {
        [sessionId]: {
          version: 2,
          entries: [],
          workLocation: 'local',
          worktreePath: '/worktrees/stale-session',
          worktreeSetup: {
            sessionId,
            status: 'ready',
            stepWorkspace: 'done',
            stepCheckout: 'done',
            stepEnvironment: 'done',
            worktreePath: '/worktrees/stale-session',
            sourceTreePath: '/projects/loaded-repo',
            logs: '',
            expandedDetails: false,
          },
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
      }
      setHostBridge(mockBridge as any)

      useProjectStore.setState({
        projects: [{
          id: 'proj-1',
          name: 'Repo',
          path: '/projects/loaded-repo',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        }],
      })
      useSessionStore.setState({
        sessions: [{
          id: sessionId,
          projectId: 'proj-1',
          title: 'Loaded Stale Local Session',
          pinned: false,
          workLocation: 'local',
          worktreePath: '/worktrees/stale-session',
          createdAt: 1,
          updatedAt: 1,
        }],
        currentSessionId: sessionId,
      })

      const data = await loadSessionData(sessionId)
      expect(data).toBeDefined()
      const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId)
      expect(session?.workLocation).toBe('local')
      expect(useWorktreeSetupStore.getState().getSetup(sessionId)).toBeUndefined()

      setHostBridge(null)
    })

    it('preserves pausedMs on user and assistant entries across persistence sanitization', async () => {
      const sessionId = 'paused-persist-session'
      const savedSessions: Record<string, unknown> = {
        [sessionId]: {
          session: {
            id: sessionId,
            title: 'Paused Persisted Session',
            createdAt: 1000,
            updatedAt: 1000,
          },
          entries: [
            {
              id: 'u-paused',
              sessionId,
              createdAt: 1000,
              kind: 'user',
              pausedMs: 60000,
              content: [{ type: 'text', text: 'Task' }],
            },
            {
              id: 'a-paused',
              sessionId,
              createdAt: 1000,
              completedAt: 15000,
              kind: 'assistant',
              pausedMs: 60000,
              status: 'done',
              stopReason: 'stop',
              content: [{ type: 'text', text: 'Result' }],
            },
          ],
        },
      }
      const mockBridge = {
        SessionGet: vi.fn(async (id: string) => savedSessions[id] ?? null),
      }
      setHostBridge(mockBridge as any)

      const data = await loadSessionData(sessionId)
      expect(data).toBeDefined()
      const userEntry = data?.entries.find((e) => e.id === 'u-paused')
      const assistantEntry = data?.entries.find((e) => e.id === 'a-paused')
      expect(userEntry?.pausedMs).toBe(60000)
      expect(assistantEntry?.pausedMs).toBe(60000)

      setHostBridge(null)
    })

    it('applyPersistedState preserves historical session updatedAt and does not pollute project workLocation on hydration', () => {
      const originalUpdatedAt = 123456789
      const projectOriginalUpdatedAt = 987654321
      applyPersistedState({
        version: 1,
        settings: {} as any,
        projects: [
          {
            id: 'proj-hydration-test',
            name: 'Hydration Project',
            pinned: false,
            createdAt: 1000,
            updatedAt: projectOriginalUpdatedAt,
            workLocation: 'local',
          },
        ],
        sessions: [
          {
            id: 'sess-hydrated-wt',
            projectId: 'proj-hydration-test',
            title: 'Hydrated Worktree',
            pinned: false,
            workLocation: 'worktree',
            worktreePath: '/tmp/test-wt',
            worktreeSetup: {
              sessionId: 'sess-hydrated-wt',
              status: 'ready',
              sourceTreePath: '/tmp/repo',
              branch: 'feature/test',
            },
            createdAt: 1000,
            updatedAt: originalUpdatedAt,
          },
        ],
        currentSessionId: null,
      } as any)

      const session = useSessionStore.getState().sessions.find((s) => s.id === 'sess-hydrated-wt')
      expect(session?.updatedAt).toBe(originalUpdatedAt)

      const project = useProjectStore.getState().projects.find((p) => p.id === 'proj-hydration-test')
      expect(project?.workLocation).toBe('local')
      expect(project?.updatedAt).toBe(projectOriginalUpdatedAt)
    })

    it('sanitizes and preserves modelSettings with defaultTtl, cacheWarming, and per-model ttl', async () => {
      let writtenState: any = null
      const KVStoreSet = vi.fn(async (key: string, value: unknown) => {
        if (key === 'app-state') {
          writtenState = value
        }
      })
      setHostBridge({
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet,
      } as any)

      useSettingsStore.getState().setModelSettings({
        enableAll: false,
        defaultTtl: 400,
        cacheWarming: {
          mode: 'idle',
          maxWarmingTime: 1800,
        },
        models: {
          'model-1': {
            enabled: true,
            enabledReasoningLevels: ['low', 'high'],
            ttl: 250,
            contextWindow: 300000,
          },
        },
      })

      await flushPendingPersistence()
      await flushWrites()

      expect(writtenState?.settings?.modelSettings).toEqual({
        enableAll: false,
        defaultTtl: 400,
        cacheWarming: {
          mode: 'idle',
          maxWarmingTime: 1800,
        },
        models: {
          'model-1': {
            enabled: true,
            enabledReasoningLevels: ['low', 'high'],
            ttl: 250,
            contextWindow: 300000,
          },
        },
        modelOrder: [],
      })
    })

    it('sanitizes and preserves modelSettings.gemini4PeriodicTable boolean values on write and hydrate without injecting defaults when absent', async () => {
      let writtenState: any = null
      const KVStoreSet = vi.fn(async (key: string, value: unknown) => {
        if (key === 'app-state') {
          writtenState = value
        }
      })
      setHostBridge({
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet,
      } as any)

      useSettingsStore.getState().setModelSettings({
        gemini4PeriodicTable: false,
      })

      await flushPendingPersistence()
      await flushWrites()

      expect(writtenState?.settings?.modelSettings?.gemini4PeriodicTable).toBe(false)

      applyPersistedState({
        version: 1,
        settings: writtenState.settings,
      } as any)
      expect(useSettingsStore.getState().settings.modelSettings?.gemini4PeriodicTable).toBe(false)

      applyPersistedState({
        version: 1,
        settings: {
          ...writtenState.settings,
          modelSettings: {
            enableAll: true,
            models: {},
            gemini4PeriodicTable: true,
          },
        },
      } as any)
      expect(useSettingsStore.getState().settings.modelSettings?.gemini4PeriodicTable).toBe(true)
    })

    it('persists and sanitizes headlessCloseAction setting', async () => {
      let writtenState: any = null
      const KVStoreSet = vi.fn(async (key: string, value: unknown) => {
        if (key === 'app-state') {
          writtenState = value
        }
      })
      setHostBridge({
        KVStoreGet: vi.fn(async () => null),
        KVStoreSet,
      } as any)

      useSettingsStore.getState().setHeadlessCloseAction('quit')

      await flushPendingPersistence()
      await flushWrites()

      expect(writtenState?.settings?.headlessCloseAction).toBe('quit')
    })

    it('persists and normalizes systemPromptEnhancement settings including invalid/empty allowedLanguages', async () => {
      let writtenState: any = null
      const KVStoreSet = vi.fn(async (key: string, value: unknown) => {
        if (key === 'app-state') {
          writtenState = value
        }
      })
      setHostBridge({
        KVStoreGet: vi.fn(async () => ({
          settings: {
            systemPromptEnhancement: {
              enabled: true,
              multilingualEnabled: true,
              allowedLanguages: ['invalid-lang'],
              modelId: '  gpt-6-astra  ',
              appliedModelIds: ['  target-1 ', '', 42, 'target-1', 'target-2'],
            },
          },
        })),
        KVStoreSet,
      } as any)

      const loaded = await loadPersistedState()
      expect(loaded).not.toBeNull()
      applyPersistedState(loaded!)
      expect(useSettingsStore.getState().settings.systemPromptEnhancement).toEqual({
        enabled: true,
        alwaysEnhance: false,
        multilingualEnabled: true,
        allowedLanguages: ['en'],
        modelId: 'gpt-6-astra',
        appliedModelIds: ['target-1', 'target-2'],
      })

      useSettingsStore.getState().setSystemPromptEnhancement({
        enabled: true,
        alwaysEnhance: true,
        multilingualEnabled: true,
        allowedLanguages: ['zh-CN', 'ja', 'zh-CN'],
        modelId: 'gpt-6-astra',
        appliedModelIds: [],
      })

      await flushPendingPersistence()
      await flushWrites()

      expect(writtenState?.settings?.systemPromptEnhancement).toEqual({
        enabled: true,
        alwaysEnhance: true,
        multilingualEnabled: true,
        allowedLanguages: ['zh-CN', 'ja'],
        modelId: 'gpt-6-astra',
        appliedModelIds: [],
      })

      useSettingsStore.getState().setSystemPromptEnhancement({ appliedModelIds: null })
      await flushPendingPersistence()
      await flushWrites()
      expect(writtenState?.settings?.systemPromptEnhancement.appliedModelIds).toBeNull()
    })
  })

  describe('async subagent & callback metadata persistence round-trip', () => {
    it('preserves UserEntry callback/trigger/toolCall fields and SubAgentRecord executionMode/triggerOrigin/startHookState across save/load', async () => {
      const persistedBySession = new Map<string, any>()
      setHostBridge({
        SessionSet: vi.fn(async (sid: string, payload: any) => {
          persistedBySession.set(sid, JSON.parse(JSON.stringify(payload)))
        }),
        SessionGet: vi.fn(async (sid: string) => {
          const data = persistedBySession.get(sid)
          return data ? JSON.parse(JSON.stringify(data)) : null
        }),
      } as any)

      const userEntry: ConversationEntry = {
        id: 'u-cb-rt-1',
        sessionId: 'sess-rt-1',
        createdAt: 1000,
        kind: 'user',
        version: 1,
        visibility: 'internal',
        turnVisibility: 'visible',
        runTrigger: 'subagent-callback',
        pendingStatus: 'queue',
        subagentCallbackDeliveryIds: ['sa-turn:sa-1:a-1', 'sa-turn:sa-2:a-2'],
        parentToolCallId: 'tc-send-42',
        content: [{ type: 'text', text: '[Subagent Completed]' }],
      }
      const subAgent = {
        id: 'sa-rt-1',
        name: 'WorkerRT',
        color: '#fff',
        icon: 'sparkle' as const,
        parentSessionId: 'sess-rt-1',
        parentToolCallId: 'tc-spawn-1',
        sessionId: 'sa-rt-1',
        modelId: 'gpt-6.2-sol',
        status: 'running' as const,
        executionMode: 'async' as const,
        triggerOrigin: 'internal' as const,
        startHookState: 'pending' as const,
        createdAt: 1000,
        updatedAt: 1001,
      }

      const { saveSessionData } = await import('./persistenceService')
      await saveSessionData('sess-rt-1', [userEntry], [subAgent])
      const loaded = await loadSessionData('sess-rt-1')
      expect(loaded).not.toBeNull()
      expect(loaded!.entries[0]).toMatchObject({
        id: 'u-cb-rt-1',
        visibility: 'internal',
        turnVisibility: 'visible',
        runTrigger: 'subagent-callback',
        pendingStatus: 'queue',
        subagentCallbackDeliveryIds: ['sa-turn:sa-1:a-1', 'sa-turn:sa-2:a-2'],
        parentToolCallId: 'tc-send-42',
      })
      expect(loaded!.subAgents?.[0]).toMatchObject({
        id: 'sa-rt-1',
        executionMode: 'async',
        triggerOrigin: 'internal',
        startHookState: 'pending',
      })
    })

    it('re-throws SessionGet transport/storage errors from ensureSessionLoadedStrict instead of returning []', async () => {
      setHostBridge({
        SessionGet: vi.fn(async () => {
          throw new Error('SQLite disk I/O error')
        }),
      } as any)

      await expect(ensureSessionLoadedStrict('sess-strict-fail')).rejects.toThrow(
        'SQLite disk I/O error',
      )
    })
  })
})


