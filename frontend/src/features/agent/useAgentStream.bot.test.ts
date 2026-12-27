import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelCatalogEntry } from '@/features/models/types'
import type { AgentRunEvent } from '@/features/agent-runtime/agent/types'
import type { AgentService } from './AgentService'
import type {
    AgentCompactInput,
    AgentCompactResult,
    AgentPrepareInput,
    AgentStreamChatInput,
    PreparedAgentRun,
} from './types'
import { AgentPreflightError } from './types'
import {
    AgentServiceProvider,
    __resetAgentStreamForTests,
    disposeAgentRuntime,
    getSubAgentCallbackSessionEpoch,
    recoverAsyncSubAgentCallback,
    useAgentStream,
} from './useAgentStream'
import { agentPluginRuntime, agentRegistry } from '@/plugins/platform/AgentPluginRuntimeHost'
import { useMessageStore } from '@/stores/messageStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSessionRunStore } from '@/stores/sessionRunStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useModelCatalogStore } from '@/stores/modelCatalogStore'
import { useProjectStore } from '@/stores/projectStore'
import { useSubAgentStore } from '@/stores/subAgentStore'
import { useUiStore } from '@/stores/uiStore'
import { isSessionUnfinished } from '@/features/agent-runtime/session/unfinished'
import { projectConversation } from '@/features/agent-runtime/session/projection'

const platformMockState = vi.hoisted(() => ({ isBrowser: false }))
vi.mock('@/lib/platform', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/platform')>()),
    isBrowserEnvironment: () => platformMockState.isBrowser,
    isMobileBrowser: () => false,
}))
import { setHostBridge } from '@/application/services/hostTransport'
import {
    ensureSessionLoadedStrict,
    registerPendingSettingsSave,
    selectSessionAndSyncBotRead,
} from '@/application/services/persistenceService'

const model: ModelCatalogEntry = {
    id: 'bot-model',
    label: 'Bot Model',
    supportsFast: true,
    reasoningLevels: [{ id: 'medium', requestValue: 'medium' }],
    input: ['text', 'image'],
    contextWindow: 128_000,
    maxTokens: 4_096,
}

function makePrepared(partial?: Partial<PreparedAgentRun>): PreparedAgentRun {
    return {
        baseUrl: 'http://127.0.0.1:8317',
        apiKey: 'key',
        model,
        reasoningEffort: 'medium',
        speed: 'standard',
        fastContextCompaction: true,
        agentDir: '/cfg/coding-professional-agent/agent',
        projectPaths: [],
        tools: [],
        snapshot: {
            contextFiles: [],
            skills: [],
            prompts: [],
            systemPrompt: 'SYS',
            diagnostics: [],
        },
        diagnostics: [],
        systemPrompt: 'SYS',
        supportsImages: true,
        skills: [],
        prompts: [],
        ...partial,
    }
}

class FakeAgentService implements AgentService {
    prepareCalls: AgentPrepareInput[] = []
    streamCalls: AgentStreamChatInput[] = []
    prepareImpl: (input: AgentPrepareInput) => Promise<PreparedAgentRun> = async (input) =>
        makePrepared({
            claimToken: input.claimToken,
            allowedToolNames: input.allowedToolNames,
            retryDelaysMs: input.retryDelaysMs,
            retryOnAllErrors: input.retryOnAllErrors,
        })
    streamImpl: (input: AgentStreamChatInput) => AsyncIterable<AgentRunEvent> = async function* (
        input,
    ) {
        yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
        yield {
            type: 'agent-end',
            runId: input.runId,
            sessionId: input.sessionId,
            entries: [...input.entries],
        }
    }

    async prepare(input: AgentPrepareInput): Promise<PreparedAgentRun> {
        this.prepareCalls.push(input)
        return this.prepareImpl(input)
    }

    streamChat(input: AgentStreamChatInput): AsyncIterable<AgentRunEvent> {
        this.streamCalls.push(input)
        return this.streamImpl(input)
    }

    abort = vi.fn()
    approve = vi.fn(() => true)
    reject = vi.fn(() => true)
    async compact(_input: AgentCompactInput): Promise<AgentCompactResult> {
        return { ok: false, message: 'unused' }
    }
    dispose = vi.fn()
}

function wrapWithService(service: AgentService) {
    return ({ children }: { children: ReactNode }) =>
        createElement(AgentServiceProvider, { service }, children)
}

describe('useAgentStream bot execution policies', () => {
    let service: FakeAgentService
    const revokers: Array<() => void> = []

    beforeEach(() => {
        platformMockState.isBrowser = false
        setHostBridge(null)
        useSubAgentStore.getState().replaceAll([])
        service = new FakeAgentService()
        useSettingsStore.setState({
            settings: {
                ...useSettingsStore.getState().settings,
                cliProxyApi: {
                    baseUrl: 'http://127.0.0.1:8317',
                    apiKey: 'secret-key',
                },
                modelId: 'bot-model',
                reasoningLevel: 'medium',
            },
        })
        useModelCatalogStore.setState({ models: [model] })
        useProjectStore.setState({
            projects: [
                {
                    id: 'proj-draft',
                    name: 'Draft Project',
                    path: '/tmp/user-draft-project',
                    paths: ['/tmp/user-draft-project'],
                    pinned: false,
                    createdAt: 1,
                    updatedAt: 1,
                },
            ],
        })
        useUiStore.setState({
            toasts: [],
            pendingSessionContext: {
                projectId: 'proj-draft',
                branch: 'feature/draft',
                workLocation: 'worktree',
                environmentId: 'env-1',
            },
        })
        useSessionStore.setState({
            sessions: [
                {
                    id: 'bot-sess-1',
                    title: 'Health Bot',
                    botId: 'bot-1',
                    projectId: undefined,
                    modelId: 'bot-model',
                    reasoningEffort: 'medium',
                    speed: 'standard',
                    pinned: false,
                    createdAt: 100,
                    updatedAt: 100,
                },
            ],
            currentSessionId: 'bot-sess-1',
        })
        useMessageStore.setState({ entriesBySession: {} })
    })

    afterEach(() => {
        for (const fn of revokers.splice(0)) {
            fn()
        }
        __resetAgentStreamForTests(service)
        vi.restoreAllMocks()
    })

    it('preserves Bot payload fields through send() and completely isolates pendingSessionContext draft project/worktree', async () => {
        const finishSpy = vi.fn()
        const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        await act(async () => {
            await result.current.send({
                sessionId: 'bot-sess-1',
                botId: 'bot-1',
                claimToken: 'claim-bg-1',
                text: '[wakeup]',
                modelId: 'bot-model',
                reasoningEffort: 'medium',
                workingDirectory: '/mock/bots/bot-1',
                clearProjectContext: true,
                customSystemPrompt: 'BOT_SYSTEM',
                systemPromptRevision: 'bot-model:100:10',
                ignoreGlobalSystemFiles: true,
                allowedToolNames: ['read', 'bash', 'bot_set_timer', 'bot_notify_user'],
                requestApproval: false,
                retryDelaysMs: [2000],
                retryOnAllErrors: true,
                turnVisibility: 'internal',
                onRunFinish: finishSpy,
            })
        })

        await waitFor(() => {
            expect(finishSpy).toHaveBeenCalledWith(true, undefined, { aborted: false })
        })

        expect(service.prepareCalls).toHaveLength(1)
        const prep = service.prepareCalls[0]
        expect(prep.projectPath).toBeNull()
        expect(prep.projectPaths).toEqual([])
        expect(prep.workingDirectory).toBe('/mock/bots/bot-1')
        expect(prep.claimToken).toBe('claim-bg-1')
        expect(prep.systemPromptRevision).toBe('bot-model:100:10')
        expect(prep.customSystemPrompt).toBe('BOT_SYSTEM')
        expect(prep.ignoreGlobalSystemFiles).toBe(true)
        expect(prep.allowedToolNames).toEqual(['read', 'bash', 'bot_set_timer', 'bot_notify_user'])
        expect(prep.requestApproval).toBe(false)
        expect(prep.retryDelaysMs).toEqual([2000])
        expect(prep.retryOnAllErrors).toBe(true)
        expect(service.streamCalls[0]?.turnVisibility).toBe('internal')
    })

    it('executes BeforeSessionRun hook on user send and retrySession, and blocks unleased starts when hook returns continue=false', async () => {
        vi.spyOn(agentPluginRuntime.catalog, 'getPackage').mockImplementation((id: string) =>
            id === 'cpa.core.bot'
                ? ({
                      manifest: {
                          id: 'cpa.core.bot',
                          capabilities: ['agent.run'],
                      },
                  } as any)
                : undefined,
        )

        let allowRun = false
        const hookFinishSpy = vi.fn()
        const tx = agentRegistry.kernelRegistry.beginActivation({
            id: 'cpa.core.bot',
            version: '1.0.0',
        })
        tx.register('hook', 'test-bot-policy', {
            id: 'test-bot-policy',
            event: 'BeforeSessionRun',
            order: 1,
            failureMode: 'closed',
            execute: async (input: any) => {
                // Verify hook input never leaks user prompt text
                expect(input.payload).not.toHaveProperty('text')
                expect(input.payload).not.toHaveProperty('images')
                if (!allowRun) {
                    return { continue: false, message: 'Bot busy' }
                }
                return {
                    continue: true,
                    sessionRunPolicy: {
                        botId: 'bot-1',
                        claimToken: 'claim-hook-1',
                        workingDirectory: '/mock/bots/bot-1',
                        clearProjectContext: true,
                        customSystemPrompt: 'HOOK_BOT_PROMPT',
                        systemPromptRevision: 'bot-model:555:15',
                        ignoreGlobalSystemFiles: true,
                        allowedToolNames: ['read', 'bot_notify_user'],
                        requestApproval: false,
                        retryDelaysMs: [2000],
                        retryOnAllErrors: true,
                        onRunFinish: hookFinishSpy,
                    },
                }
            },
        })
        tx.commit()
        revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(tx.ownerToken))

        const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        // 1. Busy Bot -> blocked before service.prepare
        await act(async () => {
            const accepted = await result.current.send({
                sessionId: 'bot-sess-1',
                text: 'User prompt',
            })
            expect(accepted).toBeNull()
        })
        expect(service.prepareCalls).toHaveLength(0)

        // 2. Allowed -> user send applies full policy
        allowRun = true
        await act(async () => {
            await result.current.send({
                sessionId: 'bot-sess-1',
                text: 'Check now',
            })
        })
        await waitFor(() => {
            expect(hookFinishSpy).toHaveBeenCalledTimes(1)
        })
        expect(service.prepareCalls[0]?.claimToken).toBe('claim-hook-1')
        expect(service.prepareCalls[0]?.workingDirectory).toBe('/mock/bots/bot-1')
        expect(service.prepareCalls[0]?.allowedToolNames).toEqual(['read', 'bot_notify_user'])
        expect(service.prepareCalls[0]?.projectPath).toBeNull()

        // 3. Retry / resume also invokes BeforeSessionRun policy hook
        useMessageStore.setState({
            entriesBySession: {
                'bot-sess-1': [
                    {
                        id: 'u-retry-1',
                        sessionId: 'bot-sess-1',
                        createdAt: 10,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Retry me' }],
                    },
                ],
            },
        })
        await act(async () => {
            await result.current.retrySession('bot-sess-1')
        })
        await waitFor(() => {
            expect(hookFinishSpy).toHaveBeenCalledTimes(2)
        })
        expect(service.prepareCalls[1]?.claimToken).toBe('claim-hook-1')
        expect(service.prepareCalls[1]?.workingDirectory).toBe('/mock/bots/bot-1')
        expect(service.prepareCalls[1]?.allowedToolNames).toEqual(['read', 'bot_notify_user'])
    })

    it('retries prepare() once on enhancement preflight failure for silent internal Bot turns and suppresses visible UI failure entries', async () => {
        const finishSpy = vi.fn()
        service.prepareImpl = async () => {
            throw new AgentPreflightError(
                'system_prompt_enhancement_failed',
                'Enhancement model unavailable',
                'agent.preflight.system_prompt_enhancement_failed',
            )
        }

        const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        await act(async () => {
            await expect(
                result.current.send({
                    sessionId: 'bot-sess-1',
                    botId: 'bot-1',
                    claimToken: 'claim-retry-1',
                    text: '[wakeup]',
                    workingDirectory: '/mock/bots/bot-1',
                    clearProjectContext: true,
                    retryDelaysMs: [1],
                    retryOnAllErrors: true,
                    turnVisibility: 'internal',
                    onRunFinish: finishSpy,
                }),
            ).rejects.toThrow(/Enhancement model unavailable/)
        })

        // 1 initial attempt + 1 retry = 2 total prepare() calls
        expect(service.prepareCalls).toHaveLength(2)
        expect(finishSpy).toHaveBeenCalledWith(false, 'Enhancement model unavailable', {
            aborted: false,
        })
        // Silent internal turn must NOT write visible error entries or toast to UI
        expect(useMessageStore.getState().getEntries('bot-sess-1')).toEqual([])
        expect(useUiStore.getState().toasts).toEqual([])
    })

    it('isolates Web draft project on Bot send and delegates Web retrySession to Desktop via SessionDelegateRun', async () => {
        platformMockState.isBrowser = true
        const delegateSpy = vi.fn(async () => ({ ok: true }))
        setHostBridge({
            SessionDelegateRun: delegateSpy,
            SessionBroadcastRunStatus: vi.fn(async () => {}),
            SessionBroadcastStreamEvent: vi.fn(async () => {}),
            SessionGetActiveRuns: vi.fn(async () => []),
        } as any)

        const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        // 1. Web send on Bot session must NOT attach pendingSessionContext.projectId to Bot session or delegate request
        await act(async () => {
            await result.current.send({
                sessionId: 'bot-sess-1',
                text: 'Web user turn',
            })
        })
        expect(delegateSpy).toHaveBeenCalledTimes(1)
        const firstCallArg = (delegateSpy.mock.calls[0] as any)[0]
        expect(firstCallArg.projectId).toBeNull()
        expect(firstCallArg.branch).toBeNull()
        const sessionAfterSend = useSessionStore
            .getState()
            .sessions.find((s) => s.id === 'bot-sess-1')
        expect(sessionAfterSend?.projectId).toBeUndefined()

        // 2a. While Desktop/Web session is already marked running in useSessionRunStore, Web retrySession must NOT send duplicate delegate request
        useMessageStore.setState({
            entriesBySession: {
                'bot-sess-1': [
                    {
                        id: 'u-web-retry',
                        sessionId: 'bot-sess-1',
                        createdAt: 10,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Retry on web' }],
                    },
                ],
            },
        })
        await act(async () => {
            await result.current.retrySession('bot-sess-1')
        })
        expect(delegateSpy).toHaveBeenCalledTimes(1)

        // Also block duplicate delegation when Desktop is broadcasting non-idle tool/thinking states
        useSessionRunStore.getState().setRun('bot-sess-1', {
            sessionId: 'bot-sess-1',
            status: 'tool',
            runId: 'desktop-tool-run',
            clientId: 'desktop',
            updatedAt: Date.now(),
        })
        await act(async () => {
            await result.current.retrySession('bot-sess-1')
        })
        expect(delegateSpy).toHaveBeenCalledTimes(1)

        // 2b. Once session finishes (idle), Web retrySession delegates via action='resume' and NEVER invokes local service.prepare
        useSessionRunStore.getState().clearRun('bot-sess-1')
        useMessageStore.setState({
            entriesBySession: {
                'bot-sess-1': [
                    {
                        id: 'u-web-retry',
                        sessionId: 'bot-sess-1',
                        createdAt: 10,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Retry on web' }],
                    },
                ],
            },
        })
        await act(async () => {
            await result.current.retrySession('bot-sess-1')
        })
        expect(delegateSpy).toHaveBeenCalledTimes(2)
        expect((delegateSpy.mock.calls[1] as any)[0]).toMatchObject({
            sessionId: 'bot-sess-1',
            action: 'resume',
        })
        expect(service.prepareCalls).toHaveLength(0)

        // 3. Web send to an existing remote sessionId not yet hydrated in local sessions MUST NOT inherit draft projectId
        await act(async () => {
            await result.current.send({
                sessionId: 'unhydrated-remote-bot-sess',
                text: 'Turn before list sync',
            })
        })
        expect((delegateSpy.mock.calls[2] as any)[0].projectId).toBeNull()

        // 4. Web retrySession returns null WITHOUT truncating entries when SessionDelegateRun is unavailable
        useMessageStore.setState({
            entriesBySession: {
                'bot-sess-1': [
                    {
                        id: 'u-keep-1',
                        sessionId: 'bot-sess-1',
                        createdAt: 10,
                        kind: 'user',
                        content: [{ type: 'text', text: 'First turn' }],
                    },
                    {
                        id: 'u-keep-2',
                        sessionId: 'bot-sess-1',
                        createdAt: 20,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Second turn' }],
                    },
                ],
            },
        })
        setHostBridge({} as any)
        let retryWithoutBridge: string | null = 'unexpected'
        await act(async () => {
            retryWithoutBridge = await result.current.retrySession('bot-sess-1', 'u-keep-1')
        })
        expect(retryWithoutBridge).toBeNull()
        expect(useMessageStore.getState().getEntries('bot-sess-1')).toHaveLength(2)
    })

    it('always queues Bot follow-up messages (never steers) and waits for async onRunFinish settlement before claiming the next Bot turn', async () => {
        vi.spyOn(agentPluginRuntime.catalog, 'getPackage').mockImplementation((id: string) =>
            id === 'cpa.core.bot'
                ? ({
                      manifest: {
                          id: 'cpa.core.bot',
                          capabilities: ['agent.run'],
                      },
                  } as any)
                : undefined,
        )

        // Simulate Main SQLite active_claim_token exclusivity with async settlement latency
        let activeClaimToken: string | null = 'claim-bg-active'
        let finishBgStream!: () => void
        const bgStreamGate = new Promise<void>((resolve) => {
            finishBgStream = resolve
        })
        let resolveBgSettle!: () => void
        const bgSettleGate = new Promise<void>((resolve) => {
            resolveBgSettle = resolve
        })
        let bgSettleCalled = false
        let userClaimAttempts = 0

        const tx = agentRegistry.kernelRegistry.beginActivation({
            id: 'cpa.core.bot',
            version: '1.0.0',
        })
        tx.register('hook', 'test-bot-lease-queue', {
            id: 'test-bot-lease-queue',
            event: 'BeforeSessionRun',
            order: 1,
            failureMode: 'closed',
            execute: async (input: any) => {
                if (input.payload?.claimToken) {
                    return {
                        continue: true,
                        sessionRunPolicy: {
                            botId: 'bot-1',
                            claimToken: input.payload.claimToken,
                            workingDirectory: '/mock/bots/bot-1',
                            clearProjectContext: true,
                        },
                    }
                }
                userClaimAttempts += 1
                if (activeClaimToken !== null) {
                    return { continue: false, message: 'Bot is currently busy executing another turn.' }
                }
                activeClaimToken = 'claim-user-queued-1'
                return {
                    continue: true,
                    sessionRunPolicy: {
                        botId: 'bot-1',
                        claimToken: activeClaimToken,
                        workingDirectory: '/mock/bots/bot-1',
                        clearProjectContext: true,
                        turnVisibility: 'visible',
                        onRunFinish: async () => {
                            activeClaimToken = null
                        },
                    },
                }
            },
        })
        tx.commit()
        revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(tx.ownerToken))

        let streamInvocation = 0
        service.streamImpl = async function* (input) {
            streamInvocation += 1
            yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
            if (streamInvocation === 1) {
                await bgStreamGate
            }
            yield {
                type: 'agent-end',
                runId: input.runId,
                sessionId: input.sessionId,
                entries: [...input.entries],
            }
        }

        // Settings default followUpMode to 'steer' — Bot session must override to 'queue'
        useSettingsStore.setState({
            settings: {
                ...useSettingsStore.getState().settings,
                editor: {
                    showContextUsage: true,
                    sendShortcut: 'cmdEnter',
                    followUpMode: 'steer',
                },
            },
        })

        const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        // 1. Start background Bot turn with async settle callback
        await act(async () => {
            await result.current.send({
                sessionId: 'bot-sess-1',
                botId: 'bot-1',
                claimToken: 'claim-bg-active',
                text: '[wakeup]',
                turnVisibility: 'internal',
                onRunFinish: async () => {
                    bgSettleCalled = true
                    await bgSettleGate
                    activeClaimToken = null
                },
            })
        })
        expect(service.streamCalls).toHaveLength(1)

        // 2. User sends a message while Bot is running (even explicitly passing followUpMode: 'steer')
        await act(async () => {
            const accepted = await result.current.send({
                sessionId: 'bot-sess-1',
                text: 'User queued question',
                followUpMode: 'steer',
            })
            expect(accepted).toBe('bot-sess-1')
        })

        // Background Bot must NOT be aborted, and user entry must be queued (never steered)
        expect(service.abort).not.toHaveBeenCalled()
        const entriesWhileRunning = useMessageStore.getState().getEntries('bot-sess-1')
        const queuedEntry = entriesWhileRunning.find((e) => e.kind === 'user' && (e as any).pendingStatus)
        expect(queuedEntry).toMatchObject({
            kind: 'user',
            pendingStatus: 'queue',
        })

        // 3. Finish background Bot stream, but keep async bot:settleRun pending
        await act(async () => {
            finishBgStream()
            await new Promise((r) => setTimeout(r, 20))
        })
        expect(bgSettleCalled).toBe(true)
        // Must NOT attempt to claim the queued user turn before async settlement completes
        expect(userClaimAttempts).toBe(0)
        expect(service.streamCalls).toHaveLength(1)

        // 4. Complete async settlement -> queued user message claims Bot cleanly and runs
        await act(async () => {
            resolveBgSettle()
        })
        await waitFor(() => {
            expect(service.streamCalls).toHaveLength(2)
        })
        expect(userClaimAttempts).toBe(1)
        const finalEntries = useMessageStore.getState().getEntries('bot-sess-1')
        const activatedUser = finalEntries.find((e) => e.id === queuedEntry!.id)
        expect(activatedUser).toMatchObject({
            kind: 'user',
            pendingStatus: undefined,
        })
    })

    it('always delegates Web Bot messages with followUpMode=queue and marks optimistic entry queued while remote Bot is active', async () => {
        platformMockState.isBrowser = true
        const delegateSpy = vi.fn(async () => ({ ok: true }))
        setHostBridge({
            SessionDelegateRun: delegateSpy,
            SessionBroadcastRunStatus: vi.fn(async () => {}),
            SessionBroadcastStreamEvent: vi.fn(async () => {}),
            SessionGetActiveRuns: vi.fn(async () => []),
        } as any)

        useSessionRunStore.getState().setRun('bot-sess-1', {
            sessionId: 'bot-sess-1',
            status: 'running',
            runId: 'desktop-bot-bg-run',
            clientId: 'desktop',
            updatedAt: Date.now(),
        })

        const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        await act(async () => {
            await result.current.send({
                sessionId: 'bot-sess-1',
                text: 'Web queued prompt',
                followUpMode: 'steer',
            })
        })

        expect(delegateSpy).toHaveBeenCalledTimes(1)
        expect((delegateSpy.mock.calls[0] as any)[0]).toMatchObject({
            sessionId: 'bot-sess-1',
            text: 'Web queued prompt',
            followUpMode: 'queue',
        })
        const entries = useMessageStore.getState().getEntries('bot-sess-1')
        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({
            kind: 'user',
            pendingStatus: 'queue',
        })

        // Edit attempt while remote Bot is running must be rejected without delegating an aborting edit
        await act(async () => {
            const editResult = await result.current.send({
                sessionId: 'bot-sess-1',
                text: 'Edited prompt',
                editMessageId: entries[0]!.id,
            })
            expect(editResult).toBeNull()
        })
        expect(delegateSpy).toHaveBeenCalledTimes(1)
    })

    it('preserves internal turnVisibility when resuming an interrupted silent Bot turn and deduplicates concurrent resumeSession calls', async () => {
        const notifyCompletedSpy = vi.fn(async () => {})
        setHostBridge({
            SessionBroadcastRunStatus: vi.fn(async () => {}),
            SessionBroadcastStreamEvent: vi.fn(async () => {}),
            SessionGetActiveRuns: vi.fn(async () => []),
            NotificationTaskCompleted: notifyCompletedSpy,
        } as any)

        useSessionStore.setState({
            sessions: [
                {
                    id: 'bot-sess-1',
                    title: 'Health Bot',
                    botId: 'bot-1',
                    projectId: undefined,
                    modelId: 'bot-model',
                    reasoningEffort: 'medium',
                    speed: 'standard',
                    pinned: false,
                    createdAt: 100,
                    updatedAt: 100,
                },
            ],
            currentSessionId: 'other-session',
        })
        useMessageStore.getState().replaceSessionEntries('bot-sess-1', [
            {
                id: 'u-silent-1',
                sessionId: 'bot-sess-1',
                createdAt: 100,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[CPA Bot Self-Trigger Wakeup]' }],
            },
        ])

        vi.spyOn(agentPluginRuntime.catalog, 'getPackage').mockImplementation((id: string) =>
            id === 'cpa.core.bot'
                ? ({
                      manifest: {
                          id: 'cpa.core.bot',
                          capabilities: ['agent.run'],
                      },
                  } as any)
                : undefined,
        )

        const hookFinishSpy = vi.fn()
        let releaseHook!: () => void
        const hookGate = new Promise<void>((resolve) => {
            releaseHook = resolve
        })
        const tx = agentRegistry.kernelRegistry.beginActivation({
            id: 'cpa.core.bot',
            version: '1.0.0',
        })
        tx.register('hook', 'test-bot-resume-visibility', {
            id: 'test-bot-resume-visibility',
            event: 'BeforeSessionRun',
            order: 1,
            failureMode: 'closed',
            execute: async () => {
                await hookGate
                return {
                    continue: true,
                    sessionRunPolicy: {
                        botId: 'bot-1',
                        claimToken: 'claim-resume-1',
                        workingDirectory: '/mock/bots/bot-1',
                        clearProjectContext: true,
                        turnVisibility: 'visible',
                        onRunFinish: hookFinishSpy,
                    },
                }
            },
        })
        tx.commit()
        revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(tx.ownerToken))

        const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        let firstResume!: Promise<string | null>
        let secondResume!: Promise<string | null>
        await act(async () => {
            firstResume = result.current.resumeSession('bot-sess-1')
            secondResume = result.current.resumeSession('bot-sess-1')
            expect(await secondResume).toBeNull()
            releaseHook()
            expect(await firstResume).toBe('bot-sess-1')
        })

        await waitFor(() => {
            expect(hookFinishSpy).toHaveBeenCalledWith(true, undefined, { aborted: false })
        })

        expect(service.streamCalls).toHaveLength(1)
        expect(service.streamCalls[0]?.turnVisibility).toBe('internal')
        expect(notifyCompletedSpy).not.toHaveBeenCalled()
        expect(useSessionStore.getState().sessions.find((s) => s.id === 'bot-sess-1')?.unread).toBeFalsy()
    })

    describe('background project session send & silent creation contracts', () => {
        it('supports silent createSession without changing currentSessionId or project default workLocation', () => {
            useProjectStore.setState({
                projects: [
                    {
                        id: 'proj-1',
                        name: 'Demo Repo',
                        path: '/workspace/demo',
                        paths: ['/workspace/demo'],
                        pinned: false,
                        workLocation: 'local',
                        environmentId: null,
                        createdAt: 100,
                        updatedAt: 100,
                    },
                ],
            })
            useSessionStore.setState({
                sessions: [
                    {
                        id: 'active-sess',
                        title: 'Active Session',
                        pinned: false,
                        createdAt: 100,
                        updatedAt: 100,
                    },
                ],
                currentSessionId: 'active-sess',
            })

            const newId = useSessionStore.getState().createSession({
                title: 'Issue #42',
                projectId: 'proj-1',
                workLocation: 'worktree',
                environmentId: 'proj-1',
                activate: false,
                updateProjectDefaults: false,
            })

            expect(newId).toBeTruthy()
            expect(useSessionStore.getState().currentSessionId).toBe('active-sess')
            expect(useProjectStore.getState().projects.find((p) => p.id === 'proj-1')?.workLocation).toBe('local')
            expect(useProjectStore.getState().projects.find((p) => p.id === 'proj-1')?.environmentId).toBeNull()
        })

        it('preserves session title, skips pinnedSummaryVisible mutation for non-current sessions, and keeps project defaults untouched when updateProjectDefaults is false', async () => {
            setHostBridge({
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionGetActiveRuns: vi.fn(async () => []),
            } as any)

            useProjectStore.setState({
                projects: [
                    {
                        id: 'proj-1',
                        name: 'Demo Repo',
                        path: '/workspace/demo',
                        paths: ['/workspace/demo'],
                        pinned: false,
                        workLocation: 'local',
                        environmentId: null,
                        createdAt: 100,
                        updatedAt: 100,
                    },
                ],
            })
            useSessionStore.setState({
                sessions: [
                    {
                        id: 'active-sess',
                        title: 'Current Tab',
                        pinned: false,
                        createdAt: 100,
                        updatedAt: 100,
                    },
                    {
                        id: 'bg-task-sess',
                        title: 'Issue #42: Fix crash',
                        projectId: 'proj-1',
                        workLocation: 'local',
                        pinned: false,
                        createdAt: 100,
                        updatedAt: 100,
                    },
                ],
                currentSessionId: 'active-sess',
            })
            useUiStore.setState({ pinnedSummaryVisible: false })

            const { result } = renderHook(() => useAgentStream('active-sess'), {
                wrapper: wrapWithService(service),
            })

            await act(async () => {
                await result.current.send({
                    sessionId: 'bg-task-sess',
                    text: 'Please investigate and fix GitHub issue #42 right now.',
                    workLocation: 'local',
                    environmentId: 'env-custom',
                    preserveTitle: true,
                    updateProjectDefaults: false,
                } as any)
            })

            await waitFor(() => {
                expect(service.streamCalls).toHaveLength(1)
            })

            expect(useSessionStore.getState().sessions.find((s) => s.id === 'bg-task-sess')?.title).toBe(
                'Issue #42: Fix crash',
            )
            expect((service.prepareCalls[0] as any)?.preserveTitle).toBe(true)
            expect(useUiStore.getState().pinnedSummaryVisible).toBe(false)
            expect(useProjectStore.getState().projects.find((p) => p.id === 'proj-1')?.environmentId).toBeNull()
            // Worktree recovery / setSetupState / continueAnyway with updateProject=false keeps project defaults untouched
            const { useWorktreeSetupStore } = await import('@/stores/worktreeSetupStore')
            useWorktreeSetupStore.setState({
                setups: {
                    'bg-task-sess': {
                        sessionId: 'bg-task-sess',
                        status: 'ready',
                        stepWorkspace: 'done',
                        stepCheckout: 'done',
                        stepEnvironment: 'done',
                        worktreePath: '/workspace/demo/.worktrees/bg-1',
                        environmentId: 'proj-1',
                        logs: '',
                        expandedDetails: false,
                    },
                },
                projectDefaultsPolicyBySession: { 'bg-task-sess': false },
            })
            useWorktreeSetupStore.getState().setSetupState(
                'bg-task-sess',
                { sourceTreePath: '/workspace/demo' },
                { updateProject: false },
            )
            useWorktreeSetupStore.getState().continueAnyway('bg-task-sess')
            const projectAfterRecovery = useProjectStore.getState().projects.find((p) => p.id === 'proj-1')
            expect(projectAfterRecovery?.workLocation).toBe('local')
            expect(projectAfterRecovery?.environmentId).toBeNull()

            // Simulate app restart: importSetups restores setup without in-memory policy map; retrySetup & toggleDetails must NOT overwrite Project defaults
            useWorktreeSetupStore.setState({ setups: {}, projectDefaultsPolicyBySession: {} })
            useWorktreeSetupStore.getState().importSetups({
                'bg-task-sess': {
                    sessionId: 'bg-task-sess',
                    status: 'error',
                    stepWorkspace: 'done',
                    stepCheckout: 'done',
                    stepEnvironment: 'error',
                    worktreePath: '/workspace/demo/.worktrees/bg-1',
                    sourceTreePath: '/workspace/demo',
                    environmentId: 'proj-1',
                    logs: '',
                    expandedDetails: false,
                },
            })
            useWorktreeSetupStore.getState().toggleDetails('bg-task-sess')
            await useWorktreeSetupStore.getState().retrySetup('bg-task-sess')
            const projectAfterRestartRetry = useProjectStore.getState().projects.find((p) => p.id === 'proj-1')
            expect(projectAfterRestartRetry?.workLocation).toBe('local')
            expect(projectAfterRestartRetry?.environmentId).toBeNull()
        })

        it('forwards preserveTitle and updateProjectDefaults=false through Web SessionDelegateRun', async () => {
            platformMockState.isBrowser = true
            useProjectStore.setState({
                projects: [
                    {
                        id: 'proj-web-bg',
                        name: 'Web BG Repo',
                        path: '/workspace/web-bg',
                        paths: ['/workspace/web-bg'],
                        pinned: false,
                        workLocation: 'local',
                        createdAt: 100,
                        updatedAt: 100,
                    },
                ],
            })
            const sessionId = useSessionStore.getState().createSession({
                title: 'Keep Web Title',
                projectId: 'proj-web-bg',
                workLocation: 'worktree',
                activate: false,
                updateProjectDefaults: false,
            })

            const delegateSpy = vi.fn(async () => 'delegated-ok')
            setHostBridge({
                SessionDelegateRun: delegateSpy,
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionGetActiveRuns: vi.fn(async () => []),
            } as any)

            const { result } = renderHook(() => useAgentStream(sessionId), {
                wrapper: wrapWithService(service),
            })

            await act(async () => {
                await result.current.send({
                    sessionId,
                    text: 'Background delegated task',
                    preserveTitle: true,
                    updateProjectDefaults: false,
                })
            })

            expect(delegateSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    sessionId,
                    preserveTitle: true,
                    updateProjectDefaults: false,
                }),
            )
            expect(useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.title).toBe(
                'Keep Web Title',
            )
        })
    })

    describe('async subagent callbacks and abort cleanup', () => {
        it('delivers user_request async subagent callback with internal user entry + visible assistant reply, and background_check as silent internal turn', async () => {
            let capturedSubCallbacks: any = null
            const abortAllForParent = vi.fn()
            const hasLiveForParent = vi.fn(() => false)
            ;(service as any).subAgents = {
                subscribe: (cbs: any) => {
                    capturedSubCallbacks = cbs
                    return () => {
                        capturedSubCallbacks = null
                    }
                },
                hydrate: vi.fn(),
                getAgents: vi.fn(() => []),
                getAgent: vi.fn(),
                isLive: vi.fn(() => false),
                hasLiveForParent,
                abortAllForParent,
                removeUnlinkedForParent: vi.fn(() => false),
                stop: vi.fn(),
            }

            const hookTriggers: Array<{ trigger?: string; turnVisibility?: string }> = []
            const tx = agentRegistry.kernelRegistry.beginActivation({
                id: 'cpa.core.bot',
                version: '1.0.0',
            })
            tx.register('hook', 'test-bot-callback-hook', {
                id: 'test-bot-callback-hook',
                event: 'BeforeSessionRun',
                order: 10,
                failureMode: 'open',
                execute: async (input: any) => {
                    const payload = (input.payload ?? {}) as {
                        trigger?: string
                        turnVisibility?: 'visible' | 'internal'
                    }
                    hookTriggers.push({ trigger: payload.trigger, turnVisibility: payload.turnVisibility })
                    return {
                        continue: true,
                        sessionRunPolicy: {
                            botId: 'bot-1',
                            workingDirectory: '/tmp/bots/bot-1',
                            clearProjectContext: true,
                            subagentExecutionMode: 'async',
                            ensureSubagentsEnabled: true,
                            turnVisibility: payload.turnVisibility ?? 'visible',
                        },
                    }
                },
            })
            tx.commit()
            revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(tx.ownerToken))

            service.streamImpl = async function* (input) {
                yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
                const reply = {
                    id: `reply-${service.streamCalls.length}`,
                    sessionId: input.sessionId,
                    createdAt: Date.now(),
                    kind: 'assistant' as const,
                    content: [{ type: 'text' as const, text: `Synthesized #${service.streamCalls.length}` }],
                    status: 'done' as const,
                    stopReason: 'stop' as const,
                    ...(input.turnVisibility === 'internal' ? { visibility: 'internal' as const } : {}),
                }
                yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: input.runId,
                    sessionId: input.sessionId,
                    entries: [...input.entries, reply],
                }
            }

            const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })
            expect(capturedSubCallbacks?.onAsyncAgentSettled).toBeTypeOf('function')

            // 1. User-originated async subagent completes -> internal user callback entry, visible assistant reply
            await act(async () => {
                capturedSubCallbacks.onAsyncAgentSettled({
                    agentId: 'sa-u-1',
                    agentName: 'Investigator',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    resultText: 'Found root cause in auth.ts',
                    contextMetrics: {
                        contextTokens: 12000,
                        contextTokensSource: 'exact',
                        maxContextTokens: 200000,
                        usagePercent: 6.0,
                    },
                })
            })
            await waitFor(() => expect(service.streamCalls).toHaveLength(1))
            expect(hookTriggers[0]).toEqual({ trigger: 'subagent-callback', turnVisibility: 'visible' })
            expect(service.streamCalls[0]?.turnVisibility).toBe('visible')
            const entriesAfterUserCb = useMessageStore.getState().getEntries('bot-sess-1')
            const cbUserEntry = entriesAfterUserCb.find((e) => e.kind === 'user')
            const cbAssistantEntry = entriesAfterUserCb.find((e) => e.kind === 'assistant')
            expect(cbUserEntry?.visibility).toBe('internal')
            const userCbText = (cbUserEntry as any)?.content?.map((c: any) => c.text ?? '').join('\n') ?? ''
            expect(userCbText).toContain('NEVER mention sub-agents')
            expect(cbAssistantEntry?.visibility).toBeUndefined()

            // 2. Background-check async subagent completes -> internal user entry AND internal assistant reply
            await act(async () => {
                capturedSubCallbacks.onAsyncAgentSettled({
                    agentId: 'sa-bg-1',
                    agentName: 'Monitor',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'internal',
                    resultText: 'All systems nominal',
                    contextMetrics: {
                        contextTokens: 5000,
                        contextTokensSource: 'exact',
                        maxContextTokens: 200000,
                        usagePercent: 2.5,
                    },
                })
            })
            await waitFor(() => expect(service.streamCalls).toHaveLength(2))
            expect(hookTriggers[1]).toEqual({ trigger: 'subagent-callback', turnVisibility: 'internal' })
            expect(service.streamCalls[1]?.turnVisibility).toBe('internal')
            const entriesAfterBgCb = useMessageStore.getState().getEntries('bot-sess-1')
            const secondCbUser = entriesAfterBgCb.filter((e) => e.kind === 'user')[1]
            const bgCbText = (secondCbUser as any)?.content?.map((c: any) => c.text ?? '').join('\n') ?? ''
            expect(bgCbText).toContain('NEVER mention sub-agents')
            const secondAssistant = entriesAfterBgCb.filter((e) => e.kind === 'assistant')[1]
            expect(secondAssistant?.visibility).toBe('internal')

            // 3. Stopping an idle Bot session with live background subagents aborts all parent subagents
            hasLiveForParent.mockReturnValue(true)
            await act(async () => {
                result.current.stop('bot-sess-1')
            })
            expect(abortAllForParent).toHaveBeenCalledWith('bot-sess-1')
        })

        it('coalesces simultaneous async subagent completions arriving in the same tick into a single callback turn', async () => {
            let capturedSubCallbacks: any = null
            ;(service as any).subAgents = {
                subscribe: (cbs: any) => {
                    capturedSubCallbacks = cbs
                    return () => {
                        capturedSubCallbacks = null
                    }
                },
                hydrate: vi.fn(),
                getAgents: vi.fn(() => []),
                getAgent: vi.fn(),
                isLive: vi.fn(() => false),
                hasLiveForParent: vi.fn(() => false),
                abortAllForParent: vi.fn(),
                removeUnlinkedForParent: vi.fn(() => false),
                stop: vi.fn(),
            }

            let releaseFirstTurn!: () => void
            const firstTurnGate = new Promise<void>((resolve) => {
                releaseFirstTurn = resolve
            })
            service.streamImpl = async function* (input) {
                yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
                if (service.streamCalls.length === 1) {
                    await firstTurnGate
                }
                const reply = {
                    id: `reply-batch-${service.streamCalls.length}`,
                    sessionId: input.sessionId,
                    createdAt: Date.now(),
                    kind: 'assistant' as const,
                    content: [{ type: 'text' as const, text: `Reply #${service.streamCalls.length}` }],
                    status: 'done' as const,
                    stopReason: 'stop' as const,
                }
                yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: input.runId,
                    sessionId: input.sessionId,
                    entries: [...input.entries, reply],
                }
            }

            const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // Start an active Bot turn
            await act(async () => {
                await result.current.send({ sessionId: 'bot-sess-1', text: 'Run two tasks in parallel' })
            })
            expect(service.streamCalls).toHaveLength(1)

            // Two async subagents finish while parent Bot is still active (one internal, one user)
            await act(async () => {
                capturedSubCallbacks.onAsyncAgentSettled({
                    agentId: 'sa-batch-1',
                    agentName: 'WorkerA',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'internal',
                    resultText: 'Task A done',
                    contextMetrics: {
                        contextTokens: 2000,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 1.6,
                    },
                })
                capturedSubCallbacks.onAsyncAgentSettled({
                    agentId: 'sa-batch-2',
                    agentName: 'WorkerB',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    resultText: 'Task B done',
                    contextMetrics: {
                        contextTokens: 3000,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 2.3,
                    },
                })
            })

            // Release active parent turn -> queued callbacks merge into a single visible turn containing both results
            await act(async () => {
                releaseFirstTurn()
            })
            await waitFor(() => expect(service.streamCalls).toHaveLength(2))
            expect(service.streamCalls[1]?.turnVisibility).toBe('visible')
            const allText = useMessageStore
                .getState()
                .getEntries('bot-sess-1')
                .filter((e) => e.kind === 'user')
                .map((e) => e.content.map((c) => (c.type === 'text' ? c.text : '')).join(''))
                .join('\n')
            expect(allText).toContain('Task A done')
            expect(allText).toContain('Task B done')
            // Host callback formatting stays plugin-agnostic (zero hardcoded Bot tool names)
            expect(allText).not.toContain('bot_notify_user')
        })

        it('retries transient retryable callback blocks and drops non-retryable permanent blocks, stamping structured turnVisibility metadata', async () => {
            let capturedSubCallbacks: any = null
            ;(service as any).subAgents = {
                subscribe: (cbs: any) => {
                    capturedSubCallbacks = cbs
                    return () => {
                        capturedSubCallbacks = null
                    }
                },
                hydrate: vi.fn(),
                getAgents: vi.fn(() => []),
                getAgent: vi.fn(),
                isLive: vi.fn(() => false),
                hasLiveForParent: vi.fn(() => false),
                abortAllForParent: vi.fn(),
                removeUnlinkedForParent: vi.fn(() => false),
                stop: vi.fn(),
            }

            let attempts = 0
            let blockMode: 'retryable-once' | 'permanent' = 'retryable-once'
            const tx = agentRegistry.kernelRegistry.beginActivation({
                id: 'cpa.core.bot',
                version: '1.0.0',
            })
            tx.register('hook', 'test-bot-retryable-cb-hook', {
                id: 'test-bot-retryable-cb-hook',
                event: 'BeforeSessionRun',
                order: 10,
                failureMode: 'open',
                execute: async (input: any) => {
                    attempts += 1
                    if (blockMode === 'retryable-once' && attempts === 1) {
                        return {
                            continue: false,
                            retryable: true,
                            message: 'Bot is busy with another turn',
                        }
                    }
                    if (blockMode === 'permanent') {
                        return {
                            continue: false,
                            message: 'Bot is paused',
                        }
                    }
                    const payload = (input.payload ?? {}) as { turnVisibility?: 'visible' | 'internal' }
                    return {
                        continue: true,
                        sessionRunPolicy: {
                            botId: 'bot-1',
                            workingDirectory: '/tmp/bots/bot-1',
                            clearProjectContext: true,
                            subagentExecutionMode: 'async',
                            ensureSubagentsEnabled: true,
                            turnVisibility: payload.turnVisibility ?? 'visible',
                        },
                    }
                },
            })
            tx.commit()
            revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(tx.ownerToken))

            renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // 1. First callback hits retryable=true -> retried automatically after backoff and succeeds
            await act(async () => {
                capturedSubCallbacks.onAsyncAgentSettled({
                    agentId: 'sa-retry-1',
                    agentName: 'Retrier',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    resultText: 'Retry succeeded payload',
                    contextMetrics: {
                        contextTokens: 1000,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 0.8,
                    },
                })
            })
            await waitFor(() => expect(service.streamCalls).toHaveLength(1), { timeout: 2000 })
            expect(attempts).toBe(2)

            // Verify structured turnVisibility & runTrigger metadata stamped on persisted UserEntry
            const persistedUser = useMessageStore
                .getState()
                .getEntries('bot-sess-1')
                .find((e) => e.kind === 'user')
            expect(persistedUser?.visibility).toBe('internal')
            expect((persistedUser as any)?.turnVisibility).toBe('visible')
            expect((persistedUser as any)?.runTrigger).toBe('subagent-callback')

            // 2. Permanent block (paused bot, retryable=false) drops without retrying
            blockMode = 'permanent'
            attempts = 0
            await act(async () => {
                capturedSubCallbacks.onAsyncAgentSettled({
                    agentId: 'sa-paused-1',
                    agentName: 'DropMe',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    resultText: 'Should be dropped',
                    contextMetrics: {
                        contextTokens: 1000,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 0.8,
                    },
                })
            })
            await waitFor(() => expect(attempts).toBe(1))
            await new Promise((r) => setTimeout(r, 450))
            expect(attempts).toBe(1)
            expect(service.streamCalls).toHaveLength(1)
        })

        it('retains and releases batch snapshot lease on subagent-only resume, passes explicit config, and skips aborted async subagents', async () => {
            const releaseLease = vi.fn()
            const scopedConfig = { executionMode: 'async', tag: 'exact-session-config' } as any
            const prepareSubAgentResume = vi.fn(() => ({
                config: scopedConfig,
                release: releaseLease,
            }))
            const resumeSubAgent = vi.fn(async () => ({ content: [{ type: 'text', text: 'resumed' }] }))
            ;(service as any).prepareSubAgentResume = prepareSubAgentResume
            ;(service as any).subAgents = {
                subscribe: () => () => {},
                hydrate: vi.fn(),
                getAgents: vi.fn(() => []),
                getAgent: vi.fn(),
                isLive: vi.fn(() => false),
                hasLiveForParent: vi.fn(() => false),
                abortAllForParent: vi.fn(),
                removeUnlinkedForParent: vi.fn(() => false),
                resumeSubAgent,
                stop: vi.fn(),
            }

            // Completed parent turn + 1 running async subagent + 1 explicitly aborted async subagent
            useMessageStore.getState().replaceSessionEntries('bot-sess-1', [
                {
                    id: 'u-done',
                    sessionId: 'bot-sess-1',
                    createdAt: 100,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Start background task' }],
                },
                {
                    id: 'a-done',
                    sessionId: 'bot-sess-1',
                    createdAt: 101,
                    completedAt: 102,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Dispatched!' }],
                    status: 'done',
                    stopReason: 'stop',
                },
            ])
            useSubAgentStore.getState().setAgentsForParent('bot-sess-1', [
                {
                    id: 'sa-running-async',
                    name: 'RunningAsync',
                    color: '#58a6ff',
                    icon: 'flower',
                    parentSessionId: 'bot-sess-1',
                    sessionId: 'sa-running-async',
                    modelId: 'bot-model',
                    status: 'running',
                    executionMode: 'async',
                    createdAt: 100,
                    updatedAt: 100,
                },
                {
                    id: 'sa-aborted-async',
                    name: 'AbortedAsync',
                    color: '#58a6ff',
                    icon: 'flower',
                    parentSessionId: 'bot-sess-1',
                    sessionId: 'sa-aborted-async',
                    modelId: 'bot-model',
                    status: 'aborted',
                    executionMode: 'async',
                    createdAt: 100,
                    updatedAt: 100,
                },
            ])

            const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            await act(async () => {
                await result.current.resumeSession('bot-sess-1')
            })

            expect(prepareSubAgentResume).toHaveBeenCalledTimes(1)
            expect(resumeSubAgent).toHaveBeenCalledTimes(1)
            expect(resumeSubAgent).toHaveBeenCalledWith(
                'sa-running-async',
                expect.objectContaining({
                    background: true,
                    config: scopedConfig,
                }),
            )
            expect(releaseLease).toHaveBeenCalledTimes(1)
        })

        it('resumes detached async subagent alongside an interrupted parent turn when spawn_agent already returned a toolResult', async () => {
            const releaseLease = vi.fn()
            const scopedConfig = { executionMode: 'async', tag: 'parent-and-child-config' } as any
            const prepareSubAgentResume = vi.fn(() => ({
                config: scopedConfig,
                release: releaseLease,
            }))
            const resumeSubAgent = vi.fn(async () => ({ content: [{ type: 'text', text: 'resumed' }] }))
            ;(service as any).prepareSubAgentResume = prepareSubAgentResume
            ;(service as any).subAgents = {
                subscribe: () => () => {},
                hydrate: vi.fn(),
                getAgents: vi.fn(() => []),
                getAgent: vi.fn(),
                isLive: vi.fn(() => false),
                hasLiveForParent: vi.fn(() => false),
                abortAllForParent: vi.fn(),
                removeUnlinkedForParent: vi.fn(() => false),
                resumeSubAgent,
                stop: vi.fn(),
            }

            // Parent turn crashed AFTER spawn_agent returned its async receipt (toolResult exists, no final assistant reply yet)
            useMessageStore.getState().replaceSessionEntries('bot-sess-1', [
                {
                    id: 'u-crash',
                    sessionId: 'bot-sess-1',
                    createdAt: 100,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Investigate production alert' }],
                },
                {
                    id: 'a-toolcall',
                    sessionId: 'bot-sess-1',
                    createdAt: 101,
                    completedAt: 102,
                    kind: 'assistant',
                    content: [{ type: 'toolCall', id: 'tc-spawn-1', name: 'spawn_agent', arguments: {} }],
                    status: 'done',
                    stopReason: 'toolUse',
                },
                {
                    id: 'tr-spawn-1',
                    sessionId: 'bot-sess-1',
                    createdAt: 103,
                    kind: 'toolResult',
                    toolCallId: 'tc-spawn-1',
                    toolName: 'spawn_agent',
                    content: [{ type: 'text', text: '[sub-agent Investigator id=sa-detached status=running mode=async]' }],
                    isError: false,
                },
            ])
            useSubAgentStore.getState().setAgentsForParent('bot-sess-1', [
                {
                    id: 'sa-detached',
                    name: 'Investigator',
                    color: '#58a6ff',
                    icon: 'flower',
                    parentSessionId: 'bot-sess-1',
                    parentToolCallId: 'tc-spawn-1',
                    sessionId: 'sa-detached',
                    modelId: 'bot-model',
                    status: 'running',
                    executionMode: 'async',
                    createdAt: 102,
                    updatedAt: 102,
                },
            ])

            const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            await act(async () => {
                await result.current.resumeSession('bot-sess-1')
            })
            await waitFor(() => expect(service.streamCalls).toHaveLength(1))

            expect(resumeSubAgent).toHaveBeenCalledTimes(1)
            expect(resumeSubAgent).toHaveBeenCalledWith(
                'sa-detached',
                expect.objectContaining({
                    background: true,
                    config: scopedConfig,
                }),
            )
            expect(releaseLease).toHaveBeenCalledTimes(1)
        })

        it('retries callback that was queued while parent ran and later hit retryable=true upon dequeue', async () => {
            let capturedSubCallbacks: any = null
            ;(service as any).subAgents = {
                subscribe: (cbs: any) => {
                    capturedSubCallbacks = cbs
                    return () => {
                        capturedSubCallbacks = null
                    }
                },
                hydrate: vi.fn(),
                getAgents: vi.fn(() => []),
                getAgent: vi.fn(),
                isLive: vi.fn(() => false),
                hasLiveForParent: vi.fn(() => false),
                abortAllForParent: vi.fn(),
                removeUnlinkedForParent: vi.fn(() => false),
                stop: vi.fn(),
            }

            let releaseFirstTurn!: () => void
            const firstTurnGate = new Promise<void>((resolve) => {
                releaseFirstTurn = resolve
            })
            service.streamImpl = async function* (input) {
                yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
                if (service.streamCalls.length === 1) {
                    await firstTurnGate
                }
                const reply = {
                    id: 'reply-qretry-' + String(service.streamCalls.length),
                    sessionId: input.sessionId,
                    createdAt: Date.now(),
                    kind: 'assistant' as const,
                    content: [{ type: 'text' as const, text: 'Reply #' + String(service.streamCalls.length) }],
                    status: 'done' as const,
                    stopReason: 'stop' as const,
                }
                yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: input.runId,
                    sessionId: input.sessionId,
                    entries: [...input.entries, reply],
                }
            }

            let cbHookCalls = 0
            const tx = agentRegistry.kernelRegistry.beginActivation({
                id: 'cpa.core.bot',
                version: '1.0.0',
            })
            tx.register('hook', 'test-bot-queued-retry-hook', {
                id: 'test-bot-queued-retry-hook',
                event: 'BeforeSessionRun',
                order: 10,
                failureMode: 'open',
                execute: async (input: any) => {
                    const payload = (input.payload ?? {}) as { trigger?: string; turnVisibility?: 'visible' | 'internal' }
                    if (payload.trigger === 'subagent-callback') {
                        cbHookCalls += 1
                        if (cbHookCalls === 1) {
                            return { continue: false, retryable: true, message: 'Still settling' }
                        }
                    }
                    return {
                        continue: true,
                        sessionRunPolicy: {
                            botId: 'bot-1',
                            workingDirectory: '/tmp/bots/bot-1',
                            clearProjectContext: true,
                            subagentExecutionMode: 'async',
                            ensureSubagentsEnabled: true,
                            turnVisibility: payload.turnVisibility ?? 'visible',
                        },
                    }
                },
            })
            tx.commit()
            revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(tx.ownerToken))

            const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // Start an active turn
            await act(async () => {
                await result.current.send({ sessionId: 'bot-sess-1', text: 'First turn' })
            })
            expect(service.streamCalls).toHaveLength(1)

            // Async subagent completes while first turn is still running -> enters sessionQueues
            await act(async () => {
                capturedSubCallbacks.onAsyncAgentSettled({
                    agentId: 'sa-qretry',
                    agentName: 'QueuedRetrier',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    resultText: 'Queued callback payload',
                    contextMetrics: {
                        contextTokens: 1000,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 0.8,
                    },
                })
            })

            // Release first turn -> dequeues callback -> first attempt gets retryable=true -> retried and succeeds!
            await act(async () => {
                releaseFirstTurn()
            })
            await waitFor(() => expect(service.streamCalls).toHaveLength(2), { timeout: 2500 })
            expect(cbHookCalls).toBe(2)
            const callbackUserEntries = useMessageStore
                .getState()
                .getEntries('bot-sess-1')
                .filter((e) => e.kind === 'user' && (e as any).runTrigger === 'subagent-callback')
            expect(callbackUserEntries).toHaveLength(1)
        })

        it('matches normalized call_id|item_id on dual recovery and holds parentPreparedLease until after streamChat completes', async () => {
            const lifecycleOrder: string[] = []
            const scopedConfig = { executionMode: 'async', tag: 'normalized-dual-config' } as any
            const prepareSubAgentResume = vi.fn(() => ({
                config: scopedConfig,
                release: () => {
                    lifecycleOrder.push('lease-released')
                },
            }))
            const resumeSubAgent = vi.fn(async () => {
                lifecycleOrder.push('subagent-resumed-and-exited-immediately')
                return { content: [{ type: 'text', text: 'empty prompt' }] }
            })
            ;(service as any).prepareSubAgentResume = prepareSubAgentResume
            ;(service as any).subAgents = {
                subscribe: () => () => {},
                hydrate: vi.fn(),
                getAgents: vi.fn(() => []),
                getAgent: vi.fn(),
                isLive: vi.fn(() => false),
                hasLiveForParent: vi.fn(() => false),
                abortAllForParent: vi.fn(),
                removeUnlinkedForParent: vi.fn(() => false),
                resumeSubAgent,
                stop: vi.fn(),
            }
            service.streamImpl = async function* (input) {
                lifecycleOrder.push('stream-started')
                yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
                const reply = {
                    id: 'reply-norm',
                    sessionId: input.sessionId,
                    createdAt: Date.now(),
                    kind: 'assistant' as const,
                    content: [{ type: 'text' as const, text: 'Parent resumed' }],
                    status: 'done' as const,
                    stopReason: 'stop' as const,
                }
                yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: input.runId,
                    sessionId: input.sessionId,
                    entries: [...input.entries, reply],
                }
                lifecycleOrder.push('stream-ended')
            }

            // Parent has call_id|item_id while subagent stores raw call_id
            useMessageStore.getState().replaceSessionEntries('bot-sess-1', [
                {
                    id: 'u-norm',
                    sessionId: 'bot-sess-1',
                    createdAt: 100,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Check logs' }],
                },
                {
                    id: 'a-norm',
                    sessionId: 'bot-sess-1',
                    createdAt: 101,
                    completedAt: 102,
                    kind: 'assistant',
                    content: [{ type: 'toolCall', id: 'call_abc|item_999', name: 'spawn_agent', arguments: {} }],
                    status: 'done',
                    stopReason: 'toolUse',
                },
                {
                    id: 'tr-norm',
                    sessionId: 'bot-sess-1',
                    createdAt: 103,
                    kind: 'toolResult',
                    toolCallId: 'call_abc|item_999',
                    toolName: 'spawn_agent',
                    content: [{ type: 'text', text: '[sub-agent NormWorker id=sa-norm status=running mode=async]' }],
                    isError: false,
                },
            ])
            useSubAgentStore.getState().setAgentsForParent('bot-sess-1', [
                {
                    id: 'sa-norm',
                    name: 'NormWorker',
                    color: '#58a6ff',
                    icon: 'flower',
                    parentSessionId: 'bot-sess-1',
                    parentToolCallId: 'call_abc',
                    sessionId: 'sa-norm',
                    modelId: 'bot-model',
                    status: 'running',
                    executionMode: 'async',
                    createdAt: 102,
                    updatedAt: 102,
                },
            ])

            const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            await act(async () => {
                await result.current.resumeSession('bot-sess-1')
            })
            await waitFor(() => expect(lifecycleOrder).toContain('lease-released'))

            expect(resumeSubAgent).toHaveBeenCalledWith(
                'sa-norm',
                expect.objectContaining({ background: true, config: scopedConfig }),
            )
            // Lease MUST stay alive past immediate subagent exit AND through parent streamChat!
            expect(lifecycleOrder.indexOf('subagent-resumed-and-exited-immediately')).toBeLessThan(
                lifecycleOrder.indexOf('stream-started'),
            )
            expect(lifecycleOrder.indexOf('stream-started')).toBeLessThan(
                lifecycleOrder.indexOf('lease-released'),
            )
        })

        it('persists undelivered async callbacks to KVStore across restart, hydrates on next startup, and broadcasts subagent pendingStatus activation to Web', async () => {
            const kvBacking = new Map<string, unknown>()
            const broadcastSpy = vi.fn<(...args: any[]) => Promise<void>>(async () => {})
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
                KVStoreSet: vi.fn(async (key: string, value: unknown) => {
                    kvBacking.set(key, value)
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionBroadcastStreamEvent: broadcastSpy,
                SessionBroadcastRunStatus: vi.fn(async () => {}),
            } as any)

            let capturedSubCallbacks: any = null
            ;(service as any).subAgents = {
                subscribe: (cbs: any) => {
                    capturedSubCallbacks = cbs
                    return () => {
                        capturedSubCallbacks = null
                    }
                },
                hydrate: vi.fn(),
                getAgents: vi.fn(() => []),
                getAgent: vi.fn(),
                isLive: vi.fn(() => false),
                hasLiveForParent: vi.fn(() => false),
                abortAllForParent: vi.fn(),
                removeUnlinkedForParent: vi.fn(() => false),
                stop: vi.fn(),
            }

            // First boot: BeforeSessionRun blocks with retryable=true (Bot busy in another claim)
            let allowCallbacks = false
            const tx = agentRegistry.kernelRegistry.beginActivation({
                id: 'cpa.core.bot',
                version: '1.0.0',
            })
            tx.register('hook', 'test-persist-cb-hook', {
                id: 'test-persist-cb-hook',
                event: 'BeforeSessionRun',
                order: 10,
                failureMode: 'open',
                execute: async (input: any) => {
                    const payload = (input.payload ?? {}) as { trigger?: string; turnVisibility?: 'visible' | 'internal' }
                    if (payload.trigger === 'subagent-callback' && !allowCallbacks) {
                        return { continue: false, retryable: true, message: 'Busy' }
                    }
                    return {
                        continue: true,
                        sessionRunPolicy: {
                            botId: 'bot-1',
                            workingDirectory: '/tmp/bots/bot-1',
                            clearProjectContext: true,
                            subagentExecutionMode: 'async',
                            ensureSubagentsEnabled: true,
                            turnVisibility: payload.turnVisibility ?? 'visible',
                        },
                    }
                },
            })
            tx.commit()
            revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(tx.ownerToken))

            const firstMount = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // Verify Web receives user-entry broadcast BOTH on initial pendingStatus='queue' AND on activation
            const subEntryQueued = {
                id: 'sub-u-act',
                sessionId: 'sub-child-web',
                createdAt: 500,
                kind: 'user' as const,
                pendingStatus: 'queue' as const,
                content: [{ type: 'text' as const, text: 'Queued child prompt' }],
            }
            act(() => {
                capturedSubCallbacks.onUserEntry(subEntryQueued)
                capturedSubCallbacks.onUserEntry({ ...subEntryQueued, pendingStatus: undefined })
            })
            const webUserEntryBroadcasts = broadcastSpy.mock.calls.filter(
                (call: any[]) => call[0] === 'sub-child-web' && call[2]?.type === 'user-entry',
            )
            expect(webUserEntryBroadcasts).toHaveLength(2)
            expect(webUserEntryBroadcasts[1]?.[2]?.entry?.pendingStatus).toBeUndefined()

            // Emit async settled callback while Bot is transiently busy -> persisted to KVStore
            await act(async () => {
                capturedSubCallbacks.onAsyncAgentSettled({
                    agentId: 'sa-durable-1',
                    agentName: 'DurableWorker',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    startedAt: 1000,
                    completedAt: 2000,
                    resultText: 'Important findings that must survive restart',
                    contextMetrics: {
                        contextTokens: 500,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 0.4,
                    },
                })
            })
            await waitFor(() => {
                const persisted = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
                expect(persisted?.['bot-sess-1']?.length).toBe(1)
            })

            // Simulate app restart: await disposeAgentRuntime (flushes KVStore writes and must NOT wipe KVStore!)
            firstMount.unmount()
            await disposeAgentRuntime(service)
            const persistedAfterDispose = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
            expect(persistedAfterDispose?.['bot-sess-1']?.length).toBe(1)

            allowCallbacks = true
            const restartedService = new FakeAgentService()
            renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(restartedService),
            })

            // Restarted runtime hydrates KVStore and delivers the callback automatically!
            await waitFor(() => expect(restartedService.streamCalls).toHaveLength(1), { timeout: 2500 })
            const deliveredText = useMessageStore
                .getState()
                .getEntries('bot-sess-1')
                .map((e) => (e.kind === 'user' ? e.content.map((b) => (b.type === 'text' ? b.text : '')).join('') : ''))
                .join('\n')
            expect(deliveredText).toContain('Important findings that must survive restart')
            // Once settled, KVStore entry is cleaned up!
            await waitFor(() => {
                const afterDelivery = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
                expect(afterDelivery?.['bot-sess-1']).toBeUndefined()
            })
        })

        it('re-delivers callbacks whose SQLite entry is still pendingStatus=queue, distinguishes identical-text turns by deliveryId, and preserves other sessions during multi-session hydration', async () => {
            // Add a second Bot session so multi-session KVStore hydration is exercised
            useSessionStore.setState((state) => ({
                sessions: [
                    ...state.sessions,
                    {
                        id: 'bot-sess-2',
                        botId: 'bot-2',
                        title: 'Bot Session 2',
                        pinned: false,
                        modelId: 'bot-model',
                        reasoningEffort: 'medium',
                        workLocation: 'local',
                        createdAt: 2,
                        updatedAt: 2,
                    },
                ],
            }))

            const kvBacking = new Map<string, unknown>()
            kvBacking.set('agent.pendingSubAgentCallbacks', {
                'bot-sess-1': [
                    {
                        deliveryId: 'del-pending-unexecuted',
                        agentId: 'sa-same',
                        agentName: 'SameWorker',
                        modelId: 'bot-model',
                        parentSessionId: 'bot-sess-1',
                        status: 'completed',
                        triggerOrigin: 'user',
                        startedAt: 1000,
                        completedAt: 2000,
                        resultText: 'Identical output body',
                        contextMetrics: {
                            contextTokens: 100,
                            contextTokensSource: 'exact',
                            maxContextTokens: 128000,
                            usagePercent: 0.1,
                        },
                    },
                    {
                        deliveryId: 'del-turn-2-same-text',
                        agentId: 'sa-same',
                        agentName: 'SameWorker',
                        modelId: 'bot-model',
                        parentSessionId: 'bot-sess-1',
                        status: 'completed',
                        triggerOrigin: 'user',
                        startedAt: 2050,
                        completedAt: 2100,
                        resultText: 'Identical output body',
                        contextMetrics: {
                            contextTokens: 200,
                            contextTokensSource: 'exact',
                            maxContextTokens: 128000,
                            usagePercent: 0.2,
                        },
                    },
                ],
                'bot-sess-2': [
                    {
                        deliveryId: 'del-sess-2',
                        agentId: 'sa-other',
                        agentName: 'OtherWorker',
                        modelId: 'bot-model',
                        parentSessionId: 'bot-sess-2',
                        status: 'completed',
                        triggerOrigin: 'user',
                        startedAt: 1000,
                        completedAt: 2000,
                        resultText: 'Session 2 result must not be wiped',
                        contextMetrics: {
                            contextTokens: 100,
                            contextTokensSource: 'exact',
                            maxContextTokens: 128000,
                            usagePercent: 0.1,
                        },
                    },
                ],
            })

            // Seed bot-sess-1 with:
            // (a) an already-executed turn 1 entry for del-turn-1 (same agent + identical text, DIFFERENT deliveryId)
            // (b) a crashed unexecuted pendingStatus='queue' entry for del-pending-unexecuted
            useMessageStore.getState().replaceSessionEntries('bot-sess-1', [
                {
                    id: 'u-prev-executed',
                    sessionId: 'bot-sess-1',
                    createdAt: 1900,
                    kind: 'user',
                    visibility: 'internal',
                    runTrigger: 'subagent-callback',
                    subagentCallbackDeliveryIds: ['del-turn-1'],
                    content: [{ type: 'text', text: '[Sub-agent completion callback]\nSub-agent: SameWorker (id=sa-same)\nIdentical output body' }],
                },
                {
                    id: 'u-orphaned-queued',
                    sessionId: 'bot-sess-1',
                    createdAt: 2000,
                    kind: 'user',
                    visibility: 'internal',
                    pendingStatus: 'queue',
                    runTrigger: 'subagent-callback',
                    subagentCallbackDeliveryIds: ['del-pending-unexecuted'],
                    content: [{ type: 'text', text: '[Sub-agent completion callback]\nSub-agent: SameWorker (id=sa-same)\nIdentical output body' }],
                },
            ])

            const kvSnapshots: Array<Record<string, any[]>> = []
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
                KVStoreSet: vi.fn(async (key: string, value: unknown) => {
                    kvBacking.set(key, value)
                    if (key === 'agent.pendingSubAgentCallbacks' && value && typeof value === 'object') {
                        kvSnapshots.push(JSON.parse(JSON.stringify(value)))
                    }
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
            } as any)

            const freshService = new FakeAgentService()
            const hook = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(freshService),
            })

            // BOTH bot-sess-1 (containing BOTH del-pending-unexecuted AND del-turn-2-same-text!) AND bot-sess-2 must deliver!
            await waitFor(() => expect(freshService.streamCalls).toHaveLength(2), { timeout: 2500 })

            const sess1Entries = useMessageStore.getState().getEntries('bot-sess-1')
            // Orphaned queued entry was removed and replaced by an executed entry carrying BOTH deliveryIds
            expect(sess1Entries.some((e) => e.id === 'u-orphaned-queued')).toBe(false)
            const deliveredSess1Entry = sess1Entries.find(
                (e) =>
                    e.kind === 'user' &&
                    !e.pendingStatus &&
                    e.subagentCallbackDeliveryIds?.includes('del-pending-unexecuted'),
            )
            expect(deliveredSess1Entry).toBeDefined()
            expect(deliveredSess1Entry?.kind === 'user' && deliveredSess1Entry.subagentCallbackDeliveryIds).toEqual(
                expect.arrayContaining(['del-pending-unexecuted', 'del-turn-2-same-text']),
            )

            // Session 2 ALSO received its callback (was never wiped by session 1 hydrating/persisting)
            const sess2Entries = useMessageStore.getState().getEntries('bot-sess-2')
            expect(
                sess2Entries.some(
                    (e) =>
                        e.kind === 'user' &&
                        e.subagentCallbackDeliveryIds?.includes('del-sess-2'),
                ),
            ).toBe(true)

            hook.unmount()
            await disposeAgentRuntime(freshService)
        })

        it('never overwrites unread KVStore callbacks when a new subagent settles while initial KVStoreGet is still pending, and drops slow SubagentStop callbacks after explicit parent abort', async () => {
            useSessionStore.setState((state) => ({
                sessions: [
                    ...state.sessions,
                    {
                        id: 'bot-sess-old',
                        botId: 'bot-old',
                        title: 'Bot Old Session',
                        pinned: false,
                        modelId: 'bot-model',
                        reasoningEffort: 'medium',
                        workLocation: 'local',
                        createdAt: 2,
                        updatedAt: 2,
                    },
                ],
            }))

            let resolveInitialKvGet!: (value: unknown) => void
            const initialKvGetPromise = new Promise<unknown>((resolve) => {
                resolveInitialKvGet = resolve
            })
            const kvBacking = new Map<string, unknown>()
            const kvSetCalls: Array<Record<string, any[]>> = []

            setHostBridge({
                KVStoreGet: vi.fn(async () => initialKvGetPromise),
                KVStoreSet: vi.fn(async (key: string, value: unknown) => {
                    kvBacking.set(key, value)
                    if (key === 'agent.pendingSubAgentCallbacks' && value && typeof value === 'object') {
                        kvSetCalls.push(JSON.parse(JSON.stringify(value)))
                    }
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionAbortRun: vi.fn(async () => {}),
            } as any)

            const listeners: any[] = []
            const service = new FakeAgentService()
            ;(service as any).subAgents = {
                hydrate: vi.fn(),
                subscribe: (listener: any) => {
                    listeners.push(listener)
                    return () => {}
                },
                abortAllForParent: vi.fn(),
            }

            const hook = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // Initial KVStoreGet is STILL pending! Now a new subagent reaches terminal status and calls onAsyncAgentDurableRecord:
            const newEvent = {
                deliveryId: 'del-new-during-kvget',
                agentId: 'sa-new',
                agentName: 'NewWorker',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed' as const,
                triggerOrigin: 'user' as const,
                startedAt: 1000,
                completedAt: 2000,
                resultText: 'New worker finished before KVStoreGet resolved',
                contextMetrics: {
                    contextTokens: 100,
                    contextTokensSource: 'exact' as const,
                    maxContextTokens: 128000,
                    usagePercent: 0.1,
                },
            }
            const persistPromise = Promise.resolve(listeners[0].onAsyncAgentDurableRecord(newEvent))
            await new Promise((r) => setTimeout(r, 20))

            // KVStoreSet MUST NOT have been called yet while initial KVStoreGet is still pending!
            expect(kvSetCalls).toHaveLength(0)

            // Resolve initial KVStoreGet with an older persisted session's callback
            resolveInitialKvGet({
                'bot-sess-old': [
                    {
                        deliveryId: 'del-old-disk',
                        agentId: 'sa-old',
                        agentName: 'OldWorker',
                        modelId: 'bot-model',
                        parentSessionId: 'bot-sess-old',
                        status: 'completed',
                        triggerOrigin: 'user',
                        startedAt: 500,
                        completedAt: 900,
                        resultText: 'Old persisted callback must survive',
                        contextMetrics: {
                            contextTokens: 50,
                            contextTokensSource: 'exact',
                            maxContextTokens: 128000,
                            usagePercent: 0.05,
                        },
                    },
                ],
            })
            await persistPromise

            // First KVStoreSet MUST preserve BOTH bot-sess-old AND bot-sess-1!
            expect(kvSetCalls.length).toBeGreaterThanOrEqual(1)
            expect(kvSetCalls[0]['bot-sess-old']?.map((e: any) => e.deliveryId)).toContain('del-old-disk')
            expect(kvSetCalls[0]['bot-sess-1']?.map((e: any) => e.deliveryId)).toContain('del-new-during-kvget')

            // Wait for bot-sess-old hydrated callback to deliver
            await waitFor(() => expect(service.streamCalls.length).toBeGreaterThanOrEqual(1), { timeout: 2000 })
            const streamCountBeforeCancel = service.streamCalls.length

            // Now simulate explicit parent abort while slow SubagentStop hook is still running for del-new-during-kvget:
            act(() => {
                hook.result.current.stop()
            })

            // Slow SubagentStop hook finishes and invokes onAsyncAgentSettled for del-new-during-kvget:
            listeners[0].onAsyncAgentSettled(newEvent)
            await new Promise((r) => setTimeout(r, 60))

            // Explicitly cancelled callback MUST NOT re-wake bot-sess-1!
            expect(service.streamCalls.length).toBe(streamCountBeforeCancel)

            hook.unmount()
            await disposeAgentRuntime(service)
        })

        it('writes cancellation back to KVStore when parent stop() runs before initial KVStoreGet finishes, and propagates KVStoreSet failures from onAsyncAgentDurableRecord without breaking subsequent writes', async () => {
            let resolveInitialKvGet!: (value: unknown) => void
            const initialKvGetPromise = new Promise<unknown>((resolve) => {
                resolveInitialKvGet = resolve
            })
            const kvBacking = new Map<string, unknown>([
                [
                    'agent.pendingSubAgentCallbacks',
                    {
                        'bot-sess-1': [
                            {
                                deliveryId: 'del-stale-before-load',
                                agentId: 'sa-stale',
                                agentName: 'StaleWorker',
                                modelId: 'bot-model',
                                parentSessionId: 'bot-sess-1',
                                status: 'completed',
                                triggerOrigin: 'user',
                                startedAt: 100,
                                completedAt: 200,
                                resultText: 'Old callback cancelled before KVStoreGet returned',
                                contextMetrics: {
                                    contextTokens: 50,
                                    contextTokensSource: 'exact',
                                    maxContextTokens: 128000,
                                    usagePercent: 0.05,
                                },
                            },
                        ],
                    },
                ],
            ])
            let failNextKvSet = false
            setHostBridge({
                KVStoreGet: vi.fn(async () => initialKvGetPromise),
                KVStoreSet: vi.fn(async (key: string, value: unknown) => {
                    if (failNextKvSet) {
                        failNextKvSet = false
                        throw new Error('Disk write error')
                    }
                    kvBacking.set(key, value)
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionAbortRun: vi.fn(async () => {}),
            } as any)

            const listeners: any[] = []
            const service = new FakeAgentService()
            ;(service as any).subAgents = {
                hydrate: vi.fn(),
                subscribe: (listener: any) => {
                    listeners.push(listener)
                    return () => {}
                },
                abortAllForParent: vi.fn(),
            }

            const hook = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // 1. Cancel parent session BEFORE initial KVStoreGet resolves!
            act(() => {
                hook.result.current.stop()
            })

            // Now initial KVStoreGet resolves with the stale callback for bot-sess-1
            resolveInitialKvGet(kvBacking.get('agent.pendingSubAgentCallbacks'))
            await waitFor(() => {
                const persisted = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
                expect(persisted?.['bot-sess-1']).toBeUndefined()
            })

            // 2. KVStoreSet failure MUST reject the promise returned by onAsyncAgentDurableRecord,
            //    while keeping the serialization chain alive for subsequent writes!
            failNextKvSet = true
            await expect(
                listeners[0].onAsyncAgentDurableRecord({
                    deliveryId: 'del-write-fails',
                    agentId: 'sa-f1',
                    agentName: 'FailWrite',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    startedAt: 300,
                    completedAt: 400,
                    resultText: 'Should fail write',
                    contextMetrics: {
                        contextTokens: 10,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 0.01,
                    },
                }),
            ).rejects.toThrow('Disk write error')

            // Subsequent write MUST succeed and NOT contain the rolled-back failed event!
            await expect(
                listeners[0].onAsyncAgentDurableRecord({
                    deliveryId: 'del-write-succeeds',
                    agentId: 'sa-s2',
                    agentName: 'SucceedWrite',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    startedAt: 500,
                    completedAt: 600,
                    resultText: 'Should succeed write',
                    contextMetrics: {
                        contextTokens: 20,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 0.02,
                    },
                }),
            ).resolves.toBeUndefined()

            const finalKv = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
            expect(finalKv?.['bot-sess-1']?.map((e: any) => e.deliveryId)).toEqual(['del-write-succeeds'])

            hook.unmount()
            await disposeAgentRuntime(service)
        })

        it('drops stale hydrated callbacks when stop() runs while ensureSessionLoaded is pending, retries failed cancel writebacks, and isolates concurrent durable writes from cross-snapshot rollback mismatch', async () => {
            // Part A: KV loaded, ensureSessionLoaded is pending -> stop() runs -> old callback MUST NOT deliver!
            //         AND transient KVStoreSet failure on cancel MUST retry and clean disk!
            let resolveSessionLoad!: (payload: { entries: any[] }) => void
            const sessionLoadGate = new Promise<{ entries: any[] }>((resolve) => {
                resolveSessionLoad = resolve
            })
            let resolveSessionGetStarted!: () => void
            const sessionGetStarted = new Promise<void>((resolve) => {
                resolveSessionGetStarted = resolve
            })
            const kvBacking = new Map<string, unknown>([
                [
                    'agent.pendingSubAgentCallbacks',
                    {
                        'bot-sess-1': [
                            {
                                deliveryId: 'del-stop-during-load',
                                agentId: 'sa-load-race',
                                agentName: 'LoadRaceWorker',
                                modelId: 'bot-model',
                                parentSessionId: 'bot-sess-1',
                                status: 'completed',
                                triggerOrigin: 'user',
                                startedAt: 100,
                                completedAt: 200,
                                resultText: 'Must not wake stopped session',
                                contextMetrics: {
                                    contextTokens: 50,
                                    contextTokensSource: 'exact',
                                    maxContextTokens: 128000,
                                    usagePercent: 0.05,
                                },
                            },
                        ],
                    },
                ],
            ])
            let failCancelWriteOnce = true
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
                KVStoreSet: vi.fn(async (key: string, value: unknown) => {
                    if (failCancelWriteOnce) {
                        failCancelWriteOnce = false
                        throw new Error('Transient disk busy on cancel')
                    }
                    kvBacking.set(key, value)
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionGet: vi.fn(async () => {
                    resolveSessionGetStarted()
                    return sessionLoadGate
                }),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionAbortRun: vi.fn(async () => {}),
            } as any)

            const listeners: any[] = []
            const service = new FakeAgentService()
            ;(service as any).subAgents = {
                hydrate: vi.fn(),
                subscribe: (listener: any) => {
                    listeners.push(listener)
                    return () => {}
                },
                abortAllForParent: vi.fn(),
            }

            const hook = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // Wait deterministically until ensureSessionLoaded() reaches SessionGet
            await sessionGetStarted
            // User stops parent session while ensureSessionLoaded is STILL pending
            act(() => {
                hook.result.current.stop()
            })
            // Now ensureSessionLoaded resolves
            resolveSessionLoad({ entries: [] })
            await new Promise((r) => setTimeout(r, 60))

            // Stale hydrated callback MUST NOT have woken bot-sess-1!
            expect(service.streamCalls).toHaveLength(0)

            // Retry timer MUST eventually succeed in clearing bot-sess-1 from KVStore!
            await waitFor(
                () => {
                    const persisted = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
                    expect(persisted?.['bot-sess-1']).toBeUndefined()
                },
                { timeout: 1500 },
            )

            // Part B: Concurrent onAsyncAgentDurableRecord(A) + (B): A succeeds, B fails ->
            //         A's disk snapshot MUST contain ONLY A (never B), keeping memory & disk 100% consistent!
            let setCallIndex = 0
            const snapshotsWritten: Array<Record<string, any[]>> = []
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
                KVStoreSet: vi.fn(async (key: string, value: unknown) => {
                    setCallIndex += 1
                    if (setCallIndex === 2) {
                        throw new Error('Write B failed')
                    }
                    kvBacking.set(key, value)
                    if (key === 'agent.pendingSubAgentCallbacks' && value && typeof value === 'object') {
                        snapshotsWritten.push(JSON.parse(JSON.stringify(value)))
                    }
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionAbortRun: vi.fn(async () => {}),
            } as any)

            const pA = listeners[0].onAsyncAgentDurableRecord({
                deliveryId: 'del-conc-A',
                agentId: 'sa-A',
                agentName: 'WorkerA',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 1000,
                completedAt: 1100,
                resultText: 'Result A',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })
            const pB = listeners[0].onAsyncAgentDurableRecord({
                deliveryId: 'del-conc-B',
                agentId: 'sa-B',
                agentName: 'WorkerB',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 1001,
                completedAt: 1101,
                resultText: 'Result B',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })

            await expect(pA).resolves.toBeUndefined()
            await expect(pB).rejects.toThrow('Write B failed')

            // Disk snapshot written by A (and any rollback compensation) MUST contain ONLY del-conc-A (never del-conc-B!)
            expect(snapshotsWritten.length).toBeGreaterThanOrEqual(1)
            expect(snapshotsWritten[0]['bot-sess-1']?.map((e: any) => e.deliveryId)).toEqual(['del-conc-A'])
            const finalConcKv = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
            expect(finalConcKv?.['bot-sess-1']?.map((e: any) => e.deliveryId)).toEqual(['del-conc-A'])

            hook.unmount()
            await disposeAgentRuntime(service)
        })

        it('force-removes initial prompt on hook rejection, drops recovery callbacks stopped during KV write, flushes dirty revoke on dispose, and rolls back KVStore when KVStoreSave fails', async () => {
            const kvBacking = new Map<string, unknown>()
            let releaseRecoverWrite!: () => void
            const recoverWriteGate = new Promise<void>((resolve) => {
                releaseRecoverWrite = resolve
            })
            let resolveRecoverWriteStarted!: () => void
            const recoverWriteStarted = new Promise<void>((resolve) => {
                resolveRecoverWriteStarted = resolve
            })
            let mode: 'block-recover' | 'fail-save' | 'fail-once-then-succeed' | 'normal' = 'block-recover'
            let failedOnce = false

            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
                KVStoreSet: vi.fn(async (key: string, value: unknown) => {
                    if (mode === 'block-recover') {
                        resolveRecoverWriteStarted()
                        await recoverWriteGate
                    } else if (mode === 'fail-once-then-succeed' && !failedOnce) {
                        failedOnce = true
                        throw new Error('Transient revoke write error')
                    }
                    kvBacking.set(key, JSON.parse(JSON.stringify(value)))
                }),
                KVStoreSave: vi.fn(async () => {
                    if (mode === 'fail-save') {
                        mode = 'normal'
                        throw new Error('Disk sync failed after KVStoreSet')
                    }
                }),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionAbortRun: vi.fn(async () => {}),
            } as any)

            const listeners: any[] = []
            const service = new FakeAgentService()
            ;(service as any).subAgents = {
                hydrate: vi.fn(),
                subscribe: (listener: any) => {
                    listeners.push(listener)
                    return () => {}
                },
                abortAllForParent: vi.fn(),
            }

            const hook = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // 1. onUserEntryRemoved with { force: true } MUST actually delete an initial UserEntry (no pendingStatus)
            useMessageStore.getState().appendEntry({
                id: 'u-initial-blocked',
                sessionId: 'child-blocked-1',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Forbidden prompt' }],
            })
            expect(useMessageStore.getState().getEntries('child-blocked-1')).toHaveLength(1)
            listeners[0].onUserEntryRemoved('child-blocked-1', 'u-initial-blocked', { force: true })
            expect(useMessageStore.getState().getEntries('child-blocked-1')).toHaveLength(0)

            // 2. stop() while recoverAsyncSubAgentCallback is awaiting KVStoreSet MUST NOT wake parent
            const recoverPromise = recoverAsyncSubAgentCallback({
                deliveryId: 'sa-turn:sa-rec-stop:a-1',
                agentId: 'sa-rec-stop',
                agentName: 'RecoverStopWorker',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 100,
                completedAt: 200,
                resultText: 'Should be dropped on stop',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })
            await recoverWriteStarted
            act(() => {
                hook.result.current.stop()
            })
            mode = 'normal'
            releaseRecoverWrite()
            await expect(recoverPromise).resolves.toBe('cancelled')
            await new Promise((r) => setTimeout(r, 40))
            expect(service.streamCalls).toHaveLength(0)

            // 3. KVStoreSet mutates store then KVStoreSave throws -> rollback MUST restore KVStore too!
            mode = 'fail-save'
            await expect(
                listeners[0].onAsyncAgentDurableRecord({
                    deliveryId: 'sa-turn:sa-save-fail:a-1',
                    agentId: 'sa-save-fail',
                    agentName: 'SaveFailWorker',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    startedAt: 300,
                    completedAt: 400,
                    resultText: 'Must be rolled back from KVStore too',
                    contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
                }),
            ).rejects.toThrow('Disk sync failed after KVStoreSet')
            const afterRollback = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
            expect(afterRollback?.['bot-sess-1'] ?? []).toEqual([])

            // 4. Revoke write fails once, then disposeAgentRuntime() runs BEFORE retry timer fires ->
            //    disposeAgentRuntime MUST flush the cleaned revoke snapshot to KVStore!
            mode = 'normal'
            await listeners[0].onAsyncAgentDurableRecord({
                deliveryId: 'sa-turn:sa-disp-revoke:a-1',
                agentId: 'sa-disp-revoke',
                agentName: 'DisposeRevokeWorker',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 500,
                completedAt: 600,
                resultText: 'Revoke before dispose',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })
            expect((kvBacking.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-1']).toHaveLength(1)

            mode = 'fail-once-then-succeed'
            listeners[0].onAsyncAgentDurableCancel({
                deliveryId: 'sa-turn:sa-disp-revoke:a-1',
                agentId: 'sa-disp-revoke',
                agentName: 'DisposeRevokeWorker',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 500,
                completedAt: 600,
                resultText: 'Revoke before dispose',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })
            // Immediately dispose BEFORE the 250ms retry backoff timer fires!
            hook.unmount()
            await disposeAgentRuntime(service)

            const afterDispose = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
            expect(afterDispose?.['bot-sess-1']).toBeUndefined()
        })

        it('handles pre-check stop epoch, preserves persisted recovery callback on normal dispose, tracks versioned revoke flush across concurrent writes, and compensates backend-RAM-mutating KVStoreSet errors', async () => {
            // Part A: stop() happens during pre-check (before recoverAsyncSubAgentCallback) -> expectedSessionEpoch drops it!
            // Part B: disposeAgentRuntime() during recoverAsyncSubAgentCallback (NO stop) -> keeps persisted callback in KVStore!
            // Part C: backend RAM mutates inside KVStoreSet before throwing -> compensation restores backend RAM!
            // Part D: write B finishes while later revoke of A fails once -> dispose flushes [B] without A!
            const kvBacking = new Map<string, unknown>()
            let releaseDisposeRecover!: () => void
            const disposeRecoverGate = new Promise<void>((resolve) => {
                releaseDisposeRecover = resolve
            })
            let resolveDisposeRecoverStarted!: () => void
            const disposeRecoverStarted = new Promise<void>((resolve) => {
                resolveDisposeRecoverStarted = resolve
            })
            let releaseWriteB!: () => void
            const writeBGate = new Promise<void>((resolve) => {
                releaseWriteB = resolve
            })
            let resolveWriteBStarted!: () => void
            const writeBStarted = new Promise<void>((resolve) => {
                resolveWriteBStarted = resolve
            })

            let phase: 'normal' | 'mutate-then-throw' | 'block-b-then-fail-revoke' | 'block-dispose-recover' = 'normal'
            let failedRevokeOnce = false

            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
                KVStoreSet: vi.fn(async (key: string, value: unknown) => {
                    if (phase === 'mutate-then-throw') {
                        // Mirror real kvStoreService: mutates backend RAM before disk save fails!
                        kvBacking.set(key, JSON.parse(JSON.stringify(value)))
                        phase = 'normal'
                        throw new Error('Disk flush failed after RAM update')
                    }
                    if (phase === 'block-b-then-fail-revoke') {
                        const list = (value as Record<string, any[]>)?.['bot-sess-1'] ?? []
                        if (list.some((e) => e.deliveryId === 'del-ver-B') && list.some((e) => e.deliveryId === 'del-ver-A')) {
                            resolveWriteBStarted()
                            await writeBGate
                            kvBacking.set(key, JSON.parse(JSON.stringify(value)))
                            return
                        }
                        if (!failedRevokeOnce) {
                            failedRevokeOnce = true
                            throw new Error('Transient failure writing revoke of A')
                        }
                    }
                    if (phase === 'block-dispose-recover') {
                        resolveDisposeRecoverStarted()
                        await disposeRecoverGate
                    }
                    kvBacking.set(key, JSON.parse(JSON.stringify(value)))
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionBroadcastStreamEvent: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionAbortRun: vi.fn(async () => {}),
            } as any)

            const listeners: any[] = []
            const service = new FakeAgentService()
            ;(service as any).subAgents = {
                hydrate: vi.fn(),
                subscribe: (listener: any) => {
                    listeners.push(listener)
                    return () => {}
                },
                abortAllForParent: vi.fn(),
            }

            const hook = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service),
            })

            // Part A: Capture epoch before pre-check, stop() runs during pre-check, then recoverAsyncSubAgentCallback runs
            const epochAtScanStart = getSubAgentCallbackSessionEpoch('bot-sess-1')
            act(() => {
                hook.result.current.stop()
            })
            await expect(
                recoverAsyncSubAgentCallback(
                    {
                        deliveryId: 'sa-turn:sa-precheck-stop:a-1',
                        agentId: 'sa-precheck-stop',
                        agentName: 'PreCheckStopWorker',
                        modelId: 'bot-model',
                        parentSessionId: 'bot-sess-1',
                        status: 'completed',
                        triggerOrigin: 'user',
                        startedAt: 100,
                        completedAt: 200,
                        resultText: 'Must not wake stopped parent',
                        contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
                    },
                    { expectedSessionEpoch: epochAtScanStart },
                ),
            ).resolves.toBe('cancelled')
            await new Promise((r) => setTimeout(r, 30))
            expect(service.streamCalls).toHaveLength(0)

            // Part C: KVStoreSet mutates backend RAM before throwing -> rollback compensation restores backend RAM!
            phase = 'mutate-then-throw'
            await expect(
                listeners[0].onAsyncAgentDurableRecord({
                    deliveryId: 'del-ram-leak',
                    agentId: 'sa-ram',
                    agentName: 'RamWorker',
                    modelId: 'bot-model',
                    parentSessionId: 'bot-sess-1',
                    status: 'completed',
                    triggerOrigin: 'user',
                    startedAt: 200,
                    completedAt: 300,
                    resultText: 'Must not leak in backend RAM',
                    contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
                }),
            ).rejects.toThrow('Disk flush failed after RAM update')
            expect(((kvBacking.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-1'] ?? [])).toEqual([])

            // Part D: Write A succeeds; write B starts (in-flight); revoke A runs & fails once;
            //         write B finishes (must NOT clear A's newer mutation version!); dispose flushes [B]!
            phase = 'normal'
            await listeners[0].onAsyncAgentDurableRecord({
                deliveryId: 'del-ver-A',
                agentId: 'sa-vA',
                agentName: 'VerA',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 300,
                completedAt: 310,
                resultText: 'A',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })
            phase = 'block-b-then-fail-revoke'
            const pWriteB = listeners[0].onAsyncAgentDurableRecord({
                deliveryId: 'del-ver-B',
                agentId: 'sa-vB',
                agentName: 'VerB',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 320,
                completedAt: 330,
                resultText: 'B',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })
            await writeBStarted
            // Revoke A while B's write is in-flight!
            listeners[0].onAsyncAgentDurableCancel({
                deliveryId: 'del-ver-A',
                agentId: 'sa-vA',
                agentName: 'VerA',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 300,
                completedAt: 310,
                resultText: 'A',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })
            releaseWriteB()
            await pWriteB
            // Immediately dispose BEFORE backoff retry fires -> version check MUST flush [del-ver-B] without del-ver-A!
            hook.unmount()
            await disposeAgentRuntime(service)
            expect(
                ((kvBacking.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-1'] ?? []).map((e: any) => e.deliveryId),
            ).toEqual(['del-ver-B'])

            // Part B: Normal dispose during recoverAsyncSubAgentCallback (NO stop) preserves callback in KVStore!
            const service2 = new FakeAgentService()
            ;(service2 as any).subAgents = {
                hydrate: vi.fn(),
                subscribe: () => () => {},
                abortAllForParent: vi.fn(),
            }
            phase = 'normal'
            const hook2 = renderHook(() => useAgentStream('bot-sess-1'), {
                wrapper: wrapWithService(service2),
            })
            await new Promise((r) => setTimeout(r, 20))
            phase = 'block-dispose-recover'
            const recPromise = recoverAsyncSubAgentCallback({
                deliveryId: 'sa-turn:sa-disp-keep:a-1',
                agentId: 'sa-disp-keep',
                agentName: 'KeepOnDisposeWorker',
                modelId: 'bot-model',
                parentSessionId: 'bot-sess-1',
                status: 'completed',
                triggerOrigin: 'user',
                startedAt: 400,
                completedAt: 410,
                resultText: 'Must survive normal runtime dispose',
                contextMetrics: { contextTokens: 10, contextTokensSource: 'exact', maxContextTokens: 128000, usagePercent: 0.01 },
            })
            await disposeRecoverStarted
            hook2.unmount()
            const disposeP = disposeAgentRuntime(service2)
            phase = 'normal'
            releaseDisposeRecover()
            await expect(recPromise).resolves.toBe('recovered')
            await disposeP
            const afterNormalDispose = (kvBacking.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-1'] ?? []
            expect(afterNormalDispose.some((e: any) => e.deliveryId === 'sa-turn:sa-disp-keep:a-1')).toBe(true)
        })

        it('retains staged KV callbacks and retries without duplicate delivery when initial parent SessionGet fails during hydration', async () => {
            const service = new FakeAgentService()
            useSessionStore.setState({
                sessions: [
                    {
                        id: 'bot-sess-strict-hyd',
                        botId: 'bot-sh',
                        title: 'Strict Hydrate',
                        pinned: false,
                        createdAt: 1,
                        updatedAt: 1,
                    },
                ],
                currentSessionId: 'bot-sess-strict-hyd',
            })

            const kvBacking = new Map<string, unknown>([
                [
                    'agent.pendingSubAgentCallbacks',
                    {
                        'bot-sess-strict-hyd': [
                            {
                                deliveryId: 'sa-turn:sa-sh-1:a-1',
                                parentSessionId: 'bot-sess-strict-hyd',
                                agentId: 'sa-sh-1',
                                agentName: 'StrictWorker',
                                modelId: 'gpt-6.2-sol',
                                status: 'completed',
                                resultText: 'Already delivered answer',
                                startedAt: 100,
                                completedAt: 110,
                                triggerOrigin: 'user',
                                contextMetrics: {
                                    contextTokens: 10,
                                    contextTokensSource: 'exact',
                                    maxContextTokens: 128000,
                                    usagePercent: 0.01,
                                },
                            },
                        ],
                    },
                ],
            ])
            let sessionGetCalls = 0
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
                KVStoreSet: vi.fn(async (key: string, val: unknown) => {
                    kvBacking.set(key, JSON.parse(JSON.stringify(val)))
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionGet: vi.fn(async (sid: string) => {
                    if (sid === 'bot-sess-strict-hyd') {
                        sessionGetCalls += 1
                        if (sessionGetCalls === 1) {
                            throw new Error('Transient SQLite busy on startup')
                        }
                        return {
                            entries: [
                                {
                                    id: 'u-already-delivered',
                                    sessionId: 'bot-sess-strict-hyd',
                                    createdAt: 120,
                                    kind: 'user',
                                    visibility: 'internal',
                                    runTrigger: 'subagent-callback',
                                    subagentCallbackDeliveryIds: ['sa-turn:sa-sh-1:a-1'],
                                    content: [{ type: 'text', text: '[Subagent Completed]' }],
                                },
                            ],
                        }
                    }
                    return null
                }),
            } as any)

            const hook = renderHook(() => useAgentStream('bot-sess-strict-hyd'), {
                wrapper: wrapWithService(service),
            })
            await new Promise((r) => setTimeout(r, 80))
            // After initial SessionGet failure: MUST NOT launch a duplicate Bot turn and MUST retain KV entry!
            expect(sessionGetCalls).toBeGreaterThanOrEqual(1)
            expect(service.streamCalls).toHaveLength(0)
            const retainedAfterFail =
                (kvBacking.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-strict-hyd'] ?? []
            expect(retainedAfterFail).toHaveLength(1)

            // Wait for backoff retry to succeed -> sees already-delivered entry -> 0 duplicate turns & KV cleaned!
            await new Promise((r) => setTimeout(r, 420))
            expect(sessionGetCalls).toBeGreaterThanOrEqual(2)
            expect(service.streamCalls).toHaveLength(0)
            const afterRetry =
                (kvBacking.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-strict-hyd'] ?? []
            expect(afterRetry).toHaveLength(0)

            hook.unmount()
            await disposeAgentRuntime(service)
        })

        it('automatically retries hydration after initial KVStoreGet failure, rolls back non-runtime KV RAM on delete+save failure, and honors allowedSubAgentIds on resumeSession', async () => {
            // Part A: Initial KVStoreGet fails -> auto-retries on SAME mount without external trigger
            const service = new FakeAgentService()
            useSessionStore.setState({
                sessions: [
                    {
                        id: 'bot-sess-kvget-retry',
                        botId: 'bot-kgr',
                        title: 'KVGet Retry',
                        pinned: false,
                        createdAt: 1,
                        updatedAt: 1,
                    },
                ],
                currentSessionId: 'bot-sess-kvget-retry',
            })
            let kvGetCalls = 0
            const kvBacking = new Map<string, unknown>([
                [
                    'agent.pendingSubAgentCallbacks',
                    {
                        'bot-sess-kvget-retry': [
                            {
                                deliveryId: 'sa-turn:sa-kgr-1:a-1',
                                parentSessionId: 'bot-sess-kvget-retry',
                                agentId: 'sa-kgr-1',
                                agentName: 'KgrWorker',
                                modelId: 'gpt-6.2-sol',
                                status: 'completed',
                                resultText: 'Recovered after KVGet retry',
                                startedAt: 100,
                                completedAt: 110,
                                triggerOrigin: 'user',
                                contextMetrics: {
                                    contextTokens: 10,
                                    contextTokensSource: 'exact',
                                    maxContextTokens: 128000,
                                    usagePercent: 0.01,
                                },
                            },
                        ],
                    },
                ],
            ])
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => {
                    kvGetCalls += 1
                    if (kvGetCalls === 1) {
                        throw new Error('Initial KVStoreGet transient error')
                    }
                    return kvBacking.get(key)
                }),
                KVStoreSet: vi.fn(async (key: string, val: unknown) => {
                    kvBacking.set(key, JSON.parse(JSON.stringify(val)))
                }),
                KVStoreSave: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionGet: vi.fn(async () => ({
                    entries: [
                        {
                            id: 'u-kgr-delivered',
                            sessionId: 'bot-sess-kvget-retry',
                            createdAt: 120,
                            kind: 'user',
                            visibility: 'internal',
                            runTrigger: 'subagent-callback',
                            subagentCallbackDeliveryIds: ['sa-turn:sa-kgr-1:a-1'],
                            content: [{ type: 'text', text: '[Subagent Completed]' }],
                        },
                    ],
                })),
            } as any)

            const hook = renderHook(() => useAgentStream('bot-sess-kvget-retry'), {
                wrapper: wrapWithService(service),
            })
            await new Promise((r) => setTimeout(r, 420))
            expect(kvGetCalls).toBeGreaterThanOrEqual(2)
            expect(
                ((kvBacking.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-kvget-retry'] ?? []),
            ).toHaveLength(0)

            // Part B: resumeSession respects allowedSubAgentIds and skips already-completed running child
            const resumedIds: string[] = []
            ;(service as any).subAgents = {
                isLive: () => false,
                list: () => [],
                hydrate: vi.fn(),
                subscribe: () => () => {},
                abortAllForParent: vi.fn(),
                resumeSubAgent: vi.fn(async (id: string) => {
                    resumedIds.push(id)
                    return { content: [{ type: 'text', text: 'ok' }], isError: false }
                }),
            }
            useSubAgentStore.setState({
                agents: [
                    {
                        id: 'sa-allow-A',
                        name: 'AllowA',
                        color: '#fff',
                        icon: 'sparkle',
                        parentSessionId: 'bot-sess-kvget-retry',
                        sessionId: 'sa-allow-A',
                        modelId: 'gpt-6.2-sol',
                        status: 'running',
                        executionMode: 'async',
                        createdAt: 100,
                        updatedAt: 101,
                    },
                    {
                        id: 'sa-skip-B',
                        name: 'SkipB',
                        color: '#fff',
                        icon: 'sparkle',
                        parentSessionId: 'bot-sess-kvget-retry',
                        sessionId: 'sa-skip-B',
                        modelId: 'gpt-6.2-sol',
                        status: 'running',
                        executionMode: 'async',
                        createdAt: 100,
                        updatedAt: 101,
                    },
                ],
            })
            useMessageStore.getState().replaceSessionEntries('sa-allow-A', [
                {
                    id: 'u-allow-a',
                    sessionId: 'sa-allow-A',
                    createdAt: 101,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Still unfinished' }],
                },
            ])
            useMessageStore.getState().replaceSessionEntries('sa-skip-B', [
                {
                    id: 'u-skip-b',
                    sessionId: 'sa-skip-B',
                    createdAt: 101,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Already done' }],
                },
                {
                    id: 'a-skip-b',
                    sessionId: 'sa-skip-B',
                    createdAt: 102,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'Done!' }],
                },
            ])
            await act(async () => {
                await hook.result.current.resumeSession('bot-sess-kvget-retry', {
                    allowedSubAgentIds: ['sa-allow-A'],
                })
            })
            expect(resumedIds).toEqual(['sa-allow-A'])

            hook.unmount()
            await disposeAgentRuntime(service)

            // Part C: Non-runtime recoverAsyncSubAgentCallback rolls back KV RAM when subagent is
            //         deleted and KVStoreSave throws!
            let valid = true
            let failFirstSave = true
            const fallbackKv = new Map<string, unknown>()
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => fallbackKv.get(key)),
                KVStoreSet: vi.fn(async (key: string, val: unknown) => {
                    fallbackKv.set(key, JSON.parse(JSON.stringify(val)))
                }),
                KVStoreSave: vi.fn(async () => {
                    if (failFirstSave) {
                        failFirstSave = false
                        valid = false
                        throw new Error('Disk flush error after RAM mutation')
                    }
                }),
            } as any)
            const nonRtOutcome = await recoverAsyncSubAgentCallback(
                {
                    deliveryId: 'sa-turn:sa-nonrt-del:a-1',
                    parentSessionId: 'bot-sess-nonrt',
                    agentId: 'sa-nonrt-del',
                    agentName: 'NonRtWorker',
                    modelId: 'gpt-6.2-sol',
                    status: 'completed',
                    resultText: 'Should be rolled back',
                    startedAt: 100,
                    completedAt: 110,
                    triggerOrigin: 'user',
                    contextMetrics: {
                        contextTokens: 10,
                        contextTokensSource: 'exact',
                        maxContextTokens: 128000,
                        usagePercent: 0.01,
                    },
                },
                { isStillValid: () => valid },
            )
            expect(nonRtOutcome).toBe('cancelled')
            expect(
                ((fallbackKv.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-nonrt'] ?? []),
            ).toHaveLength(0)

            // Part D: Stale non-runtime KV rollback retry timer MUST NOT delete a later valid write
            //         for the same delivery key!
            let failSaveCount = 2 // fails initial save + fails immediate rollback -> schedules retry timer
            let validD = true
            const fallbackKvD = new Map<string, unknown>()
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => fallbackKvD.get(key)),
                KVStoreSet: vi.fn(async (key: string, val: unknown) => {
                    fallbackKvD.set(key, JSON.parse(JSON.stringify(val)))
                }),
                KVStoreSave: vi.fn(async () => {
                    if (failSaveCount > 0) {
                        failSaveCount -= 1
                        validD = false
                        throw new Error('Disk flush error')
                    }
                }),
            } as any)
            const sharedEv = {
                deliveryId: 'sa-turn:sa-stale-rb:a-1',
                parentSessionId: 'bot-sess-stale-rb',
                agentId: 'sa-stale-rb',
                agentName: 'StaleRbWorker',
                modelId: 'gpt-6.2-sol',
                status: 'completed' as const,
                resultText: 'Valid callback',
                startedAt: 100,
                completedAt: 110,
                triggerOrigin: 'user' as const,
                contextMetrics: {
                    contextTokens: 10,
                    contextTokensSource: 'exact' as const,
                    maxContextTokens: 128000,
                    usagePercent: 0.01,
                },
            }
            const firstOutcome = await recoverAsyncSubAgentCallback(sharedEv, {
                isStillValid: () => validD,
            })
            expect(firstOutcome).toBe('cancelled')
            // Now a later valid recovery writes the same delivery key while the old rollback timer is pending
            const secondOutcome = await recoverAsyncSubAgentCallback(sharedEv, {
                isStillValid: () => true,
            })
            expect(secondOutcome).toBe('recovered')
            // Second valid recovery MUST also have flushed KVStoreSave() (since first save failed leaving RAM dirty)
            expect(failSaveCount).toBe(0)
            // Wait past the first retry delay (250ms) and verify the valid callback is STILL in KVStore!
            await new Promise((r) => setTimeout(r, 320))
            expect(
                ((fallbackKvD.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-stale-rb'] ?? []),
            ).toHaveLength(1)

            // Part D2: Non-runtime rollback retry still revokes from a newly mounted live runtime AND KVStore!
            let failSaveD2 = 2
            let validD2 = true
            let saveCallsD2 = 0
            const fallbackKvD2 = new Map<string, unknown>()
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => fallbackKvD2.get(key)),
                KVStoreSet: vi.fn(async (key: string, val: unknown) => {
                    fallbackKvD2.set(key, JSON.parse(JSON.stringify(val)))
                }),
                KVStoreSave: vi.fn(async () => {
                    saveCallsD2 += 1
                    if (failSaveD2 > 0) {
                        failSaveD2 -= 1
                        validD2 = false
                        throw new Error('Disk flush error D2')
                    }
                }),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionGet: vi.fn(async () => ({ entries: [] })),
            } as any)
            const evD2 = {
                ...sharedEv,
                deliveryId: 'sa-turn:sa-rb-mount:a-1',
                parentSessionId: 'bot-sess-rb-mount',
                agentId: 'sa-rb-mount',
            }
            const d2Outcome = await recoverAsyncSubAgentCallback(evD2, {
                isStillValid: () => validD2,
            })
            expect(d2Outcome).toBe('cancelled')
            // Mount a live runtime BEFORE the scheduled rollback retry timer fires!
            const serviceD2 = new FakeAgentService()
            useSessionStore.setState({
                sessions: [
                    {
                        id: 'bot-sess-rb-mount',
                        botId: 'bot-rbm',
                        title: 'RB Mount',
                        pinned: false,
                        createdAt: 1,
                        updatedAt: 1,
                    },
                ],
                currentSessionId: 'bot-sess-rb-mount',
            })
            const hookD2 = renderHook(() => useAgentStream('bot-sess-rb-mount'), {
                wrapper: wrapWithService(serviceD2),
            })
            await new Promise((r) => setTimeout(r, 350))
            // Invalidated callback MUST be revoked from KVStore and NOT delivered to the Bot!
            expect(
                ((fallbackKvD2.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-rb-mount'] ?? []),
            ).toHaveLength(0)
            expect(saveCallsD2).toBeGreaterThanOrEqual(3)
            expect(serviceD2.streamCalls).toHaveLength(0)
            hookD2.unmount()
            await disposeAgentRuntime(serviceD2)

            // Part D3: Non-runtime business-cancelled write whose rollback fails BEFORE deleting KV key
            //          MUST be stripped when a new live runtime mounts and hydrates!
            let validD3 = true
            let kvSetCountD3 = 0
            const fallbackKvD3 = new Map<string, unknown>()
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => fallbackKvD3.get(key)),
                KVStoreSet: vi.fn(async (key: string, val: unknown) => {
                    kvSetCountD3 += 1
                    if (kvSetCountD3 === 2) {
                        // Fail rollback BEFORE mutating KV RAM so orphan key stays in RAM!
                        throw new Error('Rollback KVStoreSet failed before delete')
                    }
                    fallbackKvD3.set(key, JSON.parse(JSON.stringify(val)))
                }),
                KVStoreSave: vi.fn(async () => {
                    if (kvSetCountD3 === 1) {
                        validD3 = false
                        throw new Error('Save failed after initial set')
                    }
                }),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionGet: vi.fn(async () => ({ entries: [] })),
            } as any)
            const evD3 = {
                ...sharedEv,
                deliveryId: 'sa-turn:sa-orphan-pre-del:a-1',
                parentSessionId: 'bot-sess-orphan-d3',
                agentId: 'sa-orphan-pre-del',
            }
            expect(await recoverAsyncSubAgentCallback(evD3, { isStillValid: () => validD3 })).toBe('cancelled')
            // Orphan key is STILL in KV RAM!
            expect(
                ((fallbackKvD3.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-orphan-d3'] ?? []),
            ).toHaveLength(1)
            const serviceD3 = new FakeAgentService()
            useSessionStore.setState({
                sessions: [
                    {
                        id: 'bot-sess-orphan-d3',
                        botId: 'bot-d3',
                        title: 'Orphan D3',
                        pinned: false,
                        createdAt: 1,
                        updatedAt: 1,
                    },
                ],
                currentSessionId: 'bot-sess-orphan-d3',
            })
            const hookD3 = renderHook(() => useAgentStream('bot-sess-orphan-d3'), {
                wrapper: wrapWithService(serviceD3),
            })
            await new Promise((r) => setTimeout(r, 350))
            // Live runtime MUST NOT deliver the invalidated orphan callback and MUST clean KVStore!
            expect(serviceD3.streamCalls).toHaveLength(0)
            expect(
                ((fallbackKvD3.get('agent.pendingSubAgentCallbacks') as any)?.['bot-sess-orphan-d3'] ?? []),
            ).toHaveLength(0)
            hookD3.unmount()
            await disposeAgentRuntime(serviceD3)

            // Part D4: Non-runtime transient KVStoreSave failure (isStillValid=true) rollback while
            //          live runtime mounts MUST NOT poison cancelledSubAgentCallbackKeys so later
            //          recovery on the SAME live runtime succeeds!
            let failSaveD4 = 1
            const fallbackKvD4 = new Map<string, unknown>()
            let releaseTransientSave!: () => void
            const transientSaveGate = new Promise<void>((r) => {
                releaseTransientSave = r
            })
            let resolveTransientSaveStarted!: () => void
            const transientSaveStarted = new Promise<void>((r) => {
                resolveTransientSaveStarted = r
            })
            setHostBridge({
                KVStoreGet: vi.fn(async (key: string) => fallbackKvD4.get(key)),
                KVStoreSet: vi.fn(async (key: string, val: unknown) => {
                    fallbackKvD4.set(key, JSON.parse(JSON.stringify(val)))
                }),
                KVStoreSave: vi.fn(async () => {
                    if (failSaveD4 > 0) {
                        failSaveD4 -= 1
                        resolveTransientSaveStarted()
                        await transientSaveGate
                        throw new Error('Transient disk flush failure')
                    }
                }),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionGet: vi.fn(async () => ({ entries: [] })),
            } as any)
            const evD4 = {
                ...sharedEv,
                deliveryId: 'sa-turn:sa-trans-d4:a-1',
                parentSessionId: 'bot-sess-trans-d4',
                agentId: 'sa-trans-d4',
            }
            const firstD4P = recoverAsyncSubAgentCallback(evD4, { isStillValid: () => true })
            await transientSaveStarted
            // Mount live runtime BEFORE transient failure rollback runs!
            const serviceD4 = new FakeAgentService()
            useSessionStore.setState({
                sessions: [
                    {
                        id: 'bot-sess-trans-d4',
                        botId: 'bot-d4',
                        title: 'Trans D4',
                        pinned: false,
                        createdAt: 1,
                        updatedAt: 1,
                    },
                ],
                currentSessionId: 'bot-sess-trans-d4',
            })
            const hookD4 = renderHook(() => useAgentStream('bot-sess-trans-d4'), {
                wrapper: wrapWithService(serviceD4),
            })
            releaseTransientSave()
            expect(await firstD4P).toBe('failed')
            // Now storage has recovered -> retrying recovery on the SAME live runtime MUST return 'recovered'!
            expect(await recoverAsyncSubAgentCallback(evD4, { isStillValid: () => true })).toBe('recovered')
            hookD4.unmount()
            await disposeAgentRuntime(serviceD4)

            // Part E: Subagent-only resumeSession re-checks latest subagent status after async
            //         preflight and skips subagents stopped while preflight was in flight!
            const resumedOnlyIds: string[] = []
            let releasePreflight!: () => void
            const preflightGate = new Promise<void>((r) => {
                releasePreflight = r
            })
            let resolvePreflightStarted!: () => void
            const preflightStarted = new Promise<void>((r) => {
                resolvePreflightStarted = r
            })
            const serviceE = new FakeAgentService()
            serviceE.prepare = vi.fn(async () => {
                resolvePreflightStarted()
                await preflightGate
                return {
                    ok: true,
                    prepared: {
                        snapshot: { release: vi.fn() },
                        skills: [],
                        prompts: [],
                        diagnostics: [],
                    },
                } as any
            })
            ;(serviceE as any).subAgents = {
                isLive: vi.fn(() => false),
                list: () => [],
                hydrate: vi.fn(),
                subscribe: () => () => {},
                abortAllForParent: vi.fn(),
                removeAgentsForParent: vi.fn(),
                resumeSubAgent: vi.fn(async (id: string) => {
                    resumedOnlyIds.push(id)
                    return { content: [{ type: 'text', text: 'ok' }] }
                }),
            }
            useSessionStore.setState({
                sessions: [
                    {
                        id: 'sess-subonly-recheck',
                        title: 'SubOnly Recheck',
                        pinned: false,
                        createdAt: 1,
                        updatedAt: 1,
                        modelId: 'gpt-6.2-sol',
                    },
                ],
                currentSessionId: 'sess-subonly-recheck',
            })
            useMessageStore.getState().replaceSessionEntries('sess-subonly-recheck', [
                {
                    id: 'u-p-done',
                    sessionId: 'sess-subonly-recheck',
                    createdAt: 100,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Go' }],
                },
                {
                    id: 'a-p-done',
                    sessionId: 'sess-subonly-recheck',
                    createdAt: 101,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'Parent done' }],
                },
            ])
            useSubAgentStore.setState({
                agents: [
                    {
                        id: 'sa-stop-mid-preflight',
                        name: 'StopMidPreflight',
                        color: '#fff',
                        icon: 'sparkle',
                        parentSessionId: 'sess-subonly-recheck',
                        sessionId: 'sa-stop-mid-preflight',
                        modelId: 'gpt-6.2-sol',
                        status: 'running',
                        executionMode: 'async',
                        createdAt: 100,
                        updatedAt: 101,
                    },
                ],
            })
            useMessageStore.getState().replaceSessionEntries('sa-stop-mid-preflight', [
                {
                    id: 'u-sa-smp',
                    sessionId: 'sa-stop-mid-preflight',
                    createdAt: 101,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Work' }],
                },
            ])
            setHostBridge({
                KVStoreGet: vi.fn(async () => ({})),
                KVStoreSet: vi.fn(async () => {}),
                KVStoreSave: vi.fn(async () => {}),
                SessionBroadcastRunStatus: vi.fn(async () => {}),
                SessionGet: vi.fn(async (sid: string) => ({
                    entries: useMessageStore.getState().getEntries(sid),
                })),
            } as any)
            const hookE = renderHook(() => useAgentStream('sess-subonly-recheck'), {
                wrapper: wrapWithService(serviceE),
            })
            let resumeOnlyPromise!: Promise<string | null>
            await act(async () => {
                resumeOnlyPromise = hookE.result.current.resumeSession('sess-subonly-recheck')
            })
            await preflightStarted
            // User explicitly stops the subagent while preflight is still running
            useSubAgentStore.setState({
                agents: useSubAgentStore.getState().agents.map((a) =>
                    a.id === 'sa-stop-mid-preflight' ? { ...a, status: 'aborted' } : a,
                ),
            })
            releasePreflight()
            await act(async () => {
                await resumeOnlyPromise
            })
            expect(resumedOnlyIds).toEqual([])
            hookE.unmount()
            await disposeAgentRuntime(serviceE)
        })
    })

    it('applies read-only Bot BeforeSessionRun policy (including independent subagentRoles and customSystemPrompt) during desktop and delegated /compact', async () => {
        const botCompactRoles = [
            {
                id: 'bot-role-explore',
                name: '探索',
                description: 'Bot explore role',
                modelId: 'bot-model',
                reasoningEffort: 'medium',
                preset: true,
            },
            {
                id: 'bot-role-code',
                name: '编码',
                description: 'Bot compact code role',
                modelId: 'bot-model',
                reasoningEffort: 'medium',
                preset: true,
            },
        ]
        const observedHooks: Array<{ trigger: unknown; readOnlyPolicy: unknown }> = []
        const txCompact = agentRegistry.kernelRegistry.beginActivation({
            id: 'cpa.core.bot',
            version: '1.0.0',
        })
        txCompact.register('hook', 'test-bot-compact-policy', {
            id: 'test-bot-compact-policy',
            event: 'BeforeSessionRun',
            order: 10,
            failureMode: 'closed',
            execute: async (input: any) => {
                observedHooks.push({
                    trigger: input.payload?.trigger,
                    readOnlyPolicy: input.payload?.readOnlyPolicy,
                })
                if (input.sessionId !== 'bot-sess-1') return { continue: true }
                return {
                    continue: true,
                    sessionRunPolicy: {
                        botId: 'bot-1',
                        workingDirectory: '/tmp/bots/bot-1',
                        clearProjectContext: true,
                        modelId: 'bot-model',
                        reasoningEffort: 'medium',
                        customSystemPrompt: 'BOT_COMPACT_PROTOCOL_PROMPT',
                        systemPromptRevision: 'bot:bot-1:rev:4:roles:deadbeef',
                        expectedPromptRevision: 4,
                        ignoreGlobalSystemFiles: true,
                        subagentExecutionMode: 'async',
                        ensureSubagentsEnabled: true,
                        subagentRoles: botCompactRoles,
                    },
                }
            },
        })
        txCompact.commit()
        revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(txCompact.ownerToken))
        const origGetPackage = agentPluginRuntime.catalog.getPackage.bind(agentPluginRuntime.catalog)
        vi.spyOn(agentPluginRuntime.catalog, 'getPackage').mockImplementation((id: string) => {
            if (id === 'cpa.core.bot') {
                return { manifest: { capabilities: ['agent.run'] } } as any
            }
            return origGetPackage(id)
        })

        useSettingsStore.setState({
            settings: {
                ...useSettingsStore.getState().settings,
                subagents: {
                    enabled: false,
                    concurrency: 5,
                    maxPerSession: 3,
                    maxDepth: 1,
                    roles: [
                        {
                            id: 'global-only-role',
                            name: 'Global Only',
                            description: 'Must not be used by Bot compact',
                            modelId: 'bot-model',
                            reasoningEffort: 'medium',
                        },
                    ],
                },
            },
        })
        useMessageStore.getState().replaceSessionEntries('bot-sess-1', [
            {
                id: 'u-compact-1',
                sessionId: 'bot-sess-1',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Check logs' }],
            },
            {
                id: 'a-compact-1',
                sessionId: 'bot-sess-1',
                createdAt: 101,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Done checking.' }],
            },
        ])

        const compactSpy = vi.fn(async (input: AgentCompactInput): Promise<AgentCompactResult> => ({
            ok: true,
            entry: {
                id: 'comp-1',
                sessionId: input.sessionId,
                createdAt: 200,
                kind: 'compaction',
                summary: 'Compacted summary',
                compactedEntryCount: 2,
                firstKeptEntryId: 'u-compact-1',
            } as any,
            events: [
                {
                    type: 'agent-end',
                    runId: input.runId,
                    sessionId: input.sessionId,
                    entries: input.entries,
                },
            ],
        }))
        service.compact = compactSpy

        let nativeEventListener: ((ev: { kind: string; data: string }) => void) | null = null
        setHostBridge({
            onNativeEvent: vi.fn((cb: any) => {
                nativeEventListener = cb
                return () => {}
            }),
            SessionBroadcastRunStatus: vi.fn(async () => {}),
            SessionBroadcastStreamEvent: vi.fn(async () => {}),
            SessionGet: vi.fn(async () => ({
                entries: useMessageStore.getState().getEntries('bot-sess-1'),
            })),
            KVStoreGet: vi.fn(async () => ({})),
            KVStoreSet: vi.fn(async () => {}),
            KVStoreSave: vi.fn(async () => {}),
        } as any)

        const { result, unmount } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        // 1. Desktop /compact
        await act(async () => {
            await result.current.compact('summarize key checks')
        })

        expect(observedHooks[0]).toEqual({ trigger: 'compact', readOnlyPolicy: true })
        expect(compactSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                sessionId: 'bot-sess-1',
                compactionVisibility: 'internal',
            }),
        )
        expect(service.prepareCalls).toHaveLength(1)
        expect(service.prepareCalls[0]?.customSystemPrompt).toBe('BOT_COMPACT_PROTOCOL_PROMPT')
        expect(service.prepareCalls[0]?.expectedPromptRevision).toBe(4)
        expect(service.prepareCalls[0]?.ignoreGlobalSystemFiles).toBe(true)
        expect(service.prepareCalls[0]?.subagentRoles).toEqual(botCompactRoles)
        expect(service.prepareCalls[0]?.projectPaths).toEqual([])
        expect(service.prepareCalls[0]?.workingDirectory).toBe('/tmp/bots/bot-1')

        // 2. Web delegated /compact routed to desktop host
        expect(nativeEventListener).toBeTruthy()
        await act(async () => {
            nativeEventListener!({
                kind: 'session:delegate-run',
                data: JSON.stringify({
                    requestId: 'delegated-compact-bot-1',
                    sessionId: 'bot-sess-1',
                    text: 'web compact focus',
                    action: 'compact',
                }),
            })
        })

        await waitFor(() => {
            expect(service.prepareCalls).toHaveLength(2)
        })
        expect(observedHooks[1]).toEqual({ trigger: 'compact', readOnlyPolicy: true })
        expect(service.prepareCalls[1]?.customSystemPrompt).toBe('BOT_COMPACT_PROTOCOL_PROMPT')
        expect(service.prepareCalls[1]?.subagentRoles).toEqual(botCompactRoles)
        expect(service.prepareCalls[1]?.expectedPromptRevision).toBe(4)

        unmount()
    })

    it('awaits pending settings saves before Web SessionDelegateRun and sanitizes spoofed compact trigger on chat send', async () => {
        // Part 1: Web delegated send waits for in-flight settings save before dispatching SessionDelegateRun
        platformMockState.isBrowser = true
        const callOrder: string[] = []
        let releaseSave!: () => void
        const pendingSave = new Promise<void>((resolve) => {
            releaseSave = () => {
                callOrder.push('settings-save-settled')
                resolve()
            }
        })
        registerPendingSettingsSave(pendingSave)

        const delegateSpy = vi.fn(async () => {
            callOrder.push('delegate-run-sent')
            return 'req-1'
        })
        setHostBridge({
            SessionDelegateRun: delegateSpy,
            SessionBroadcastRunStatus: vi.fn(async () => {}),
            SessionGet: vi.fn(async () => ({ entries: [] })),
            KVStoreGet: vi.fn(async () => ({})),
            KVStoreSet: vi.fn(async () => {}),
            KVStoreSave: vi.fn(async () => {}),
        } as any)

        const webHook = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        let sendPromise!: Promise<string | null>
        await act(async () => {
            sendPromise = webHook.result.current.send('Run check right after settings edit')
            await Promise.resolve()
        })
        // SessionDelegateRun MUST NOT have fired while the settings save is still in flight
        expect(delegateSpy).not.toHaveBeenCalled()

        releaseSave()
        await act(async () => {
            await sendPromise
        })
        expect(callOrder).toEqual(['settings-save-settled', 'delegate-run-sent'])
        webHook.unmount()

        // Part 2: Desktop chat send sanitizes spoofed trigger='compact' and forces readOnlyPolicy=false
        platformMockState.isBrowser = false
        setHostBridge(null)
        const observedPayloads: Array<{ trigger: unknown; readOnlyPolicy: unknown }> = []
        const txSpoof = agentRegistry.kernelRegistry.beginActivation({
            id: 'cpa.core.bot',
            version: '1.0.0',
        })
        txSpoof.register('hook', 'test-spoofed-trigger-check', {
            id: 'test-spoofed-trigger-check',
            event: 'BeforeSessionRun',
            order: 10,
            failureMode: 'closed',
            execute: async (input: any) => {
                observedPayloads.push({
                    trigger: input.payload?.trigger,
                    readOnlyPolicy: input.payload?.readOnlyPolicy,
                })
                return { continue: true }
            },
        })
        txSpoof.commit()
        revokers.push(() => agentRegistry.kernelRegistry.revokeOwner(txSpoof.ownerToken))
        const origGetPackage = agentPluginRuntime.catalog.getPackage.bind(agentPluginRuntime.catalog)
        vi.spyOn(agentPluginRuntime.catalog, 'getPackage').mockImplementation((id: string) => {
            if (id === 'cpa.core.bot') {
                return { manifest: { capabilities: ['agent.run'] } } as any
            }
            return origGetPackage(id)
        })

        const desktopHook = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })
        await act(async () => {
            await desktopHook.result.current.send({
                text: 'Attempt spoofed trigger',
                trigger: 'compact' as any,
            })
        })
        expect(observedPayloads).toHaveLength(1)
        expect(observedPayloads[0]).toEqual({
            trigger: 'user',
            readOnlyPolicy: false,
        })
        desktopHook.unmount()
    })

    it('tracks visible Bot replies without copying cached history on each event', async () => {
        const id = 'bot-sess-1'
        const store = useMessageStore.getState()
        const copy = vi.fn(store.getEntries)
        store.appendEntry({ id: 'head', sessionId: id, kind: 'user', content: [], createdAt: 1 })
        await ensureSessionLoadedStrict(id)
        const head = store.getEntriesSnapshot(id)[0]
        useMessageStore.setState({ getEntries: copy })
        const finish = vi.fn()
        service.streamImpl = async function* (input) {
            const scope = { sessionId: id, runId: input.runId }
            yield { type: 'agent-start', ...scope }
            const entry = { kind: 'assistant' as const, id: 'a', sessionId: id, status: 'done' as const,
                stopReason: 'stop' as const, createdAt: 2, content: [{ type: 'text' as const, text: 'Seen' }] }
            yield { type: 'assistant-start', ...scope, entry }
            yield { type: 'assistant-end', ...scope, entry }
            yield { type: 'agent-end', ...scope }
        }
        const hook = renderHook(() => useAgentStream(id), { wrapper: wrapWithService(service) })
        try {
            await act(async () => {
                await hook.result.current.send({ sessionId: id, botId: 'bot-1', text: 'Hello', turnVisibility: 'visible',
                    clearProjectContext: true, onRunFinish: finish })
            })
            await waitFor(() => expect(finish.mock.calls[0]?.[0]).toBe(true))
            expect(copy).not.toHaveBeenCalled()
            expect(service.streamCalls[0]?.entries[0]).toBe(head)
            expect(useSessionStore.getState().sessions[0].unread).toBeFalsy()
        } finally {
            hook.unmount()
            useMessageStore.setState({ getEntries: store.getEntries })
        }
    })

    it('only marks a background Bot session unread when it actually sends new visible dialog content to the user', async () => {
        const setMetaSpy = vi.fn(async () => {})
        const broadcastRunStatusSpy = vi.fn(async (sessionId: string, status: any, runId: string, clientId: string) => {
            // Simulate main process echoing session:run-status back to clients
            useSessionRunStore.getState().setRun(sessionId, {
                sessionId,
                status,
                runId,
                clientId: clientId || 'desktop-main',
                updatedAt: Date.now(),
            })
        })
        setHostBridge({
            SessionBroadcastRunStatus: broadcastRunStatusSpy,
            SessionBroadcastStreamEvent: vi.fn(async () => {}),
            SessionSetMeta: setMetaSpy,
        } as any)

        useSessionStore.setState({
            sessions: [
                { id: 'bot-sess-unread', title: 'Monitor Bot', botId: 'bot-u1', pinned: false, createdAt: 1, updatedAt: 1 },
                { id: 'other-sess', title: 'Other Chat', pinned: false, createdAt: 2, updatedAt: 2 },
            ],
            currentSessionId: 'other-sess',
        })
        window.location.hash = '#/chat/other-sess'

        const service = new FakeAgentService()
        const hook = renderHook(() => useAgentStream('bot-sess-unread'), {
            wrapper: wrapWithService(service),
        })

        // 1. Silent internal background wakeup without bot_notify_user / ask -> MUST NOT mark unread
        service.streamImpl = async function* (input) {
            yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
            const internalAssistant = {
                id: 'a-internal-silent',
                sessionId: input.sessionId,
                createdAt: Date.now(),
                kind: 'assistant' as const,
                visibility: 'internal' as const,
                status: 'done' as const,
                stopReason: 'stop' as const,
                content: [{ type: 'text' as const, text: 'Internal status check ok' }],
            }
            yield { type: 'assistant-start', runId: input.runId, sessionId: input.sessionId, entry: internalAssistant }
            yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: internalAssistant }
            yield { type: 'agent-end', runId: input.runId, sessionId: input.sessionId }
        }
        await act(async () => {
            await hook.result.current.send({
                sessionId: 'bot-sess-unread',
                botId: 'bot-u1',
                text: '[CPA Bot Self-Trigger Wakeup]',
                turnVisibility: 'internal',
            })
        })
        await waitFor(() => {
            expect(broadcastRunStatusSpy).toHaveBeenCalledWith('bot-sess-unread', 'idle', expect.any(String), '')
        })
        expect(useSessionStore.getState().sessions.find((s) => s.id === 'bot-sess-unread')?.unread).toBeUndefined()
        expect(setMetaSpy).not.toHaveBeenCalled()

        // 2. Visible turn that only invokes hidden internal tools and emits no visible reply text -> MUST NOT mark unread
        service.streamImpl = async function* (input) {
            yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
            const hiddenToolAssistant = {
                id: 'a-visible-tool-only',
                sessionId: input.sessionId,
                createdAt: Date.now(),
                kind: 'assistant' as const,
                visibility: 'visible' as const,
                status: 'done' as const,
                stopReason: 'toolUse' as const,
                content: [{ type: 'toolCall' as const, id: 'tc-1', name: 'bot_set_timer', arguments: { delay_seconds: 60 } }],
            }
            yield { type: 'assistant-start', runId: input.runId, sessionId: input.sessionId, entry: hiddenToolAssistant }
            yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: hiddenToolAssistant }
            yield { type: 'agent-end', runId: input.runId, sessionId: input.sessionId }
        }
        await act(async () => {
            await hook.result.current.send({
                sessionId: 'bot-sess-unread',
                botId: 'bot-u1',
                text: 'User check',
                turnVisibility: 'visible',
            })
        })
        await waitFor(() => {
            expect(useMessageStore.getState().getEntries('bot-sess-unread').some((e) => e.id === 'a-visible-tool-only')).toBe(true)
        })
        expect(useSessionStore.getState().sessions.find((s) => s.id === 'bot-sess-unread')?.unread).toBeUndefined()
        expect(setMetaSpy).not.toHaveBeenCalled()

        // 3. Visible turn that actually replies to the user -> MUST mark unread and sync metadata via SessionSetMeta
        service.streamImpl = async function* (input) {
            yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
            const visibleReply = {
                id: 'a-visible-reply',
                sessionId: input.sessionId,
                createdAt: Date.now(),
                kind: 'assistant' as const,
                visibility: 'visible' as const,
                status: 'done' as const,
                stopReason: 'stop' as const,
                content: [{ type: 'text' as const, text: 'I finished checking and found 2 alerts.' }],
            }
            yield { type: 'assistant-start', runId: input.runId, sessionId: input.sessionId, entry: visibleReply }
            yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: visibleReply }
            yield { type: 'agent-end', runId: input.runId, sessionId: input.sessionId }
        }
        await act(async () => {
            await hook.result.current.send({
                sessionId: 'bot-sess-unread',
                botId: 'bot-u1',
                text: 'Please summarize alerts',
                turnVisibility: 'visible',
            })
        })
        await waitFor(() => {
            expect(useSessionStore.getState().sessions.find((s) => s.id === 'bot-sess-unread')?.unread).toBe(true)
        })
        expect(setMetaSpy).toHaveBeenCalledWith({ id: 'bot-sess-unread', unread: true })

        // 4. Selecting the unread Bot session preserves pending unread reveal and persists unread: false via SessionSetMeta
        setMetaSpy.mockClear()
        act(() => {
            selectSessionAndSyncBotRead('bot-sess-unread')
        })
        expect(useSessionStore.getState().sessions.find((s) => s.id === 'bot-sess-unread')?.unread).toBeUndefined()
        expect(useSessionStore.getState().pendingUnreadRevealBySession['bot-sess-unread']).toBeDefined()
        expect(setMetaSpy).toHaveBeenCalledWith({ id: 'bot-sess-unread', unread: false })

        // 5. Mid-run viewing advances the baseline: viewing visible content mid-run, leaving, then finishing with hidden tool only MUST NOT re-mark unread
        setMetaSpy.mockClear()
        useSessionStore.getState().setCurrentSession('other-sess')
        window.location.hash = '#/chat/other-sess'
        let releaseAfterView!: () => void
        const gateAfterView = new Promise<void>((resolve) => {
            releaseAfterView = resolve
        })
        service.streamImpl = async function* (input) {
            yield { type: 'agent-start', runId: input.runId, sessionId: input.sessionId }
            const firstMsg = {
                id: 'a-midrun-seen',
                sessionId: input.sessionId,
                createdAt: Date.now(),
                kind: 'assistant' as const,
                visibility: 'visible' as const,
                status: 'done' as const,
                stopReason: 'toolUse' as const,
                content: [{ type: 'text' as const, text: 'Please confirm before I schedule the timer.' }],
            }
            yield { type: 'assistant-start', runId: input.runId, sessionId: input.sessionId, entry: firstMsg }
            yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: firstMsg }
            await gateAfterView
            const trailingHiddenTool = {
                id: 'a-midrun-hidden-tail',
                sessionId: input.sessionId,
                createdAt: Date.now() + 1,
                kind: 'assistant' as const,
                visibility: 'visible' as const,
                status: 'done' as const,
                stopReason: 'toolUse' as const,
                content: [{ type: 'toolCall' as const, id: 'tc-tail', name: 'bot_set_timer', arguments: { delay_seconds: 120 } }],
            }
            yield { type: 'assistant-start', runId: input.runId, sessionId: input.sessionId, entry: trailingHiddenTool }
            yield { type: 'assistant-end', runId: input.runId, sessionId: input.sessionId, entry: trailingHiddenTool }
            yield { type: 'agent-end', runId: input.runId, sessionId: input.sessionId }
        }
        await act(async () => {
            await hook.result.current.send({
                sessionId: 'bot-sess-unread',
                botId: 'bot-u1',
                text: 'Run two-step check',
                turnVisibility: 'visible',
            })
        })
        await waitFor(() => {
            expect(useMessageStore.getState().getEntries('bot-sess-unread').some((e) => e.id === 'a-midrun-seen')).toBe(true)
        })
        // User enters Bot session, views a-midrun-seen, then switches back away before trailing hidden tool finishes
        act(() => {
            selectSessionAndSyncBotRead('bot-sess-unread')
            window.location.hash = '#/chat/bot-sess-unread'
        })
        act(() => {
            selectSessionAndSyncBotRead('other-sess')
            window.location.hash = '#/chat/other-sess'
        })
        releaseAfterView()
        await waitFor(() => {
            expect(useMessageStore.getState().getEntries('bot-sess-unread').some((e) => e.id === 'a-midrun-hidden-tail')).toBe(true)
        })
        await waitFor(() => {
            expect(useSessionRunStore.getState().activeRuns['bot-sess-unread']).toBeUndefined()
        })
        expect(useSessionStore.getState().sessions.find((s) => s.id === 'bot-sess-unread')?.unread).toBeUndefined()
        expect(setMetaSpy).not.toHaveBeenCalled()
        hook.unmount()
    })

    it('appends a hidden internal terminal error assistant entry when a silent Bot wakeup throws before emitting assistant entries', async () => {
        const finishSpy = vi.fn()
        service.streamImpl = async function* () {
            throw new Error('WebSocket connect failed: ECONNREFUSED 127.0.0.1:8317')
        }

        const { result } = renderHook(() => useAgentStream('bot-sess-1'), {
            wrapper: wrapWithService(service),
        })

        await act(async () => {
            await result.current.send({
                sessionId: 'bot-sess-1',
                botId: 'bot-1',
                claimToken: 'claim-throw-1',
                text: '[CPA Bot Self-Trigger Wakeup] Check health.',
                workingDirectory: '/mock/bots/bot-1',
                clearProjectContext: true,
                turnVisibility: 'internal',
                onRunFinish: finishSpy,
            })
        })

        await waitFor(() => {
            expect(finishSpy).toHaveBeenCalledWith(
                false,
                'WebSocket connect failed: ECONNREFUSED 127.0.0.1:8317',
                { aborted: false },
            )
        })

        const entries = useMessageStore.getState().getEntries('bot-sess-1')
        expect(entries.length).toBeGreaterThanOrEqual(2)
        const last = entries[entries.length - 1]
        expect(last?.kind).toBe('assistant')
        expect(last?.visibility).toBe('internal')
        if (last?.kind === 'assistant') {
            expect(last.status).toBe('error')
            expect(last.stopReason).toBe('error')
            expect(last.errorMessage).toContain('ECONNREFUSED')
        }
        // Must NOT be considered unfinished (prevents tight crash-recovery resume loops)
        expect(isSessionUnfinished(entries)).toBe(false)
        // Must remain completely hidden from visible chat UI and produce no toast/unread
        expect(projectConversation(entries, { isBotSession: true })).toEqual([])
        expect(useUiStore.getState().toasts).toEqual([])
    })
})
