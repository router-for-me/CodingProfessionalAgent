import { describe, expect, it, vi } from 'vitest'
import type { HookContribution, PluginCapabilityClient, PluginContext, ToolFactoryContribution } from '@cpa/plugin-api'
import {
    BOT_PRESET_ROLE_CODE_ID,
    BOT_PRESET_ROLE_EXPLORE_ID,
    BOT_PRESET_SUBAGENT_ROLE_IDS,
    SessionServiceToken,
    SettingsServiceToken,
    SubAgentServiceToken,
} from '@cpa/plugin-api'
import { botAgentEntry } from './index.js'
import {
    BOT_LIST_SUBAGENTS_DESCRIPTION,
    BOT_NOTIFY_USER_DESCRIPTION,
    createBotListSubagentsTool,
} from './botTools.js'
import {
    BOT_ALLOWED_TOOLS,
    BOT_CREATE_PROJECT_TOOL_NAME,
    BOT_CREATE_SESSION_TOOL_NAME,
    BOT_LIST_SUBAGENTS_TOOL_NAME,
    BOT_NOTIFY_USER_TOOL_NAME,
    BOT_PAUSED_USER_TURN_ALLOWED_TOOLS,
    BOT_PROJECT_SESSION_TOOL_NAMES,
    BOT_READ_SESSION_OUTPUT_TOOL_NAME,
    BOT_SEARCH_COMPLETED_SESSION_MAX_AGE_MS,
    BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
    BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
    BOT_SET_TIMER_TOOL_NAME,
} from '../shared/botTypes.js'
import {
    buildBotCoreSystemPrompt,
    buildBotTriggerPrompt,
    resolveEffectiveBotSubagentRoles,
} from '../shared/botPrompt.js'

function activateBotAgent(options?: {
    sessions?: Array<{ id: string; title?: string; botId?: string }>
    currentSessionId?: string | null
    invoke?: ReturnType<typeof vi.fn>
    markUnread?: ReturnType<typeof vi.fn>
    subAgents?: Array<Record<string, unknown>>
    settingsSnapshot?: Record<string, unknown>
    getBotStatus?: (botId: string) => { status: 'active' | 'paused'; pauseReason?: 'user' | 'consecutive_failures' | null } | undefined
}) {
    const factories = new Map<string, ToolFactoryContribution>()
    const hooks = new Map<string, HookContribution>()
    const invoke = options?.invoke ?? vi.fn(async (method: string) => {
        if (method === 'bot:get') {
            return null
        }
        return {}
    })
    const markUnread = options?.markUnread ?? vi.fn()
    const capabilityClient: PluginCapabilityClient = {
        has: () => true,
        invoke,
        subscribe: vi.fn(() => () => {}),
    }
    const sessionService = {
        getSnapshot: () => options?.sessions ?? [],
        getCurrentSessionId: () => options?.currentSessionId ?? null,
        markUnread,
    }
    const ctx = {
        pluginId: 'cpa.core.bot',
        generation: 1,
        runtime: 'agent',
        capabilities: new Set(['bot.read', 'bot.write', 'sessions.read', 'notification.show']),
        capabilityClient,
        register: (reg: any) => {
            if (reg.kind === 'tool-factory') {
                factories.set(reg.value.id, reg.value)
            } else if (reg.kind === 'hook') {
                hooks.set(reg.value.id, reg.value)
            }
            return { dispose() {} }
        },
        getService: (token: any) => {
            if (token === SessionServiceToken || token?.id === SessionServiceToken?.id) {
                return sessionService
            }
            if (token === SubAgentServiceToken || token?.id === SubAgentServiceToken?.id) {
                return {
                    getAgents: (parentSessionId?: string) =>
                        (options?.subAgents ?? []).filter(
                            (sa) => !parentSessionId || sa.parentSessionId === parentSessionId,
                        ),
                }
            }
            if (token === SettingsServiceToken || token?.id === SettingsServiceToken?.id) {
                return {
                    getSnapshot: () => options?.settingsSnapshot ?? {},
                }
            }
            return undefined
        },
    } as unknown as PluginContext

    botAgentEntry.activate(ctx)
    return { factories, hooks, invoke, markUnread }
}

describe('cpa.core.bot agent tools (bot_set_timer & bot_notify_user)', () => {
    it('does not instantiate bot tools for ordinary sessions or subagent targets', async () => {
        const { factories } = activateBotAgent({
            sessions: [
                { id: 'normal-sess', title: 'Normal' },
                { id: 'bot-sess-1', title: 'Monitor Bot', botId: 'bot-1' },
            ],
        })

        const timerFactory = factories.get(BOT_SET_TIMER_TOOL_NAME)!
        const notifyFactory = factories.get(BOT_NOTIFY_USER_TOOL_NAME)!
        expect(timerFactory).toBeDefined()
        expect(notifyFactory).toBeDefined()

        // Ordinary session without botId
        expect(await timerFactory.create({ platform: 'darwin', services: {} as any, sessionId: 'normal-sess' })).toBeNull()
        expect(await notifyFactory.create({ platform: 'darwin', services: {} as any, sessionId: 'normal-sess' })).toBeNull()

        // Subagent target even with bot sessionId
        expect(await timerFactory.create({ platform: 'darwin', services: {} as any, sessionId: 'bot-sess-1', targetAgent: 'subagent' } as any)).toBeNull()
        expect(await notifyFactory.create({ platform: 'darwin', services: {} as any, sessionId: 'bot-sess-1', targetAgent: 'subagent' } as any)).toBeNull()
    })

    it('omits bot_set_timer when the bot is manually paused (pauseReason === user)', async () => {
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:get') {
                return {
                    id: 'bot-1',
                    sessionId: 'bot-sess-1',
                    status: 'paused',
                    pauseReason: 'user',
                }
            }
            return {}
        })
        const { factories } = activateBotAgent({
            sessions: [{ id: 'bot-sess-1', title: 'Paused Bot', botId: 'bot-1' }],
            invoke,
        })

        const timerTool = await factories.get(BOT_SET_TIMER_TOOL_NAME)!.create({
            platform: 'darwin',
            services: {} as any,
            sessionId: 'bot-sess-1',
        })
        const notifyTool = await factories.get(BOT_NOTIFY_USER_TOOL_NAME)!.create({
            platform: 'darwin',
            services: {} as any,
            sessionId: 'bot-sess-1',
        })

        expect(timerTool).toBeNull()
        expect(notifyTool).not.toBeNull()
    })

    it('validates delay_seconds >= 1 and propagates main-process single-timer exclusivity error', async () => {
        let timerCalls = 0
        const invoke = vi.fn(async (method: string, args: unknown[]) => {
            if (method === 'bot:get') {
                return { id: 'bot-1', sessionId: 'bot-sess-1', status: 'active', pauseReason: null }
            }
            if (method === 'bot:setTimer') {
                timerCalls += 1
                if (timerCalls === 1) {
                    return {
                        id: 'bot-1',
                        nextTriggerAt: 1_700_000_060_000,
                        triggerKind: 'self',
                    }
                }
                throw new Error(
                    'Cannot schedule a second future trigger: this Bot already scheduled a future self-trigger timer in the current run.',
                )
            }
            return {}
        })
        const { factories } = activateBotAgent({
            sessions: [{ id: 'bot-sess-1', title: 'Monitor Bot', botId: 'bot-1' }],
            invoke,
        })

        const timerTool = await factories.get(BOT_SET_TIMER_TOOL_NAME)!.create({
            platform: 'darwin',
            services: {} as any,
            sessionId: 'bot-sess-1',
        })
        expect(timerTool).not.toBeNull()

        // Invalid delay_seconds < 1
        expect(() => timerTool!.validate({ delay_seconds: 0 })).toThrow(/delay_seconds/i)
        expect(() => timerTool!.validate({ delay_seconds: -10 })).toThrow(/delay_seconds/i)
        expect(() => timerTool!.validate({ delay_seconds: '60' })).toThrow(/delay_seconds/i)

        expect(timerTool!.exposure).toBe('direct')

        // First call succeeds and forwards claimToken from ToolExecutionContext
        const validArgs = timerTool!.validate({ delay_seconds: 60, note: 'Check API health' })
        const firstRes = await timerTool!.execute('tc-1', validArgs, {
            sessionId: 'bot-sess-1',
            claimToken: 'lease-tok-42',
        } as any)
        expect(firstRes.isError).toBe(false)
        expect(invoke).toHaveBeenCalledWith('bot:setTimer', [
            expect.objectContaining({
                botId: 'bot-1',
                claimToken: 'lease-tok-42',
                delaySeconds: 60,
                note: 'Check API health',
            }),
        ])

        // Second call in same run surfaces exclusivity error cleanly
        const secondRes = await timerTool!.execute('tc-2', validArgs, { sessionId: 'bot-sess-1' } as any)
        expect(secondRes.isError).toBe(true)
        expect((secondRes.content[0] as any).text).toContain('Cannot schedule a second future trigger')
    })

    it('returns displayMetadata for bot_notify_user, marks background session unread, and triggers notification', async () => {
        const invoke = vi.fn(async () => ({}))
        const markUnread = vi.fn()
        const { factories } = activateBotAgent({
            sessions: [{ id: 'bot-sess-1', title: 'Alert Bot', botId: 'bot-1' }],
            currentSessionId: 'other-session',
            invoke,
            markUnread,
        })

        const notifyTool = await factories.get(BOT_NOTIFY_USER_TOOL_NAME)!.create({
            platform: 'darwin',
            services: {} as any,
            sessionId: 'bot-sess-1',
        })
        expect(notifyTool).not.toBeNull()

        const args = notifyTool!.validate({ message: 'Server latency spiked to 900ms', notify_system: true })
        const res = await notifyTool!.execute('tc-notify-1', args, { sessionId: 'bot-sess-1' } as any)

        expect(res.isError).toBe(false)
        expect(res.displayMetadata).toEqual({
            kind: 'bot_user_notification',
            message: 'Server latency spiked to 900ms',
            notifySystem: true,
        })
        expect(markUnread).toHaveBeenCalledWith('bot-sess-1', true)
        expect(notifyTool!.exposure).toBe('direct')
        expect(invoke).toHaveBeenCalledWith('notification:taskCompleted', [
            {
                sessionId: 'bot-sess-1',
                sessionTitle: 'Alert Bot',
            },
        ])
    })

    it('registers BeforeSessionRun hook that blocks unleased busy bots, enforces manual-pause tool pruning, and propagates aborted settlement', async () => {
        let claimResponse: unknown = null
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:list') return []
            if (method === 'bot:claimRun') return claimResponse
            if (method === 'bot:settleRun') return {}
            return null
        })
        const { hooks } = activateBotAgent({
            sessions: [{ id: 'bot-sess-1', title: 'Alert Bot', botId: 'bot-1' }],
            invoke,
        })

        const policyHook = hooks.get('bot-session-policy')!
        expect(policyHook).toBeDefined()
        expect(policyHook.event).toBe('BeforeSessionRun')

        // Non-bot session passes through without claiming
        const normalRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'normal-sess',
            payload: { session: { id: 'normal-sess', botId: null }, trigger: 'user' },
        })
        expect(normalRes.continue).toBe(true)
        expect(normalRes.sessionRunPolicy).toBeUndefined()
        expect(invoke).not.toHaveBeenCalledWith('bot:claimRun', expect.anything())

        // Busy Bot (claimRun returns null) MUST fail closed (continue: false) rather than run unleased
        claimResponse = null
        const busyRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-1',
            payload: { session: { id: 'bot-sess-1', botId: 'bot-1' }, trigger: 'user' },
        })
        expect(busyRes.continue).toBe(false)
        expect(busyRes.message).toMatch(/busy/i)

        // Successful claim on manually paused Bot returns pruned policy, claimToken, clearProjectContext, and aborted settlement
        claimResponse = {
            claimToken: 'claim-user-9',
            workingDirectory: '/mock/bots/bot-1',
            triggerKind: 'user',
            triggerNote: null,
            bot: {
                id: 'bot-1',
                sessionId: 'bot-sess-1',
                name: 'Alert Bot',
                modelId: 'claude-sonnet-4-5',
                reasoningEffort: 'high',
                systemPrompt: 'Watch alerts.',
                status: 'paused',
                pauseReason: 'user',
                updatedAt: 9999,
                workingDirectory: '/mock/bots/bot-1',
            },
        }
        const allowedRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-1',
            payload: { session: { id: 'bot-sess-1', botId: 'bot-1' }, trigger: 'resume' },
        })
        expect(allowedRes.continue).toBe(true)
        expect(allowedRes.sessionRunPolicy?.claimToken).toBe('claim-user-9')
        expect(allowedRes.sessionRunPolicy?.clearProjectContext).toBe(true)
        expect(allowedRes.sessionRunPolicy?.systemPromptRevision).toMatch(/^bot:bot-1:rev:0:roles:[0-9a-f]{8}$/)
        expect(allowedRes.sessionRunPolicy?.expectedPromptRevision).toBe(0)
        expect(allowedRes.sessionRunPolicy?.allowedToolNames).not.toContain('bot_set_timer')
        expect(allowedRes.sessionRunPolicy?.subagentExecutionMode).toBe('sync')

        // Aborted run settles with aborted: true
        allowedRes.sessionRunPolicy?.onRunFinish?.(false, 'Aborted', { aborted: true })
        await Promise.resolve()
        expect(invoke).toHaveBeenCalledWith('bot:settleRun', [
            {
                botId: 'bot-1',
                claimToken: 'claim-user-9',
                succeeded: false,
                aborted: true,
                error: 'Aborted',
            },
        ])
    })

    it('verifies supplied claimToken against Main state, resolves bot identity on placeholder sessions via bot:list, and fails closed on lookup error', async () => {
        let botListBehavior: 'return-bot' | 'throw-error' = 'return-bot'
        let authoritativeToken: string | null = 'real-active-token'
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:list') {
                if (botListBehavior === 'throw-error') {
                    throw new Error('SQLite busy')
                }
                return [
                    {
                        id: 'bot-9',
                        sessionId: 'bot-sess-placeholder',
                        name: 'Delegated Bot',
                        modelId: 'claude-sonnet-4-5',
                        systemPrompt: 'Prompt',
                        status: 'active',
                        pauseReason: null,
                        promptRevision: 3,
                        activeClaimToken: authoritativeToken,
                        workingDirectory: '/mock/bots/bot-9',
                    },
                ]
            }
            if (method === 'bot:get') {
                return {
                    id: 'bot-9',
                    sessionId: 'bot-sess-placeholder',
                    name: 'Delegated Bot',
                    modelId: 'claude-sonnet-4-5',
                    systemPrompt: 'Prompt',
                    status: 'active',
                    pauseReason: null,
                    promptRevision: 3,
                    activeClaimToken: authoritativeToken,
                    workingDirectory: '/mock/bots/bot-9',
                }
            }
            if (method === 'bot:claimRun') {
                return {
                    claimToken: 'claimed-delegated',
                    workingDirectory: '/mock/bots/bot-9',
                    triggerKind: 'user',
                    triggerNote: null,
                    bot: {
                        id: 'bot-9',
                        sessionId: 'bot-sess-placeholder',
                        name: 'Delegated Bot',
                        modelId: 'claude-sonnet-4-5',
                        systemPrompt: 'Prompt',
                        status: 'active',
                        pauseReason: null,
                        promptRevision: 3,
                        workingDirectory: '/mock/bots/bot-9',
                    },
                }
            }
            return null
        })
        const { hooks } = activateBotAgent({ sessions: [], invoke })
        const policyHook = hooks.get('bot-session-policy')!

        // 1. Forged / stale claimToken MUST be rejected instead of bypassed
        const forgedRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-placeholder',
            payload: {
                session: { id: 'bot-sess-placeholder', botId: 'bot-9' },
                botId: 'bot-9',
                claimToken: 'forged-token',
                trigger: 'bot',
            },
        })
        expect(forgedRes.continue).toBe(false)
        expect(forgedRes.message).toMatch(/Unauthorized or expired/i)

        // 2. Valid active claimToken succeeds AND still returns authoritative policy (cannot weaken allowlist)
        const validTokenRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-placeholder',
            payload: {
                session: { id: 'bot-sess-placeholder', botId: 'bot-9' },
                botId: 'bot-9',
                claimToken: 'real-active-token',
                trigger: 'bot',
            },
        })
        expect(validTokenRes.continue).toBe(true)
        expect(validTokenRes.sessionRunPolicy?.claimToken).toBe('real-active-token')
        expect(validTokenRes.sessionRunPolicy?.expectedPromptRevision).toBe(3)
        expect(validTokenRes.sessionRunPolicy?.allowedToolNames).toContain('spawn_agent')
        expect(validTokenRes.sessionRunPolicy?.allowedToolNames).toContain(BOT_LIST_SUBAGENTS_TOOL_NAME)
        expect(validTokenRes.sessionRunPolicy?.allowedToolNames).not.toContain('read')
        expect(validTokenRes.sessionRunPolicy?.allowedToolNames).not.toContain('bash')
        expect(validTokenRes.sessionRunPolicy?.allowedToolNames).not.toContain('web_search')
        expect(validTokenRes.sessionRunPolicy?.allowedToolNames).not.toContain('edit')
        expect(validTokenRes.sessionRunPolicy?.allowedToolNames).not.toContain('ask')
        expect(validTokenRes.sessionRunPolicy?.subagentExecutionMode).toBe('async')
        expect(validTokenRes.sessionRunPolicy?.ensureSubagentsEnabled).toBe(true)

        // 3. Non-null placeholder session missing botId (e.g. Desktop delegated Web run) STILL queries bot:list and claims
        const placeholderRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-placeholder',
            payload: {
                session: { id: 'bot-sess-placeholder', botId: null },
                trigger: 'user',
            },
        })
        expect(placeholderRes.continue).toBe(true)
        expect(placeholderRes.sessionRunPolicy?.botId).toBe('bot-9')
        expect(placeholderRes.sessionRunPolicy?.claimToken).toBe('claimed-delegated')

        // 4. Real bot:list failure AND PLUGIN_CAPABILITY_ERROR both fail closed
        botListBehavior = 'throw-error'
        const lookupErrRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-placeholder',
            payload: {
                session: { id: 'bot-sess-placeholder', botId: null },
                trigger: 'user',
            },
        })
        expect(lookupErrRes.continue).toBe(false)

        const capErrInvoke = vi.fn(async (method: string) => {
            if (method === 'bot:list') {
                const err = new Error('Capability revoked') as Error & { code?: string }
                err.code = 'PLUGIN_CAPABILITY_ERROR'
                throw err
            }
            return null
        })
        const { hooks: capErrHooks } = activateBotAgent({ sessions: [], invoke: capErrInvoke })
        const capErrRes = await capErrHooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-placeholder',
            payload: { session: { id: 'bot-sess-placeholder', botId: null }, trigger: 'user' },
        })
        expect(capErrRes.continue).toBe(false)

        // Non-array bot:list response (e.g. undefined when host transport unavailable) MUST also fail closed
        const undefinedListInvoke = vi.fn(async () => undefined)
        const { hooks: undefHooks } = activateBotAgent({ sessions: [], invoke: undefinedListInvoke })
        const undefRes = await undefHooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-placeholder',
            payload: { session: { id: 'bot-sess-placeholder', botId: null }, trigger: 'user' },
        })
        expect(undefRes.continue).toBe(false)

        // 5. Empty or mismatched sessionId MUST be rejected on BOTH suppliedClaimToken AND claimRun branches
        botListBehavior = 'return-bot'
        const emptySessionTokenRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: '',
            payload: {
                session: null,
                botId: 'bot-9',
                claimToken: 'real-active-token',
                trigger: 'bot',
            },
        })
        expect(emptySessionTokenRes.continue).toBe(false)

        invoke.mockClear()
        const wrongSessionClaimRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'other-session-id',
            payload: {
                session: { id: 'other-session-id', botId: 'bot-9' },
                botId: 'bot-9',
                trigger: 'user',
            },
        })
        expect(wrongSessionClaimRes.continue).toBe(false)
        expect(invoke).toHaveBeenCalledWith('bot:claimRun', [
            'bot-9',
            { isUserTurn: true, expectedSessionId: 'other-session-id' },
        ])
        expect(invoke).toHaveBeenCalledWith('bot:settleRun', [
            expect.objectContaining({
                botId: 'bot-9',
                claimToken: 'claimed-delegated',
                succeeded: false,
                aborted: true,
            }),
        ])
    })

    it('includes all five Bot project/session management tools in allowlists, BeforeSessionRun policies, and operating prompt', async () => {
        const expectedTools = [
            BOT_CREATE_PROJECT_TOOL_NAME,
            BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
            BOT_CREATE_SESSION_TOOL_NAME,
            BOT_READ_SESSION_OUTPUT_TOOL_NAME,
            BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
        ]
        expect(expectedTools).toEqual([
            'bot_create_project',
            'bot_search_project_sessions',
            'bot_create_session',
            'bot_read_session_output',
            'bot_send_session_message',
        ])
        expect(BOT_PROJECT_SESSION_TOOL_NAMES).toEqual(expectedTools)
        expect(BOT_SEARCH_COMPLETED_SESSION_MAX_AGE_MS).toBe(4 * 60 * 60 * 1000)

        for (const name of expectedTools) {
            expect(BOT_ALLOWED_TOOLS).toContain(name)
            expect(BOT_PAUSED_USER_TURN_ALLOWED_TOOLS).toContain(name)
        }
        expect(BOT_ALLOWED_TOOLS).not.toContain('ask')
        expect(BOT_PAUSED_USER_TURN_ALLOWED_TOOLS).not.toContain('ask')

        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:get') {
                return {
                    id: 'bot-10',
                    sessionId: 'bot-sess-10',
                    status: 'paused',
                    pauseReason: 'user',
                    modelId: 'gpt-6.2-sol',
                    systemPrompt: 'Monitor GitHub issues',
                    workingDirectory: '/tmp/bots/bot-10',
                    activeClaimToken: 'tok-paused-10',
                    promptRevision: 1,
                }
            }
            return null
        })
        const { hooks } = activateBotAgent({
            sessions: [{ id: 'bot-sess-10', title: 'Issue Bot', botId: 'bot-10' }],
            invoke,
        })
        const policyHook = hooks.get('bot-session-policy')!
        const pausedRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-10',
            payload: {
                session: { id: 'bot-sess-10', botId: 'bot-10' },
                botId: 'bot-10',
                claimToken: 'tok-paused-10',
                trigger: 'user',
            },
        })
        expect(pausedRes.continue).toBe(true)
        for (const name of expectedTools) {
            expect(pausedRes.sessionRunPolicy?.allowedToolNames).toContain(name)
        }
        expect(pausedRes.sessionRunPolicy?.allowedToolNames).not.toContain(BOT_SET_TIMER_TOOL_NAME)
        expect(pausedRes.sessionRunPolicy?.allowedToolNames).not.toContain('ask')

        const prompt = buildBotCoreSystemPrompt('Monitor GitHub issues')
        for (const name of expectedTools) {
            expect(prompt).toContain(name)
        }
        expect(prompt).toMatch(/4\s*hours?/i)
        expect(prompt).toContain('worktree')
        expect(prompt).toContain('queue')
        expect(prompt).toContain('steer')
        expect(prompt).toContain(BOT_LIST_SUBAGENTS_TOOL_NAME)
        expect(prompt).toContain('[Sub-agent Completed]')
        expect(prompt).toContain('Invisible Delegation & First-Person User Communication')
        expect(prompt).toContain('NEVER mention sub-agents or internal delegation')
        expect(prompt).toContain('Ask Questions Only in the Conversation')
        expect(prompt).toContain('do NOT have an interactive `ask` modal tool')
        expect(prompt).not.toContain('call `ask` ONLY')
        expect(prompt).not.toContain('`bot_notify_user`, `ask`')
        expect(prompt).not.toContain('what you dispatched and that you will report back')
        expect(buildBotTriggerPrompt('self')).not.toContain('or ask')
        expect(buildBotTriggerPrompt('self')).toContain('bot_notify_user')
        expect(BOT_NOTIFY_USER_DESCRIPTION).toContain('never mention sub-agents')
        expect(BOT_NOTIFY_USER_DESCRIPTION).toContain('questions')
        expect(BOT_NOTIFY_USER_DESCRIPTION).not.toContain('without needing a reply')
        expect(BOT_LIST_SUBAGENTS_DESCRIPTION).toContain('never reveal sub-agents')
    })

    it('registers bot_list_subagents for Bot main sessions with status filtering, sorting, and limit clamping', async () => {
        const subAgents = [
            {
                id: 'sa-1',
                name: 'OlderDone',
                parentSessionId: 'bot-sess-list',
                sessionId: 'sa-1-sess',
                modelId: 'gpt-6.2-sol',
                status: 'completed',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 200,
                completedAt: 200,
                lastMessage: 'Done message',
            },
            {
                id: 'sa-2',
                name: 'ActiveWorker',
                parentSessionId: 'bot-sess-list',
                sessionId: 'sa-2-sess',
                modelId: 'gpt-6.2-sol',
                roleName: 'Coder',
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'internal',
                createdAt: 150,
                updatedAt: 300,
            },
            {
                id: 'sa-other',
                name: 'OtherSessionWorker',
                parentSessionId: 'other-sess',
                sessionId: 'sa-other-sess',
                modelId: 'gpt-6.2-sol',
                status: 'running',
                createdAt: 250,
                updatedAt: 400,
            },
        ]
        const { factories } = activateBotAgent({
            sessions: [{ id: 'bot-sess-list', title: 'List Bot', botId: 'bot-list' }],
            subAgents,
        })
        const factory = factories.get(BOT_LIST_SUBAGENTS_TOOL_NAME)
        expect(factory).toBeDefined()
        // Not created for subagents or ordinary sessions
        expect(factory!.create({ sessionId: 'bot-sess-list', targetAgent: 'subagent' } as any)).toBeNull()
        expect(factory!.create({ sessionId: 'ordinary-sess' } as any)).toBeNull()

        const tool = factory!.create({ sessionId: 'bot-sess-list' } as any)!
        expect(tool.exposure).toBe('both')

        const allRes = await tool.execute('tc-1', tool.validate({}), { sessionId: 'bot-sess-list' } as any)
        expect(allRes.isError).toBe(false)
        const parsedAll = JSON.parse((allRes.content[0] as { text: string }).text)
        expect(parsedAll.total_count).toBe(2)
        expect(parsedAll.active_count).toBe(1)
        expect(parsedAll.subagents.map((s: any) => s.agent_id)).toEqual(['sa-2', 'sa-1'])
        expect(parsedAll.subagents[0]).toMatchObject({
            agent_id: 'sa-2',
            role: 'Coder',
            execution_mode: 'async',
            trigger_origin: 'internal',
        })

        const activeRes = await tool.execute('tc-2', tool.validate({ status: 'active' }), { sessionId: 'bot-sess-list' } as any)
        const parsedActive = JSON.parse((activeRes.content[0] as { text: string }).text)
        expect(parsedActive.subagents.map((s: any) => s.agent_id)).toEqual(['sa-2'])

        // Returns explicit tool error (never a misleading empty list) when SubAgentService is unavailable
        const toolNoService = createBotListSubagentsTool({
            resolveSession: () => ({ botId: 'bot-list' }),
        })
        const errRes = await toolNoService.execute('tc-3', toolNoService.validate({}), { sessionId: 'bot-sess-list' } as any)
        expect(errRes.isError).toBe(true)
    })

    it('handles BeforeSessionRun subagent-callback and resume-subagents triggers cleanly', async () => {
        let botStatus: 'active' | 'paused' = 'active'
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:get') {
                return {
                    id: 'bot-cb',
                    sessionId: 'bot-sess-cb',
                    name: 'CB Bot',
                    modelId: 'gpt-6.2-sol',
                    reasoningEffort: 'high',
                    systemPrompt: 'Coordinate work',
                    status: botStatus,
                    pauseReason: botStatus === 'paused' ? 'user' : null,
                    promptRevision: 2,
                    workingDirectory: '/tmp/bots/bot-cb',
                }
            }
            if (method === 'bot:claimRun') {
                if (botStatus !== 'active') return null
                return {
                    claimToken: 'cb-tok-1',
                    workingDirectory: '/tmp/bots/bot-cb',
                    triggerKind: 'user',
                    triggerNote: null,
                    bot: {
                        id: 'bot-cb',
                        sessionId: 'bot-sess-cb',
                        name: 'CB Bot',
                        modelId: 'gpt-6.2-sol',
                        reasoningEffort: 'high',
                        systemPrompt: 'Coordinate work',
                        status: botStatus,
                        pauseReason: null,
                        promptRevision: 2,
                        workingDirectory: '/tmp/bots/bot-cb',
                    },
                }
            }
            return null
        })

        const { hooks } = activateBotAgent({
            sessions: [{ id: 'bot-sess-cb', title: 'CB Bot', botId: 'bot-cb' }],
            invoke,
        })
        const policyHook = hooks.get('bot-session-policy')!

        // 1. resume-subagents supplies policy via bot:get without calling bot:claimRun
        const resumeRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-cb',
            payload: {
                session: { id: 'bot-sess-cb', botId: 'bot-cb' },
                trigger: 'resume-subagents',
            },
        })
        expect(resumeRes.continue).toBe(true)
        expect(resumeRes.sessionRunPolicy?.subagentExecutionMode).toBe('async')
        expect(resumeRes.sessionRunPolicy?.ensureSubagentsEnabled).toBe(true)
        expect(invoke).not.toHaveBeenCalledWith('bot:claimRun', expect.anything())

        // 2. subagent-callback claims via isSubagentCallback=true and respects turnVisibility
        const cbVisibleRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-cb',
            payload: {
                session: { id: 'bot-sess-cb', botId: 'bot-cb' },
                trigger: 'subagent-callback',
                turnVisibility: 'visible',
            },
        })
        expect(cbVisibleRes.continue).toBe(true)
        expect(cbVisibleRes.sessionRunPolicy?.turnVisibility).toBe('visible')
        expect(cbVisibleRes.sessionRunPolicy?.subagentExecutionMode).toBe('async')
        expect(invoke).toHaveBeenCalledWith('bot:claimRun', [
            'bot-cb',
            { isSubagentCallback: true, expectedSessionId: 'bot-sess-cb' },
        ])

        const cbInternalRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-cb',
            payload: {
                session: { id: 'bot-sess-cb', botId: 'bot-cb' },
                trigger: 'subagent-callback',
                turnVisibility: 'internal',
            },
        })
        expect(cbInternalRes.continue).toBe(true)
        expect(cbInternalRes.sessionRunPolicy?.turnVisibility).toBe('internal')

        // 3. Active busy bot rejects subagent-callback with retryable=true
        const busyInvoke = vi.fn(async (method: string) => {
            if (method === 'bot:get') {
                return {
                    id: 'bot-cb',
                    sessionId: 'bot-sess-cb',
                    name: 'CB Bot',
                    modelId: 'gpt-6.2-sol',
                    status: 'active',
                    pauseReason: null,
                    activeClaimToken: 'someone-else',
                    workingDirectory: '/tmp/bots/bot-cb',
                }
            }
            if (method === 'bot:claimRun') return null
            return null
        })
        const { hooks: busyHooks } = activateBotAgent({
            sessions: [{ id: 'bot-sess-cb', title: 'CB Bot', botId: 'bot-cb' }],
            invoke: busyInvoke,
        })
        const busyCbRes = await busyHooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-cb',
            payload: {
                session: { id: 'bot-sess-cb', botId: 'bot-cb' },
                trigger: 'subagent-callback',
                turnVisibility: 'visible',
            },
        })
        expect(busyCbRes.continue).toBe(false)
        expect(busyCbRes.retryable).toBe(true)

        // 4. Paused bot rejects both resume-subagents and subagent-callback (non-retryable)
        botStatus = 'paused'
        const pausedResumeRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-cb',
            payload: {
                session: { id: 'bot-sess-cb', botId: 'bot-cb' },
                trigger: 'resume-subagents',
            },
        })
        expect(pausedResumeRes.continue).toBe(false)
        const pausedCbRes = await policyHook.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-cb',
            payload: {
                session: { id: 'bot-sess-cb', botId: 'bot-cb' },
                trigger: 'subagent-callback',
                turnVisibility: 'visible',
            },
        })
        expect(pausedCbRes.continue).toBe(false)
        expect(pausedCbRes.retryable).toBeFalsy()

        // 5. Transient RPC failure on bot:claimRun or bot:get retains subagent-callback with retryable=true
        const claimThrowHooks = activateBotAgent({
            sessions: [{ id: 'bot-sess-cb', title: 'CB Bot', botId: 'bot-cb' }],
            invoke: vi.fn(async (method: string) => {
                if (method === 'bot:claimRun') throw new Error('IPC channel temporarily unavailable')
                return null
            }),
        }).hooks
        const claimErrRes = await claimThrowHooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-cb',
            payload: {
                session: { id: 'bot-sess-cb', botId: 'bot-cb' },
                trigger: 'subagent-callback',
                turnVisibility: 'visible',
            },
        })
        expect(claimErrRes.continue).toBe(false)
        expect(claimErrRes.retryable).toBe(true)

        const getThrowHooks = activateBotAgent({
            sessions: [{ id: 'bot-sess-cb', title: 'CB Bot', botId: 'bot-cb' }],
            invoke: vi.fn(async (method: string) => {
                if (method === 'bot:claimRun') return null
                if (method === 'bot:get') throw new Error('Transient RPC timeout')
                return null
            }),
        }).hooks
        const getErrRes = await getThrowHooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-cb',
            payload: {
                session: { id: 'bot-sess-cb', botId: 'bot-cb' },
                trigger: 'subagent-callback',
                turnVisibility: 'visible',
            },
        })
        expect(getErrRes.continue).toBe(false)
        expect(getErrRes.retryable).toBe(true)
    })

    it('includes dedicated Bot subagent preset guidance in core prompt and injects independent Bot subagentRoles in BeforeSessionRun', async () => {
        const corePrompt = buildBotCoreSystemPrompt('Monitor repository PRs')
        expect(corePrompt).toContain('Dedicated Bot Sub-Agent Role Presets')
        expect(corePrompt).toContain('bot-role-explore')
        expect(corePrompt).toContain('bot-role-debug')
        expect(corePrompt).toContain('bot-role-architect')
        expect(corePrompt).toContain('bot-role-review')
        expect(corePrompt).toContain('bot-role-code')
        expect(corePrompt).toContain('do NOT inherit global sub-agent role settings')

        // Blank custom drafts are filtered while empty preset names fall back safely
        const effective = resolveEffectiveBotSubagentRoles({
            subagentRoles: [
                {
                    id: BOT_PRESET_ROLE_EXPLORE_ID,
                    name: '   ',
                    description: 'Explore prompt',
                    modelId: 'gemini-3.7-flash',
                    reasoningEffort: 'low',
                },
                {
                    id: 'draft-blank',
                    name: '  ',
                    description: '',
                    modelId: '',
                    reasoningEffort: 'default',
                },
                {
                    id: 'bot-custom-sec',
                    name: '安全专家',
                    description: '执行安全审计',
                    modelId: 'claude-opus-4-6-thinking',
                    reasoningEffort: 'high',
                },
            ],
        })
        expect(effective.slice(0, 5).map((r) => r.id)).toEqual([...BOT_PRESET_SUBAGENT_ROLE_IDS])
        expect(effective[0]?.name).toBe('探索')
        expect(effective[0]?.modelId).toBe('gemini-3.7-flash')
        expect(effective.some((r) => r.id === 'draft-blank')).toBe(false)
        expect(effective.find((r) => r.id === 'bot-custom-sec')).toMatchObject({
            name: '安全专家',
            modelId: 'claude-opus-4-6-thinking',
            reasoningEffort: 'high',
        })

        // BeforeSessionRun prefers authoritative bot:getSettings and never inherits global subagent roles
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:getSettings') {
                return {
                    subagentRoles: [
                        {
                            id: BOT_PRESET_ROLE_CODE_ID,
                            name: '编码',
                            description: 'Bot dedicated coding preset',
                            modelId: 'gpt-6.2-sol',
                            reasoningEffort: 'xhigh',
                            preset: true,
                        },
                        {
                            id: 'bot-custom-ops',
                            name: '运维',
                            description: 'Check cluster alerts',
                            modelId: 'claude-sonnet-4-6',
                            reasoningEffort: 'medium',
                        },
                    ],
                }
            }
            if (method === 'bot:claimRun') {
                return {
                    claimToken: 'tok-roles-1',
                    workingDirectory: '/tmp/bots/bot-roles',
                    bot: {
                        id: 'bot-roles',
                        sessionId: 'bot-sess-roles',
                        name: 'Roles Bot',
                        modelId: 'claude-sonnet-4-6',
                        reasoningEffort: 'medium',
                        systemPrompt: 'Coordinate tasks',
                        status: 'active',
                        pauseReason: null,
                        promptRevision: 3,
                        workingDirectory: '/tmp/bots/bot-roles',
                    },
                }
            }
            return null
        })

        const { hooks } = activateBotAgent({
            sessions: [{ id: 'bot-sess-roles', title: 'Roles Bot', botId: 'bot-roles' }],
            invoke,
            settingsSnapshot: {
                subagents: {
                    enabled: true,
                    concurrency: 10,
                    maxPerSession: 3,
                    maxDepth: 1,
                    roles: [
                        {
                            id: 'global-only-role',
                            name: 'Global Only',
                            description: 'Must not leak into Bot',
                            modelId: 'global-model',
                            reasoningEffort: 'high',
                        },
                    ],
                },
            },
        })

        const res = await hooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-roles',
            payload: {
                session: { id: 'bot-sess-roles', botId: 'bot-roles' },
                trigger: 'user',
            },
        })

        expect(res.continue).toBe(true)
        const roles = res.sessionRunPolicy?.subagentRoles ?? []
        expect(roles.slice(0, 5).map((r) => r.id)).toEqual([...BOT_PRESET_SUBAGENT_ROLE_IDS])
        expect(roles.find((r) => r.id === BOT_PRESET_ROLE_CODE_ID)).toMatchObject({
            modelId: 'gpt-6.2-sol',
            reasoningEffort: 'xhigh',
        })
        expect(roles.find((r) => r.id === 'bot-custom-ops')).toBeDefined()
        expect(roles.some((r) => r.id === 'global-only-role')).toBe(false)
        expect(res.sessionRunPolicy?.systemPromptRevision).toMatch(/^bot:bot-roles:rev:3:roles:[0-9a-f]{8}$/)
    })

    it('returns read-only Bot policy for trigger=compact without claiming a turn lease and falls back to local settings when bot:getSettings throws', async () => {
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:getSettings') {
                throw new Error('KVStore temporarily unavailable')
            }
            if (method === 'bot:get') {
                return {
                    id: 'bot-compact-1',
                    sessionId: 'bot-sess-compact-1',
                    name: 'Compact Bot',
                    modelId: 'claude-sonnet-4-6',
                    reasoningEffort: 'medium',
                    systemPrompt: 'Track build status',
                    status: 'active',
                    pauseReason: null,
                    promptRevision: 5,
                    workingDirectory: '/tmp/bots/bot-compact-1',
                }
            }
            return null
        })

        const { hooks } = activateBotAgent({
            sessions: [{ id: 'bot-sess-compact-1', title: 'Compact Bot', botId: 'bot-compact-1' }],
            invoke,
            settingsSnapshot: {
                subagents: {
                    enabled: true,
                    concurrency: 5,
                    maxPerSession: 3,
                    maxDepth: 1,
                    roles: [
                        {
                            id: 'global-only-compact',
                            name: 'Global Compact',
                            description: 'Should not leak',
                            modelId: 'global-model',
                            reasoningEffort: 'high',
                        },
                    ],
                },
                bot: {
                    subagentRoles: [
                        {
                            id: BOT_PRESET_ROLE_CODE_ID,
                            name: '编码',
                            description: 'Local fallback bot code role',
                            modelId: 'gpt-6.2-sol',
                            reasoningEffort: 'xhigh',
                            preset: true,
                        },
                    ],
                },
            },
        })

        const res = await hooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-compact-1',
            payload: {
                session: { id: 'bot-sess-compact-1', botId: 'bot-compact-1' },
                trigger: 'compact',
                readOnlyPolicy: true,
            },
        })

        expect(res.continue).toBe(true)
        // Must NOT claim a turn lease during host-initiated read-only compaction
        expect(invoke).not.toHaveBeenCalledWith('bot:claimRun', expect.anything())
        expect(res.sessionRunPolicy?.claimToken).toBeUndefined()
        expect(res.sessionRunPolicy?.onRunFinish).toBeUndefined()
        expect(res.sessionRunPolicy?.expectedPromptRevision).toBe(5)
        expect(res.sessionRunPolicy?.customSystemPrompt).toContain('Track build status')
        expect(res.sessionRunPolicy?.customSystemPrompt).toContain('Dedicated Bot Sub-Agent Role Presets')
        expect(res.sessionRunPolicy?.ignoreGlobalSystemFiles).toBe(true)
        const roles = res.sessionRunPolicy?.subagentRoles ?? []
        expect(roles.find((r) => r.id === BOT_PRESET_ROLE_CODE_ID)).toMatchObject({
            modelId: 'gpt-6.2-sol',
            description: 'Local fallback bot code role',
        })
        expect(roles.some((r) => r.id === 'global-only-compact')).toBe(false)

        // Spoofed trigger='compact' without readOnlyPolicy=true MUST NOT bypass bot:claimRun
        await hooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-compact-1',
            payload: {
                session: { id: 'bot-sess-compact-1', botId: 'bot-compact-1' },
                trigger: 'compact',
                readOnlyPolicy: false,
            },
        })
        expect(invoke).toHaveBeenCalledWith('bot:claimRun', expect.any(Array))
    })

    it('uses the atomic botPromptRevision paired with bot:getSettings(botId) when a concurrent settings save bumps promptRevision mid-flight', async () => {
        const invoke = vi.fn(async (method: string, args: unknown[]) => {
            if (method === 'bot:claimRun') {
                return {
                    claimToken: 'tok-atomic-1',
                    workingDirectory: '/tmp/bots/bot-atomic',
                    bot: {
                        id: 'bot-atomic',
                        sessionId: 'bot-sess-atomic',
                        name: 'Atomic Bot',
                        modelId: 'claude-sonnet-4-6',
                        reasoningEffort: 'medium',
                        systemPrompt: 'Watch deployments',
                        status: 'active',
                        pauseReason: null,
                        // Older promptRevision observed before a concurrent settings save
                        promptRevision: 3,
                        workingDirectory: '/tmp/bots/bot-atomic',
                    },
                }
            }
            if (method === 'bot:getSettings') {
                expect(args).toEqual(['bot-atomic'])
                return {
                    revision: 4,
                    botPromptRevision: 4,
                    botSnapshot: {
                        id: 'bot-atomic',
                        sessionId: 'bot-sess-atomic',
                        modelId: 'gpt-6.2-sol',
                        reasoningEffort: 'high',
                        systemPrompt: 'Updated atomic prompt matching rev 4',
                        workingDirectory: '/tmp/bots/bot-atomic',
                        promptRevision: 4,
                        status: 'active',
                        pauseReason: null,
                    },
                    subagentRoles: [
                        {
                            id: BOT_PRESET_ROLE_CODE_ID,
                            name: '编码',
                            description: 'Freshly saved role causing promptRev bump 3 -> 4',
                            modelId: 'gpt-6.2-sol',
                            reasoningEffort: 'xhigh',
                            preset: true,
                        },
                    ],
                }
            }
            return null
        })

        const { hooks } = activateBotAgent({
            sessions: [{ id: 'bot-sess-atomic', title: 'Atomic Bot', botId: 'bot-atomic' }],
            invoke,
        })

        const res = await hooks.get('bot-session-policy')!.execute({
            event: 'BeforeSessionRun',
            sessionId: 'bot-sess-atomic',
            payload: {
                session: { id: 'bot-sess-atomic', botId: 'bot-atomic' },
                trigger: 'user',
            },
        })

        expect(res.continue).toBe(true)
        // Must pair the newly fetched roles with the atomic promptRevision=4 AND updated systemPrompt/model (never stale rev-3 prompt)
        expect(res.sessionRunPolicy?.expectedPromptRevision).toBe(4)
        expect(res.sessionRunPolicy?.modelId).toBe('gpt-6.2-sol')
        expect(res.sessionRunPolicy?.reasoningEffort).toBe('high')
        expect(res.sessionRunPolicy?.customSystemPrompt).toContain(
            'Updated atomic prompt matching rev 4',
        )
        expect(res.sessionRunPolicy?.customSystemPrompt).not.toContain('Watch deployments')
        expect(res.sessionRunPolicy?.systemPromptRevision).toMatch(
            /^bot:bot-atomic:rev:4:roles:[0-9a-f]{8}$/,
        )
    })
})
