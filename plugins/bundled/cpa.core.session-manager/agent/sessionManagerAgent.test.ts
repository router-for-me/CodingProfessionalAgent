import { describe, expect, it, vi } from 'vitest'
import { createPluginTestHarness } from '@cpa/plugin-sdk'
import type { HostServices, SessionItem, ToolExecutionContext } from '@cpa/plugin-api'
import { sessionManagerAgentEntry } from './index.js'
import {
    createSetSessionTitleTool,
    hasPriorTitleToolCall,
    validateSetSessionTitleArgs,
    SET_SESSION_TITLE_TOOL_NAME,
    SET_SESSION_TITLE_DESCRIPTION,
} from './sessionTitle.js'
import {
    createSessionSearchTool,
    createSessionCreateTool,
    parseTimestamp,
    resolveTimeRange,
    SESSION_SEARCH_TOOL_NAME,
    CREATE_SESSION_TOOL_NAME,
} from './sessionTools.js'
import manifest from '../manifest.json' with { type: 'json' }

describe('cpa.core.session-manager agent entry', () => {
    it('registers tool factories on activation', async () => {
        const harness = createPluginTestHarness(sessionManagerAgentEntry, {
            manifest,
        })

        await harness.activate()

        const tools = harness.getRegistered('tool-factory')
        expect(tools.map((t) => t.id).sort()).toEqual([
            'session_create',
            'session_search',
            'title',
        ])

        const sessionSearchFactory = tools.find((t) => t.id === 'session_search')?.value as any
        const createSessionFactory = tools.find((t) => t.id === 'session_create')?.value as any
        const setTitleFactory = tools.find((t) => t.id === 'title')?.value as any

        expect(sessionSearchFactory.requiresScheduledSession).toBe(true)
        expect(createSessionFactory.requiresScheduledSession).toBe(true)
        expect(setTitleFactory.requiresScheduledSession).toBeUndefined()

        // Non-scheduled session context returns undefined (tools not injected)
        const nonScheduledCtx = {
            sessionId: 'sess_normal',
            services: {
                sessions: {
                    getSnapshot: () => [{ id: 'sess_normal', scheduleId: undefined }],
                },
            },
        }
        expect(await sessionSearchFactory.create(nonScheduledCtx)).toBeUndefined()
        expect(await createSessionFactory.create(nonScheduledCtx)).toBeUndefined()

        // Scheduled session context returns the concrete tool
        const scheduledCtx = {
            scheduleId: 'sched_123',
            sessionId: 'sess_sched',
        }
        const createdSearchTool = await sessionSearchFactory.create(scheduledCtx)
        const createdNewSessionTool = await createSessionFactory.create(scheduledCtx)
        expect(createdSearchTool).toBeDefined()
        expect(createdSearchTool.name).toBe('session_search')
        expect(createdNewSessionTool).toBeDefined()
        expect(createdNewSessionTool.name).toBe('session_create')
    })

    describe('set_session_title tool', () => {
        it('has valid metadata and parameter validation', () => {
            const tool = createSetSessionTitleTool()
            expect(tool.name).toBe(SET_SESSION_TITLE_TOOL_NAME)
            expect(tool.label).toBe(SET_SESSION_TITLE_TOOL_NAME)
            expect(tool.description).toBe(SET_SESSION_TITLE_DESCRIPTION)
            expect(tool.parameters).toBeDefined()

            expect(() => tool.validate(null)).toThrow()
            expect(() => tool.validate({ title: '' })).toThrow()
            expect(() => tool.validate({ title: '   ' })).toThrow()
            expect(() => tool.validate({ title: 123 })).toThrow()
            expect(() => tool.validate({ title: 'Valid Title', extra: 123 })).toThrow()
            expect(tool.validate({ title: '  Valid Title  ' })).toEqual({ title: 'Valid Title' })
        })

        it('executes via onRename callback without window.electronBridge', async () => {
            const onRename = vi.fn()
            const tool = createSetSessionTitleTool(onRename)

            const result = await tool.execute('call_1', { title: 'Renamed Title' }, {
                sessionId: 'sess_123',
            } as ToolExecutionContext)

            expect(onRename).toHaveBeenCalledWith('sess_123', 'Renamed Title')
            expect(result.isError).toBe(false)
            expect(result.details).toEqual({ title: 'Renamed Title' })
        })

        it('executes via services.sessions.update without window.electronBridge', async () => {
            const updateSession = vi.fn().mockResolvedValue(undefined)
            const mockServices = {
                sessions: {
                    update: updateSession,
                },
            } as unknown as HostServices

            const tool = createSetSessionTitleTool({ services: mockServices })

            const result = await tool.execute('call_2', { title: 'Updated Title' }, {
                sessionId: 'sess_456',
                services: mockServices,
            } as ToolExecutionContext)

            expect(updateSession).toHaveBeenCalledWith('sess_456', { title: 'Updated Title' })
            expect(result.isError).toBe(false)
        })

        it('executes via capabilityClient without window.electronBridge', async () => {
            const invoke = vi.fn().mockResolvedValue(true)
            const mockCapClient = {
                has: () => true,
                invoke,
                subscribe: () => () => {},
            }

            const tool = createSetSessionTitleTool({ capabilityClient: mockCapClient as any })

            const result = await tool.execute('call_3', { title: 'Cap Title' }, {
                sessionId: 'sess_789',
            } as ToolExecutionContext)

            expect(invoke).toHaveBeenCalledWith('session:setMeta', [{ id: 'sess_789', title: 'Cap Title' }])
            expect(result.isError).toBe(false)
        })

        it('updates both in-memory renameSession and capabilityClient session:setMeta when both are provided', async () => {
            const renameSession = vi.fn()
            const invoke = vi.fn().mockResolvedValue(true)
            const mockServices = {
                sessions: {
                    renameSession,
                },
            } as unknown as HostServices
            const mockCapClient = {
                has: () => true,
                invoke,
                subscribe: () => () => {},
            }

            const tool = createSetSessionTitleTool({
                services: mockServices,
                capabilityClient: mockCapClient as any,
            })

            const result = await tool.execute('call_4', { title: 'Synced Web Title' }, {
                sessionId: 'sess_web',
            } as ToolExecutionContext)

            expect(renameSession).toHaveBeenCalledWith('sess_web', 'Synced Web Title')
            expect(invoke).toHaveBeenCalledWith('session:setMeta', [{ id: 'sess_web', title: 'Synced Web Title' }])
            expect(result.isError).toBe(false)
        })

        it('keeps title tool callable as a no-op when preserveTitle is true', async () => {
            const onRename = vi.fn()
            const renameSession = vi.fn()
            const update = vi.fn().mockResolvedValue(undefined)
            const invoke = vi.fn().mockResolvedValue(true)
            const mockServices = {
                sessions: {
                    renameSession,
                    update,
                },
            } as unknown as HostServices
            const mockCapClient = {
                has: () => true,
                invoke,
                subscribe: () => () => {},
            }

            const tool = createSetSessionTitleTool({
                onRename,
                services: mockServices,
                capabilityClient: mockCapClient as any,
                preserveTitle: true,
            })

            const result = await tool.execute('call_preserve', { title: 'Auto Renamed' }, {
                sessionId: 'sess_keep',
                services: mockServices,
            } as ToolExecutionContext)

            expect(result.isError).toBe(false)
            expect(result.details).toMatchObject({ title: 'Auto Renamed', preserved: true })
            expect(onRename).not.toHaveBeenCalled()
            expect(renameSession).not.toHaveBeenCalled()
            expect(update).not.toHaveBeenCalled()
            expect(invoke).not.toHaveBeenCalled()

            // Also verify via sessionManagerAgentEntry tool factory
            const harness = createPluginTestHarness(sessionManagerAgentEntry, { manifest })
            await harness.activate()
            const setTitleFactory = harness
                .getRegistered('tool-factory')
                .find((t) => t.id === 'title')?.value as any
            const factoryTool = await setTitleFactory.create({
                sessionId: 'sess_keep_2',
                preserveTitle: true,
                onRename,
                services: mockServices,
            })
            const factoryResult = await factoryTool.execute(
                'call_preserve_2',
                { title: 'Factory Renamed' },
                { sessionId: 'sess_keep_2', services: mockServices } as ToolExecutionContext,
            )
            expect(factoryResult.isError).toBe(false)
            expect(factoryResult.details).toMatchObject({ preserved: true })
            expect(onRename).not.toHaveBeenCalled()
            expect(renameSession).not.toHaveBeenCalled()
            expect(update).not.toHaveBeenCalled()
        })

        it('applies title only once per session on the same tool instance and isolates across sessions', async () => {
            const onRename = vi.fn()
            const invoke = vi.fn().mockResolvedValue(true)
            const mockCapClient = {
                has: () => true,
                invoke,
                subscribe: () => () => {},
            }

            const tool = createSetSessionTitleTool({
                onRename,
                capabilityClient: mockCapClient as any,
            })

            const first = await tool.execute('call_a1', { title: 'First Title' }, {
                sessionId: 'sess_once_a',
            } as ToolExecutionContext)
            expect(first.isError).toBe(false)
            expect(first.details).toEqual({ title: 'First Title' })
            expect(onRename).toHaveBeenCalledTimes(1)
            expect(onRename).toHaveBeenCalledWith('sess_once_a', 'First Title')
            expect(invoke).toHaveBeenCalledTimes(1)

            const second = await tool.execute('call_a2', { title: 'Second Title' }, {
                sessionId: 'sess_once_a',
            } as ToolExecutionContext)
            expect(second.isError).toBe(false)
            expect(second.details).toEqual({ title: 'Second Title', alreadySet: true })
            expect(second.content[0]).toEqual({
                type: 'text',
                text: 'Session title has already been set for this session and was not changed.',
            })
            expect(onRename).toHaveBeenCalledTimes(1)
            expect(invoke).toHaveBeenCalledTimes(1)

            // A different session can still set its title once
            const otherFirst = await tool.execute('call_b1', { title: 'Other Session' }, {
                sessionId: 'sess_once_b',
            } as ToolExecutionContext)
            expect(otherFirst.isError).toBe(false)
            expect(otherFirst.details).toEqual({ title: 'Other Session' })
            expect(onRename).toHaveBeenCalledTimes(2)
            expect(onRename).toHaveBeenLastCalledWith('sess_once_b', 'Other Session')
            expect(invoke).toHaveBeenCalledTimes(2)
        })

        it('serializes concurrent title calls in the same session so only the first takes effect', async () => {
            let releaseFirst!: () => void
            const firstGate = new Promise<void>((resolve) => {
                releaseFirst = resolve
            })
            const update = vi.fn().mockImplementation(async () => {
                await firstGate
            })
            const renameSession = vi.fn()
            const mockServices = {
                sessions: { renameSession, update },
            } as unknown as HostServices

            const tool = createSetSessionTitleTool({ services: mockServices })

            const p1 = tool.execute('call_par_1', { title: 'Winner Title' }, {
                sessionId: 'sess_parallel',
            } as ToolExecutionContext)
            const p2 = tool.execute('call_par_2', { title: 'Loser Title' }, {
                sessionId: 'sess_parallel',
            } as ToolExecutionContext)

            releaseFirst()
            const [r1, r2] = await Promise.all([p1, p2])

            expect(r1.isError).toBe(false)
            expect(r1.details).toEqual({ title: 'Winner Title' })
            expect(r2.isError).toBe(false)
            expect(r2.details).toEqual({ title: 'Loser Title', alreadySet: true })
            expect(renameSession).toHaveBeenCalledTimes(1)
            expect(renameSession).toHaveBeenCalledWith('sess_parallel', 'Winner Title')
            expect(update).toHaveBeenCalledTimes(1)
            expect(update).toHaveBeenCalledWith('sess_parallel', { title: 'Winner Title' })
        })

        it('ignores a second call across separate turn tool instances created by sessionManagerAgentEntry', async () => {
            const renameSession = vi.fn()
            const update = vi.fn().mockResolvedValue(undefined)
            const mockServices = {
                sessions: { renameSession, update },
            } as unknown as HostServices

            const harness = createPluginTestHarness(sessionManagerAgentEntry, { manifest })
            await harness.activate()
            const setTitleFactory = harness
                .getRegistered('tool-factory')
                .find((t) => t.id === 'title')?.value as any

            const turn1Tool = await setTitleFactory.create({
                sessionId: 'sess_multi_turn',
                services: mockServices,
            })
            const turn2Tool = await setTitleFactory.create({
                sessionId: 'sess_multi_turn',
                services: mockServices,
            })

            const r1 = await turn1Tool.execute('call_t1', { title: 'Turn One Title' }, {
                sessionId: 'sess_multi_turn',
            } as ToolExecutionContext)
            const r2 = await turn2Tool.execute('call_t2', { title: 'Turn Two Title' }, {
                sessionId: 'sess_multi_turn',
            } as ToolExecutionContext)

            expect(r1.isError).toBe(false)
            expect(r1.details).toEqual({ title: 'Turn One Title' })
            expect(r2.isError).toBe(false)
            expect(r2.details).toEqual({ title: 'Turn Two Title', alreadySet: true })
            expect(renameSession).toHaveBeenCalledTimes(1)
            expect(update).toHaveBeenCalledTimes(1)

            await harness.deactivate()
        })

        it('ignores title call after restart when in-memory session entries contain a prior direct or nested title call', async () => {
            const renameSession = vi.fn()
            const update = vi.fn().mockResolvedValue(undefined)
            const loadSessionEntries = vi.fn().mockResolvedValue([])

            // Direct toolResult (including legacy set_session_title)
            const directServices = {
                sessions: {
                    renameSession,
                    update,
                    getEntriesBySession: () => ({
                        sess_reloaded_direct: [
                            { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'hi' }] },
                            {
                                kind: 'toolResult',
                                id: 'tr1',
                                toolCallId: 'call_prev',
                                toolName: 'title',
                                isError: false,
                                content: [{ type: 'text', text: 'Session title successfully set to "Old".' }],
                            },
                        ],
                        sess_reloaded_legacy: [
                            {
                                kind: 'toolResult',
                                id: 'tr_legacy',
                                toolCallId: 'call_legacy',
                                toolName: 'set_session_title',
                                isError: false,
                                content: [{ type: 'text', text: 'ok' }],
                            },
                        ],
                        sess_reloaded_nested: [
                            {
                                kind: 'toolResult',
                                id: 'tr_exec',
                                toolCallId: 'call_exec',
                                toolName: 'exec',
                                isError: false,
                                displayMetadata: {
                                    nestedTools: [
                                        { id: 'nested_1', name: 'title', status: 'done', result: 'ok' },
                                    ],
                                },
                                content: [{ type: 'text', text: 'done' }],
                            },
                        ],
                    }),
                },
            } as unknown as HostServices

            const freshTool = createSetSessionTitleTool({
                services: directServices,
                loadSessionEntries,
            })

            for (const sid of ['sess_reloaded_direct', 'sess_reloaded_legacy', 'sess_reloaded_nested']) {
                const res = await freshTool.execute(`call_new_${sid}`, { title: 'Overwrite Attempt' }, {
                    sessionId: sid,
                } as ToolExecutionContext)
                expect(res.isError).toBe(false)
                expect(res.details).toEqual({ title: 'Overwrite Attempt', alreadySet: true })
            }

            expect(renameSession).not.toHaveBeenCalled()
            expect(update).not.toHaveBeenCalled()
            expect(loadSessionEntries).not.toHaveBeenCalled()
        })

        it('checks persisted session:get entries on cold restart when in-memory entries are absent', async () => {
            const registeredFactories: any[] = []
            const invoke = vi.fn(async (method: string, args?: unknown[]) => {
                if (method === 'session:get' && args?.[0] === 'sess_persisted') {
                    return {
                        id: 'sess_persisted',
                        entries: [
                            {
                                kind: 'toolResult',
                                toolCallId: 'call_persisted_1',
                                toolName: 'title',
                                isError: false,
                                content: [{ type: 'text', text: 'Session title successfully set to "Saved".' }],
                            },
                        ],
                    }
                }
                return true
            })
            const context: any = {
                manifest,
                generation: 1,
                capabilities: new Set(manifest.capabilities),
                capabilityClient: { has: () => true, invoke, subscribe: () => () => {} },
                register: vi.fn((reg: any) => {
                    if (reg.kind === 'tool-factory') {
                        registeredFactories.push(reg.value)
                    }
                    return () => {}
                }),
                getService: vi.fn(() => undefined),
            }

            await sessionManagerAgentEntry.activate(context)
            const setTitleFactory = registeredFactories.find((f) => f.id === 'title')
            const tool = await setTitleFactory.create({ sessionId: 'sess_persisted' })

            const res = await tool.execute('call_persisted_2', { title: 'New Title' }, {
                sessionId: 'sess_persisted',
            } as ToolExecutionContext)

            expect(res.isError).toBe(false)
            expect(res.details).toEqual({ title: 'New Title', alreadySet: true })
            expect(invoke).toHaveBeenCalledWith('session:get', ['sess_persisted'])
            expect(invoke).not.toHaveBeenCalledWith('session:setMeta', expect.anything())

            // Subsequent call in the same session hits in-memory cache without re-querying session:get
            const res2 = await tool.execute('call_persisted_3', { title: 'Another Title' }, {
                sessionId: 'sess_persisted',
            } as ToolExecutionContext)
            expect(res2.details).toEqual({ title: 'Another Title', alreadySet: true })
            expect(invoke).toHaveBeenCalledTimes(1)

            await sessionManagerAgentEntry.deactivate?.(context)
        })

        it('allows retry when previous attempt failed or when only the current turn assistant toolCall exists', async () => {
            const update = vi
                .fn()
                .mockRejectedValueOnce(new Error('transient persistence failure'))
                .mockResolvedValueOnce(undefined)
            const mockServices = {
                sessions: {
                    update,
                    getEntriesBySession: () => ({
                        sess_retry: [
                            // Current turn assistant entry emitted before tool execution finishes
                            {
                                kind: 'assistant',
                                id: 'a1',
                                content: [{ type: 'toolCall', id: 'call_retry_1', name: 'title', arguments: { title: 'Retry Title' } }],
                            },
                            // Prior failed tool result must not block
                            {
                                kind: 'toolResult',
                                id: 'tr_err',
                                toolCallId: 'call_failed',
                                toolName: 'title',
                                isError: true,
                                content: [{ type: 'text', text: 'title must be a non-empty string' }],
                            },
                            // In-flight or failed nested exec title calls must not block
                            {
                                kind: 'toolResult',
                                id: 'tr_exec_err',
                                toolCallId: 'call_exec_1',
                                toolName: 'exec',
                                isError: false,
                                displayMetadata: {
                                    nestedTools: [
                                        { id: 'nested_err', name: 'title', status: 'error' },
                                        { id: 'nested_run', name: 'title', status: 'running' },
                                    ],
                                },
                            },
                        ],
                    }),
                },
            } as unknown as HostServices

            const tool = createSetSessionTitleTool({ services: mockServices })

            await expect(
                tool.execute('call_retry_1', { title: 'Retry Title' }, {
                    sessionId: 'sess_retry',
                } as ToolExecutionContext),
            ).rejects.toThrow('transient persistence failure')

            // Because the first execution threw, a retry must still succeed
            const succeeded = await tool.execute('call_retry_2', { title: 'Recovered Title' }, {
                sessionId: 'sess_retry',
            } as ToolExecutionContext)
            expect(succeeded.isError).toBe(false)
            expect(succeeded.details).toEqual({ title: 'Recovered Title' })
            expect(update).toHaveBeenCalledTimes(2)

            // Once succeeded, a subsequent call must no longer take effect
            const ignored = await tool.execute('call_retry_3', { title: 'Ignored Title' }, {
                sessionId: 'sess_retry',
            } as ToolExecutionContext)
            expect(ignored.isError).toBe(false)
            expect(ignored.details).toEqual({ title: 'Ignored Title', alreadySet: true })
            expect(update).toHaveBeenCalledTimes(2)
        })

        it('hasPriorTitleToolCall skips matching currentToolCallId and ignores non-title entries', () => {
            expect(hasPriorTitleToolCall(null)).toBe(false)
            expect(hasPriorTitleToolCall([])).toBe(false)
            expect(
                hasPriorTitleToolCall(
                    [
                        { kind: 'toolResult', toolCallId: 'call_cur', toolName: 'title', isError: false },
                        { kind: 'toolResult', toolCallId: 'call_read', toolName: 'read', isError: false },
                    ],
                    'call_cur',
                ),
            ).toBe(false)
            expect(
                hasPriorTitleToolCall(
                    [{ kind: 'toolResult', toolCallId: 'call_prev', toolName: 'title', isError: false }],
                    'call_cur',
                ),
            ).toBe(true)
        })
    })

    describe('time parsing helpers', () => {
        it('parseTimestamp handles epoch ms, string numbers, and ISO strings', () => {
            expect(parseTimestamp(1700000000000)).toBe(1700000000000)
            expect(parseTimestamp('1700000000000')).toBe(1700000000000)
            expect(parseTimestamp('2025-05-01T00:00:00.000Z')).toBe(
                new Date('2025-05-01T00:00:00.000Z').getTime(),
            )
            expect(parseTimestamp(undefined)).toBeUndefined()
            expect(parseTimestamp('invalid-date')).toBeUndefined()
        })

        it('resolveTimeRange computes valid time ranges', () => {
            const today = resolveTimeRange('today')
            expect(today.startMs).toBeDefined()
            expect(today.endMs).toBeDefined()
            expect(today.startMs! <= today.endMs!).toBe(true)

            const past7 = resolveTimeRange('past_7_days')
            expect(past7.startMs).toBeDefined()
            expect(past7.endMs).toBeDefined()
            expect(past7.endMs! - past7.startMs!).toBeCloseTo(7 * 86_400_000, -3)

            expect(resolveTimeRange('all')).toEqual({})
            expect(resolveTimeRange(undefined)).toEqual({})
        })
    })

    describe('session_search tool', () => {
        const mockSessions: SessionItem[] = [
            {
                id: 'sess_alpha',
                title: 'Refactor Authentication Module',
                pinned: false,
                projectId: 'proj_main',
                scheduleId: 'sched_daily',
                createdAt: 1700000000000,
                updatedAt: 1700001000000,
            },
            {
                id: 'sess_beta',
                title: 'Fix Database Lock In SQLite',
                pinned: true,
                projectId: 'proj_main',
                createdAt: 1700002000000,
                updatedAt: 1700003000000,
            },
        ]

        it('rejects execution in non-scheduled sessions', async () => {
            const tool = createSessionSearchTool()
            const result = await tool.execute({ query: 'test' }, {})
            expect(result).toContain('only available in sessions created by scheduled tasks')
        })

        it('returns message when no sessions match in a scheduled session', async () => {
            const mockServices = {
                projects: { getSnapshot: () => [] },
                sessions: { getSnapshot: () => [] },
            } as unknown as HostServices
            const tool = createSessionSearchTool({ services: mockServices })
            const result = await tool.execute({ query: 'non-existent' }, { scheduleId: 'sched_daily' })
            expect(result).toBe('No sessions matched the specified search criteria.')
        })

        it('searches and filters sessions using HostServices in pure Node environment', async () => {
            const mockServices = {
                projects: {
                    getSnapshot: () => [{ id: 'proj_main', name: 'Main App', pinned: false, createdAt: 0, updatedAt: 0 }],
                    list: async () => [{ id: 'proj_main', name: 'Main App', pinned: false, createdAt: 0, updatedAt: 0 }],
                },
                sessions: {
                    getSnapshot: () => mockSessions,
                    list: async () => mockSessions,
                },
            } as unknown as HostServices

            const tool = createSessionSearchTool({ services: mockServices })

            const context = {
                scheduleId: 'sched_daily',
                services: mockServices,
            }

            const result = await tool.execute({ query: 'Database' }, context)
            expect(typeof result).toBe('string')
            expect(result).toContain('Fix Database Lock In SQLite')
            expect(result).toContain('sess_beta')
            expect(result).not.toContain('Refactor Authentication Module')
        })

        it('retrieves single session details by ID via HostServices', async () => {
            const mockServices = {
                projects: {
                    getSnapshot: () => [{ id: 'proj_main', name: 'Main App', pinned: false, createdAt: 0, updatedAt: 0 }],
                },
                sessions: {
                    getSnapshot: () => mockSessions,
                    get: async (id: string) => mockSessions.find((s) => s.id === id),
                },
            } as unknown as HostServices

            const tool = createSessionSearchTool({ services: mockServices })

            const context = {
                scheduleId: 'sched_daily',
                services: mockServices,
            }

            const result = await tool.execute({ sessionId: 'sess_alpha' }, context)
            expect(typeof result).toBe('string')
            expect(result).toContain('Refactor Authentication Module')
            expect(result).toContain('sess_alpha')
            expect(result).toContain('Main App')
        })
    })

    describe('session_create tool', () => {
        it('rejects execution when no scheduleId in context', async () => {
            const tool = createSessionCreateTool()
            const result = await tool.execute({ title: 'Test' }, {})
            expect(result).toContain('only available in sessions created by scheduled tasks')
        })

        it('rejects empty title', async () => {
            const tool = createSessionCreateTool()
            const result = await tool.execute({ title: '' }, { scheduleId: 'sched_daily' })
            expect(result).toContain('session title cannot be empty')
        })

        it('creates a session using HostServices or CapabilityClient in pure Node environment', async () => {
            const updateFn = vi.fn().mockResolvedValue(undefined)
            const mockServices = {
                sessions: {
                    update: updateFn,
                    getSnapshot: () => [],
                },
            } as unknown as HostServices

            const tool = createSessionCreateTool({ services: mockServices })

            const context = {
                scheduleId: 'sched_daily',
                sessionId: 'parent_sess',
                services: mockServices,
            }

            const result = (await tool.execute(
                {
                    title: 'New Subtask Session',
                    projectId: 'proj_1',
                    workLocation: 'worktree',
                },
                context,
            )) as any

            expect(result).toBeDefined()
            expect(result.ok).toBe(true)
            expect(result.title).toBe('New Subtask Session')
            expect(result.scheduleId).toBe('sched_daily')
            expect(result.parentSessionId).toBe('parent_sess')
            expect(updateFn).toHaveBeenCalled()
        })
    })
})
