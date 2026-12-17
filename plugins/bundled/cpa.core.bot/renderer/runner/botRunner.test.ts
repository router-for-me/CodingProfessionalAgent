import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
    BotItem,
    ChatSendPayload,
    HostServices,
    PluginCapabilityClient,
    PluginContext,
    SessionRunFinishMeta,
} from '@cpa/plugin-api'
import { botRendererEntry } from '../index.js'
import { BotRunner } from './botRunner.js'
import { useBotStore } from '../stores/botStore.js'
import {
    BOT_ALLOWED_TOOLS,
    BOT_RETRY_DELAYS_MS,
} from '../../shared/botTypes.js'

function makeBot(overrides: Partial<BotItem> = {}): BotItem {
    return {
        id: 'bot-1',
        sessionId: 'bot-sess-1',
        name: 'Health Watcher',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'medium',
        systemPrompt: 'Monitor production health endpoints.',
        status: 'active',
        pauseReason: null,
        nextTriggerAt: 1000,
        triggerKind: 'self',
        triggerNote: 'Check /healthz',
        activeClaimToken: null,
        activeClaimedAt: null,
        timerSetInCurrentRun: false,
        consecutiveFallbackFailures: 0,
        lastRunAt: null,
        lastError: null,
        workingDirectory: '/Users/tester/.coding-professional-agent/bots/bot-1',
        createdAt: 500,
        updatedAt: 500,
        ...overrides,
    }
}

function makeHarness(options?: {
    bots?: BotItem[]
    apiReady?: boolean
    modelsReady?: boolean
    isRemoteDelegated?: boolean
}) {
    const bots = options?.bots ?? [makeBot()]
    const eventHandlers = new Map<string, Set<(payload: unknown) => void>>()
    let finishCallbacks: Array<(succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => void | Promise<void>> = []
    const pushToastMock = vi.fn()

    const invoke = vi.fn(async (method: string, args: unknown[] = []) => {
        if (method === 'bot:list') return bots
        if (method === 'bot:claimRun') {
            const botId = args[0] as string
            const opts = args[1] as { isUserTurn?: boolean } | undefined
            const target = bots.find((b) => b.id === botId)
            return {
                claimToken: 'claim-tok-1',
                triggerKind: opts?.isUserTurn ? 'user' : (target?.triggerKind ?? 'self'),
                triggerNote: target?.triggerNote ?? null,
                workingDirectory: target?.workingDirectory ?? '/Users/tester/.coding-professional-agent/bots/bot-1',
                bot: target,
            }
        }
        if (method === 'bot:settleRun') {
            return bots[0]
        }
        return {}
    })

    const capabilityClient: PluginCapabilityClient = {
        has: () => true,
        invoke,
        subscribe: vi.fn((event: string, listener: (payload: unknown) => void) => {
            let set = eventHandlers.get(event)
            if (!set) {
                set = new Set()
                eventHandlers.set(event, set)
            }
            set.add(listener)
            return () => {
                set?.delete(listener)
            }
        }),
    }

    const sendMock = vi.fn(async (payload: ChatSendPayload) => {
        if (payload.onRunFinish) {
            finishCallbacks.push(payload.onRunFinish)
        }
        return payload.sessionId
    })
    const abortMock = vi.fn()

    let apiReady = options?.apiReady ?? true
    let modelsReady = options?.modelsReady ?? true

    const services = {
        settings: {
            getSnapshot: () => ({
                cliProxyApi: apiReady
                    ? { baseUrl: 'https://api.example.com', apiKey: 'key-123' }
                    : { baseUrl: '', apiKey: '' },
            }),
            get: async () => ({
                cliProxyApi: apiReady
                    ? { baseUrl: 'https://api.example.com', apiKey: 'key-123' }
                    : { baseUrl: '', apiKey: '' },
            }),
        },
        models: {
            getModels: () =>
                modelsReady
                    ? [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', input: ['text'], contextWindow: 200_000, maxTokens: 8192, supportsFast: true, reasoningLevels: [] }]
                    : [],
        },
        fileSystem: {
            getRuntimeInfo: async () => ({
                platform: 'darwin',
                homeDir: '/Users/tester',
                userConfigDir: '/Users/tester/.coding-professional-agent',
                tempDir: '/tmp',
            }),
        },
        ui: {
            pushToast: pushToastMock,
        },
        agentRun: {
            send: sendMock,
            abort: abortMock,
            stop: abortMock,
            isRemoteDelegated: () => Boolean(options?.isRemoteDelegated),
        },
        chatMessages: {
            send: sendMock,
        },
    } as unknown as HostServices

    return {
        capabilityClient,
        services,
        invoke,
        sendMock,
        abortMock,
        pushToastMock,
        setReady: (api: boolean, models: boolean) => {
            apiReady = api
            modelsReady = models
        },
        emit: (event: string, payload: unknown) => {
            for (const fn of eventHandlers.get(event) ?? []) {
                fn(payload)
            }
        },
        finishLatestRun: (succeeded: boolean, errorMessage?: string, meta?: SessionRunFinishMeta) => {
            const cb = finishCallbacks.pop()
            cb?.(succeeded, errorMessage, meta)
        },
    }
}

describe('BotRunner', () => {
    beforeEach(() => {
        useBotStore.getState().reset()
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('waits until API & models are ready, claims due bot, sends silent internal run with full bot policies, and settles on finish', async () => {
        const dueBot = makeBot({ nextTriggerAt: 1000, triggerKind: 'self', triggerNote: 'Check queue' })
        const harness = makeHarness({ bots: [dueBot], apiReady: false, modelsReady: false })
        const runner = new BotRunner({ now: () => 2000 })

        await runner.start({
            capabilityClient: harness.capabilityClient,
            services: harness.services,
        })

        try {
            // While API/models not ready, must not claim or send
            await runner.tick(2000)
            expect(harness.invoke).not.toHaveBeenCalledWith('bot:claimRun', expect.anything())
            expect(harness.sendMock).not.toHaveBeenCalled()

            // Once ready, tick claims and dispatches
            harness.setReady(true, true)
            await runner.tick(2000)

            expect(harness.invoke).toHaveBeenCalledWith('bot:claimRun', ['bot-1'])
            expect(harness.sendMock).toHaveBeenCalledTimes(1)
            const sentPayload = harness.sendMock.mock.calls[0][0] as ChatSendPayload
            expect(sentPayload.sessionId).toBe('bot-sess-1')
            expect(sentPayload.botId).toBe('bot-1')
            expect(sentPayload.claimToken).toBe('claim-tok-1')
            expect(sentPayload.clearProjectContext).toBe(true)
            expect(sentPayload.systemPromptRevision).toMatch(/^bot:bot-1:rev:0:roles:[0-9a-f]{8}$/)
            expect(sentPayload.subagentRoles?.slice(0, 5).map((r) => r.name)).toEqual([
                '探索',
                '调试',
                '架构',
                '审查',
                '编码',
            ])
            expect(sentPayload.expectedPromptRevision).toBe(0)
            expect(sentPayload.modelId).toBe('claude-sonnet-4-5')
            expect(sentPayload.reasoningEffort).toBe('medium')
            expect(sentPayload.turnVisibility).toBe('internal')
            expect(sentPayload.retryDelaysMs).toEqual(BOT_RETRY_DELAYS_MS)
            expect(sentPayload.retryOnAllErrors).toBe(true)
            expect(sentPayload.allowedToolNames).toEqual(BOT_ALLOWED_TOOLS)
            expect(sentPayload.workingDirectory).toBe('/Users/tester/.coding-professional-agent/bots/bot-1')
            expect(sentPayload.customSystemPrompt).toContain('Monitor production health endpoints.')
            expect(sentPayload.ignoreGlobalSystemFiles).toBe(true)
            expect(sentPayload.requestApproval).toBe(false)
            expect(sentPayload.text).toContain('Check queue')

            // Simulate run completion -> settles with main coordinator
            harness.finishLatestRun(true)
            await Promise.resolve()
            expect(harness.invoke).toHaveBeenCalledWith('bot:settleRun', [
                {
                    botId: 'bot-1',
                    claimToken: 'claim-tok-1',
                    succeeded: true,
                    aborted: false,
                    error: null,
                },
            ])
        } finally {
            await runner.stop()
        }
    })

    it('injects explicit 3-minute fallback reminder prompt when triggerKind is fallback', async () => {
        const fallbackBot = makeBot({ nextTriggerAt: 1000, triggerKind: 'fallback', triggerNote: null })
        const harness = makeHarness({ bots: [fallbackBot] })
        const runner = new BotRunner({ now: () => 2000 })

        await runner.start({
            capabilityClient: harness.capabilityClient,
            services: harness.services,
        })

        try {
            await runner.tick(2000)
            expect(harness.sendMock).toHaveBeenCalledTimes(1)
            const sentPayload = harness.sendMock.mock.calls[0][0] as ChatSendPayload
            expect(sentPayload.text).toMatch(/3-Minute Fallback Reminder/i)
            expect(sentPayload.text).toContain('bot_set_timer')
        } finally {
            await runner.stop()
        }
    })

    it('never claims or dispatches due bots on remote-delegated Web clients while still hydrating store and system alert toasts', async () => {
        const dueBot = makeBot({ nextTriggerAt: 1000 })
        const harness = makeHarness({ bots: [dueBot], isRemoteDelegated: true })
        const runner = new BotRunner({ now: () => 2000 })

        await runner.start({
            capabilityClient: harness.capabilityClient,
            services: harness.services,
        })

        try {
            expect(useBotStore.getState().bots).toHaveLength(1)
            await runner.tick(2000)
            harness.emit('bot:due', { data: JSON.stringify({ botId: 'bot-1', sessionId: 'bot-sess-1' }) })
            await Promise.resolve()
            expect(harness.invoke).not.toHaveBeenCalledWith('bot:claimRun', expect.anything())
            expect(harness.sendMock).not.toHaveBeenCalled()

            // Stringified NativeEvent system alert still surfaces toast on Web
            harness.emit('notification:system-alert', {
                operationId: 'op-1',
                sequence: 1,
                kind: 'notification:system-alert',
                data: JSON.stringify({
                    title: 'CPA Bot Alert',
                    body: 'Bot auto-paused',
                    sessionId: 'bot-sess-1',
                }),
            })
            expect(harness.pushToastMock).toHaveBeenCalledWith('CPA Bot Alert: Bot auto-paused', 'error')
        } finally {
            await runner.stop()
        }
    })

    it('aborts the running bot session on stringified NativeEvent bot:abort-run and forwards aborted=true on abort settlement', async () => {
        const dueBot = makeBot({ nextTriggerAt: 1000 })
        const harness = makeHarness({ bots: [dueBot] })
        const runner = new BotRunner({ now: () => 2000 })

        await runner.start({
            capabilityClient: harness.capabilityClient,
            services: harness.services,
        })

        try {
            await runner.tick(2000)
            expect(useBotStore.getState().activeBotIds).toContain('bot-1')

            // Emit real Main NativeEvent shape with JSON-stringified data
            harness.emit('bot:abort-run', {
                operationId: 'op-abort',
                sequence: 2,
                kind: 'bot:abort-run',
                data: JSON.stringify({
                    botId: 'bot-1',
                    sessionId: 'bot-sess-1',
                    reason: 'paused',
                }),
            })

            expect(harness.abortMock).toHaveBeenCalledWith('bot-sess-1')
            expect(useBotStore.getState().activeBotIds).not.toContain('bot-1')

            // Simulate abort finish callback
            harness.finishLatestRun(false, 'Aborted', { aborted: true })
            await Promise.resolve()
            expect(harness.invoke).toHaveBeenCalledWith('bot:settleRun', [
                {
                    botId: 'bot-1',
                    claimToken: 'claim-tok-1',
                    succeeded: false,
                    aborted: true,
                    error: 'Aborted',
                },
            ])
        } finally {
            await runner.stop()
        }
    })

    it('hydrates persisted bots after platform:generation-committed on cold start, re-syncs on host:reconnected/visibility/online, and cleans up on deactivate', async () => {
        const persistedBots = [
            makeBot({ id: 'bot-a', sessionId: 'bot-sess-a', name: 'Persisted A', createdAt: 100 }),
            makeBot({ id: 'bot-b', sessionId: 'bot-sess-b', name: 'Persisted B', createdAt: 200 }),
        ]
        let mainCommitted = false
        let currentRemoteBots = [...persistedBots]

        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:list') {
                if (!mainCommitted) {
                    throw new Error('Unknown RPC method "bot:list"')
                }
                return currentRemoteBots
            }
            return null
        })

        const eventListeners = new Map<string, Set<(...args: unknown[]) => void>>()
        const emitBus = (event: string, payload?: unknown) => {
            for (const fn of eventListeners.get(event) ?? []) {
                fn(payload)
            }
        }

        const harness = makeHarness({ bots: persistedBots, isRemoteDelegated: true })
        const capabilityClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: harness.capabilityClient.subscribe,
        }

        const context = {
            manifest: { id: 'cpa.core.bot', version: '1.0.0' },
            generation: 1,
            capabilityClient,
            services: harness.services,
            register: vi.fn(() => () => {}),
            events: {
                on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
                    let set = eventListeners.get(event)
                    if (!set) {
                        set = new Set()
                        eventListeners.set(event, set)
                    }
                    set.add(listener)
                    return () => {
                        set?.delete(listener)
                    }
                }),
                emit: vi.fn(),
            },
        } as unknown as PluginContext

        await botRendererEntry.activate(context)
        try {
            // During staged activation before Main commit, bot:list fails and store stays unhydrated
            expect(useBotStore.getState().bots).toEqual([])
            expect(useBotStore.getState().loaded).toBe(false)

            // Main commits generation -> platform:generation-committed triggers immediate hydration
            mainCommitted = true
            emitBus('platform:generation-committed', { generation: 1, revision: 'rev-1' })
            await vi.waitFor(() => {
                expect(useBotStore.getState().loaded).toBe(true)
                expect(useBotStore.getState().bots.map((b) => b.id)).toEqual(['bot-b', 'bot-a'])
            })

            // Host reconnect re-syncs updated bot list
            const botC = makeBot({ id: 'bot-c', sessionId: 'bot-sess-c', name: 'Persisted C', createdAt: 300 })
            currentRemoteBots = [...persistedBots, botC]
            emitBus('host:reconnected')
            await vi.waitFor(() => {
                expect(useBotStore.getState().bots.map((b) => b.id)).toEqual(['bot-c', 'bot-b', 'bot-a'])
            })

            // Visibility return to visible re-syncs
            const callsBeforeVisibility = invoke.mock.calls.filter(([m]) => m === 'bot:list').length
            Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                get: () => 'visible',
            })
            document.dispatchEvent(new Event('visibilitychange'))
            await vi.waitFor(() => {
                expect(invoke.mock.calls.filter(([m]) => m === 'bot:list').length).toBeGreaterThan(
                    callsBeforeVisibility,
                )
            })

            // Online event also re-syncs
            const callsBeforeOnline = invoke.mock.calls.filter(([m]) => m === 'bot:list').length
            window.dispatchEvent(new Event('online'))
            await vi.waitFor(() => {
                expect(invoke.mock.calls.filter(([m]) => m === 'bot:list').length).toBeGreaterThan(
                    callsBeforeOnline,
                )
            })
        } finally {
            await botRendererEntry.deactivate?.(context)
        }

        // After deactivate, lifecycle events no longer invoke bot:list
        const callsAfterDeactivate = invoke.mock.calls.filter(([m]) => m === 'bot:list').length
        emitBus('platform:generation-committed', { generation: 2, revision: 'rev-2' })
        emitBus('host:reconnected')
        window.dispatchEvent(new Event('online'))
        await Promise.resolve()
        expect(invoke.mock.calls.filter(([m]) => m === 'bot:list').length).toBe(callsAfterDeactivate)
    })

    it('retries initial hydration with bounded backoff when bot:list fails transiently and hydrates directly from bot:updated arrays', async () => {
        vi.useFakeTimers()
        try {
            const persisted = makeBot({ id: 'bot-retry', sessionId: 'bot-sess-retry', name: 'Retry Bot' })
            let attempts = 0
            const harness = makeHarness({ bots: [persisted], isRemoteDelegated: true })
            const invoke = vi.fn(async (method: string) => {
                if (method === 'bot:list') {
                    attempts += 1
                    if (attempts === 1) {
                        throw new Error('Unknown RPC method "bot:list"')
                    }
                    return [persisted]
                }
                return null
            })
            const capabilityClient: PluginCapabilityClient = {
                has: () => true,
                invoke,
                subscribe: harness.capabilityClient.subscribe,
            }

            const runner = new BotRunner({ hydrateRetryDelaysMs: [50, 100] })
            await runner.start({ capabilityClient, services: harness.services })
            try {
                expect(useBotStore.getState().bots).toEqual([])
                expect(useBotStore.getState().loaded).toBe(false)

                await vi.advanceTimersByTimeAsync(50)
                expect(useBotStore.getState().loaded).toBe(true)
                expect(useBotStore.getState().bots.map((b) => b.id)).toEqual(['bot-retry'])

                // Real Main NativeEvent bot:updated carries JSON-stringified BotItem[]
                const updated = makeBot({
                    id: 'bot-retry',
                    sessionId: 'bot-sess-retry',
                    name: 'Updated Via Array Event',
                })
                const callsBeforeEvent = invoke.mock.calls.length
                harness.emit('bot:updated', {
                    operationId: 'op-upd',
                    sequence: 3,
                    kind: 'bot:updated',
                    data: JSON.stringify([updated]),
                })
                expect(useBotStore.getState().bots[0]?.name).toBe('Updated Via Array Event')
                expect(invoke.mock.calls.length).toBe(callsBeforeEvent)
            } finally {
                await runner.stop()
            }
        } finally {
            vi.useRealTimers()
        }
    })

    it('refreshes bots before ticking when bot:due arrives prior to initial hydration', async () => {
        const dueBot = makeBot({ id: 'bot-due', sessionId: 'bot-sess-due', nextTriggerAt: 1000 })
        let ready = false
        const harness = makeHarness({ bots: [dueBot] })
        const baseInvoke = harness.invoke
        const invoke = vi.fn(async (method: string, args: unknown[] = []) => {
            if (method === 'bot:list') {
                if (!ready) {
                    throw new Error('Unknown RPC method "bot:list"')
                }
                return [dueBot]
            }
            return baseInvoke(method, args)
        })
        const capabilityClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: harness.capabilityClient.subscribe,
        }

        const runner = new BotRunner({ now: () => 2000, tickIntervalMs: 60_000, hydrateRetryDelaysMs: [] })
        await runner.start({ capabilityClient, services: harness.services })
        try {
            expect(useBotStore.getState().bots).toEqual([])
            ready = true
            harness.emit('bot:due', { data: JSON.stringify({ botId: 'bot-due', sessionId: 'bot-sess-due' }) })
            await vi.waitFor(() => {
                expect(useBotStore.getState().bots.map((b) => b.id)).toEqual(['bot-due'])
                expect(harness.sendMock).toHaveBeenCalledTimes(1)
            })
        } finally {
            await runner.stop()
        }
    })

    it('resumes an unfinished active bot session instead of injecting a new wakeup prompt on startup tick', async () => {
        const dueBot = makeBot({ id: 'bot-unfinished', sessionId: 'bot-sess-unfinished', nextTriggerAt: 1000 })
        const harness = makeHarness({ bots: [dueBot] })
        const resumeSessionMock = vi.fn(async (sessionId: string) => sessionId)
        const baseInvoke = harness.invoke
        const invoke = vi.fn(async (method: string, args: unknown[] = []) => {
            if (method === 'session:findUnfinished') {
                return {
                    unfinishedSessionIds: ['bot-sess-unfinished'],
                    fallbackSessionIds: [],
                    activeSubAgents: [],
                }
            }
            return baseInvoke(method, args)
        })
        const capabilityClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: harness.capabilityClient.subscribe,
        }
        const services = {
            ...harness.services,
            agentRun: {
                ...harness.services.agentRun,
                resumeSession: resumeSessionMock,
                getRunState: () => ({ isStreaming: false, activeRunId: null }),
            },
        } as unknown as HostServices

        const runner = new BotRunner({ now: () => 2000, tickIntervalMs: 60_000 })
        await runner.start({ capabilityClient, services })
        try {
            await runner.tick(2000)
            expect(resumeSessionMock).toHaveBeenCalledWith('bot-sess-unfinished')
            expect(harness.sendMock).not.toHaveBeenCalled()
            expect(invoke).not.toHaveBeenCalledWith('bot:claimRun', expect.anything())
        } finally {
            await runner.stop()
        }
    })

    it('skips dispatching a due bot when its session is already streaming or resuming', async () => {
        const dueBot = makeBot({ id: 'bot-running', sessionId: 'bot-sess-running', nextTriggerAt: 1000 })
        const harness = makeHarness({ bots: [dueBot] })
        const resumeSessionMock = vi.fn(async (sessionId: string) => sessionId)
        const services = {
            ...harness.services,
            agentRun: {
                ...harness.services.agentRun,
                resumeSession: resumeSessionMock,
                getRunState: () => ({ isStreaming: true, activeRunId: 'run-1' }),
            },
        } as unknown as HostServices

        const runner = new BotRunner({ now: () => 2000, tickIntervalMs: 60_000 })
        await runner.start({ capabilityClient: harness.capabilityClient, services })
        try {
            await runner.tick(2000)
            expect(resumeSessionMock).not.toHaveBeenCalled()
            expect(harness.sendMock).not.toHaveBeenCalled()
            expect(harness.invoke).not.toHaveBeenCalledWith('bot:claimRun', expect.anything())
        } finally {
            await runner.stop()
        }
    })

    it('passes subagentExecutionMode=async & ensureSubagentsEnabled=true and ignores live background subagents in hasUnfinishedSessionTurn', async () => {
        const dueBot = makeBot({ id: 'bot-async', sessionId: 'bot-sess-async', nextTriggerAt: 1000 })
        const harness = makeHarness({ bots: [dueBot] })
        const resumeSessionMock = vi.fn(async (sessionId: string) => sessionId)
        const baseInvoke = harness.invoke
        let liveIds = new Set<string>(['sa-live-1'])

        const invoke = vi.fn(async (method: string, args: unknown[] = []) => {
            if (method === 'session:findUnfinished') {
                return {
                    unfinishedSessionIds: [],
                    fallbackSessionIds: [],
                    activeSubAgents: [
                        {
                            id: 'sa-live-1',
                            parentSessionId: 'bot-sess-async',
                            sessionId: 'sa-live-1-sess',
                            status: 'running',
                            executionMode: 'async',
                        },
                    ],
                }
            }
            return baseInvoke(method, args)
        })
        const capabilityClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: harness.capabilityClient.subscribe,
        }
        const services = {
            ...harness.services,
            agentRun: {
                ...harness.services.agentRun,
                resumeSession: resumeSessionMock,
                getRunState: () => ({ isStreaming: false, activeRunId: null }),
            },
            subAgents: {
                isLive: (agentId: string) => liveIds.has(agentId),
            },
        } as unknown as HostServices

        const runner = new BotRunner({ now: () => 2000, tickIntervalMs: 60_000 })
        await runner.start({ capabilityClient, services })
        try {
            // Live background subagent must NOT block due Bot dispatch or trigger spurious resumeSession
            await runner.tick(2000)
            expect(resumeSessionMock).not.toHaveBeenCalled()
            expect(harness.sendMock).toHaveBeenCalledTimes(1)
            expect(harness.sendMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    sessionId: 'bot-sess-async',
                    subagentExecutionMode: 'async',
                    ensureSubagentsEnabled: true,
                }),
            )

            // When the subagent is NOT live (e.g. crash leftover after restart), resumeSession IS called instead
            harness.finishLatestRun(true)
            harness.sendMock.mockClear()
            liveIds = new Set<string>()
            await runner.tick(2500)
            expect(resumeSessionMock).toHaveBeenCalledWith('bot-sess-async')
            expect(harness.sendMock).not.toHaveBeenCalled()
        } finally {
            await runner.stop()
        }
    })

    it('skips ticking and background dispatch when global Bot setting is disabled and resumes once re-enabled', async () => {
        const dueBot = makeBot({
            id: 'bot-disabled-check',
            sessionId: 'bot-sess-disabled-check',
            nextTriggerAt: 1000,
        })
        const harness = makeHarness({ bots: [dueBot] })
        let botEnabled = false
        const services = {
            ...harness.services,
            settings: {
                getSnapshot: () => ({
                    cliProxyApi: { baseUrl: 'https://api.example.com', apiKey: 'key-123' },
                    bot: { enabled: botEnabled, subagentRoles: [] },
                }),
                get: async () => ({
                    cliProxyApi: { baseUrl: 'https://api.example.com', apiKey: 'key-123' },
                    bot: { enabled: botEnabled, subagentRoles: [] },
                }),
            },
        } as unknown as HostServices

        const runner = new BotRunner({ now: () => 2000, tickIntervalMs: 60_000 })
        await runner.start({ capabilityClient: harness.capabilityClient, services })
        try {
            await runner.tick(2000)
            expect(harness.sendMock).not.toHaveBeenCalled()
            expect(harness.invoke).not.toHaveBeenCalledWith('bot:claimRun', expect.anything())

            botEnabled = true
            await runner.tick(2000)
            expect(harness.sendMock).toHaveBeenCalledTimes(1)
            expect(harness.sendMock).toHaveBeenCalledWith(
                expect.objectContaining({ sessionId: 'bot-sess-disabled-check' }),
            )
        } finally {
            await runner.stop()
        }
    })

    it('retries model catalog refresh on scheduled wakeup when catalog is in error state and settles failure until CLIProxyAPI recovers', async () => {
        const dueBot = makeBot({
            id: 'bot-catalog-err',
            sessionId: 'bot-sess-catalog-err',
            nextTriggerAt: 1000,
            triggerKind: 'self',
            triggerNote: 'Check endpoint',
        })
        const harness = makeHarness({ bots: [dueBot], modelsReady: false })
        let upstreamUp = false
        let modelsLoaded = false
        const refreshMock = vi.fn(async () => {
            if (upstreamUp) {
                modelsLoaded = true
                harness.setReady(true, true)
            }
        })
        const services = {
            ...harness.services,
            models: {
                getModels: () =>
                    modelsLoaded
                        ? [{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', input: ['text'], contextWindow: 200_000, maxTokens: 8192, supportsFast: true, reasoningLevels: [] }]
                        : [],
                getStatus: () => (modelsLoaded ? 'ready' : 'error'),
                getError: () => (modelsLoaded ? null : 'connect ECONNREFUSED 127.0.0.1:8317'),
                refresh: refreshMock,
            },
        } as unknown as HostServices

        const invoke = vi.fn(async (method: string, args: unknown[] = []) => {
            if (method === 'bot:settleRun') {
                const payload = args[0] as { error?: string | null }
                return {
                    ...dueBot,
                    nextTriggerAt: 62_000,
                    lastError: payload.error ?? null,
                }
            }
            return harness.invoke(method, args)
        })
        const capabilityClient: PluginCapabilityClient = {
            ...harness.capabilityClient,
            invoke,
        }

        const runner = new BotRunner({ now: () => 2000, tickIntervalMs: 60_000 })
        await runner.start({ capabilityClient, services })
        try {
            // 1) First due tick while CLIProxyAPI is unreachable: refreshes catalog, still empty -> claims & settles failure
            await runner.tick(2000)
            expect(refreshMock).toHaveBeenCalledTimes(1)
            expect(invoke).toHaveBeenCalledWith('bot:claimRun', ['bot-catalog-err'])
            expect(invoke).toHaveBeenCalledWith('bot:settleRun', [
                {
                    botId: 'bot-catalog-err',
                    claimToken: 'claim-tok-1',
                    succeeded: false,
                    aborted: false,
                    error: 'connect ECONNREFUSED 127.0.0.1:8317',
                },
            ])
            expect(useBotStore.getState().bots[0]?.lastError).toBe('connect ECONNREFUSED 127.0.0.1:8317')
            expect(useBotStore.getState().bots[0]?.nextTriggerAt).toBe(62_000)
            expect(harness.sendMock).not.toHaveBeenCalled()

            // 2) Before next scheduled trigger, tick does not spam catalog refresh
            await runner.tick(30_000)
            expect(refreshMock).toHaveBeenCalledTimes(1)

            // 3) Upstream recovers -> at next scheduled trigger, refresh succeeds and Bot dispatches normally
            upstreamUp = true
            await runner.tick(62_000)
            expect(refreshMock).toHaveBeenCalledTimes(2)
            expect(harness.sendMock).toHaveBeenCalledTimes(1)
        } finally {
            await runner.stop()
        }
    })
})
