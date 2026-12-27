import { describe, expect, it, vi } from 'vitest'
import {
    AgentRunServiceToken,
    ChatMessageServiceToken,
    FileSystemServiceToken,
    ModelCatalogServiceToken,
    PersistenceServiceToken,
    ProjectServiceToken,
    SessionServiceToken,
    SettingsServiceToken,
    SubAgentServiceToken,
    type ConversationEntry,
    type PluginCapabilityClient,
    type PluginContext,
    type Project,
    type SessionItem,
    type SubAgentRecord,
    type ToolExecutionContext,
    type ToolFactoryContribution,
} from '@cpa/plugin-api'
import { botAgentEntry } from './index.js'
import {
    BOT_CREATE_PROJECT_TOOL_NAME,
    BOT_CREATE_SESSION_TOOL_NAME,
    BOT_PROJECT_SESSION_TOOL_NAMES,
    BOT_READ_SESSION_OUTPUT_TOOL_NAME,
    BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
    BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
} from '../shared/botTypes.js'
import {
    createBotCreateProjectTool,
    createBotCreateSessionTool,
    createBotReadSessionOutputTool,
    createBotSearchProjectSessionsTool,
    createBotSendSessionMessageTool,
    extractSessionModelOutputs,
} from './botProjectSessionTools.js'

const HOUR_MS = 60 * 60 * 1000
const NOW_MS = 1_750_000_000_000

function parseJsonResult(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }) {
    const text = result.content.find((b) => b.type === 'text')?.text ?? ''
    return JSON.parse(text)
}

interface HarnessOptions {
    projects?: Project[]
    sessions?: SessionItem[]
    subAgents?: SubAgentRecord[]
    entriesBySession?: Record<string, ConversationEntry[]>
    runningSessionIds?: Set<string>
    activeRuns?: Record<string, { sessionId: string; runId: string; clientId: string; status: string; updatedAt: number }>
    resumableSessionIds?: Set<string>
    unfinishedScan?: {
        unfinishedSessionIds?: string[]
        fallbackSessionIds?: string[]
        activeSubAgents?: Array<{ parentSessionId?: string; sessionId?: string }>
    }
    statMap?: Record<string, { isDir: boolean }>
    realPathMap?: Record<string, string>
    models?: Array<{
        id: string
        label: string
        reasoningLevels?: Array<{ id: string; requestValue: string }>
    }>
    defaultModelId?: string
    defaultReasoningLevel?: string
    sendResult?: string | null | Error
    compactingSessionIds?: Set<string>
    failRealPathFor?: Set<string>
    failSessionGetFor?: Set<string>
    botStatus?: { status: 'active' | 'paused'; pauseReason?: 'user' | 'consecutive_failures' | null }
}

function createHarness(opts: HarnessOptions = {}) {
    const projects: Project[] = [...(opts.projects ?? [])]
    const sessions: SessionItem[] = [...(opts.sessions ?? [])]
    const subAgents: SubAgentRecord[] = [...(opts.subAgents ?? [])]
    const entriesBySession: Record<string, ConversationEntry[]> = { ...(opts.entriesBySession ?? {}) }
    const runningSessionIds = opts.runningSessionIds ?? new Set<string>()
    const activeRuns = opts.activeRuns ?? {}
    const resumableSessionIds = opts.resumableSessionIds ?? new Set<string>()

    const saveProject = vi.fn(async (project: Project) => {
        const idx = projects.findIndex((p) => p.id === project.id)
        if (idx >= 0) {
            projects[idx] = project
        } else {
            projects.unshift(project)
        }
    })
    const createSession = vi.fn((input: any) => {
        const id = input?.id ?? `sess_created_${sessions.length + 1}`
        sessions.unshift({
            id,
            title: input?.title ?? 'Untitled',
            projectId: input?.projectId,
            branch: input?.branch,
            workLocation: input?.workLocation,
            environmentId: input?.environmentId,
            modelId: input?.modelId,
            reasoningEffort: input?.reasoningEffort,
            pinned: false,
            createdAt: NOW_MS,
            updatedAt: NOW_MS,
        })
        return id
    })
    const ensureSessionLoaded = vi.fn(async (_sessionId: string) => {})
    const flushPersistence = vi.fn(async () => {})
    const schedulePersist = vi.fn()
    const sendAgentRun = vi.fn(async (payload: any) => {
        if (opts.sendResult instanceof Error) {
            throw opts.sendResult
        }
        if (opts.sendResult !== undefined) {
            return opts.sendResult
        }
        return payload.sessionId
    })

    const invoke = vi.fn(async (method: string, args?: unknown[]) => {
        if (method === 'bot:get') {
            return {
                id: 'bot-1',
                sessionId: 'bot-sess-1',
                status: opts.botStatus?.status ?? 'active',
                pauseReason: opts.botStatus?.pauseReason ?? null,
            }
        }
        if (method === 'native:stat') {
            const p = String(args?.[0] ?? '')
            const found = opts.statMap?.[p]
            if (!found) {
                throw new Error(`ENOENT: no such file or directory, stat '${p}'`)
            }
            return { name: p.split('/').pop() ?? p, isDir: found.isDir, size: 0, modTime: NOW_MS }
        }
        if (method === 'native:realPath') {
            const p = String(args?.[0] ?? '')
            if (opts.failRealPathFor?.has(p)) {
                throw new Error(`EACCES: realpath failed for ${p}`)
            }
            return opts.realPathMap?.[p] ?? p
        }
        if (method === 'session:findUnfinished') {
            return {
                unfinishedSessionIds: opts.unfinishedScan?.unfinishedSessionIds ?? [],
                fallbackSessionIds: opts.unfinishedScan?.fallbackSessionIds ?? [],
                activeSubAgents: opts.unfinishedScan?.activeSubAgents ?? [],
            }
        }
        if (method === 'session:get') {
            const sid = String(args?.[0] ?? '')
            if (opts.failSessionGetFor?.has(sid)) {
                throw new Error(`SQLITE_IOERR: failed reading ${sid}`)
            }
            return {
                id: sid,
                entries: entriesBySession[sid] ?? [],
            }
        }
        return null
    })

    const capabilityClient: PluginCapabilityClient = {
        has: () => true,
        invoke,
        subscribe: vi.fn(() => () => {}),
    }

    const services = {
        projects: {
            getSnapshot: () => projects,
            list: async () => projects,
            save: saveProject,
            remove: vi.fn(async () => {}),
        },
        sessions: {
            getSnapshot: () => sessions,
            list: async () => sessions,
            get: async (id: string) => sessions.find((s) => s.id === id),
            create: createSession,
            update: vi.fn(async () => {}),
            broadcastRunStatus: vi.fn(async () => {}),
            getActiveRun: (id: string) => activeRuns[id] as any,
            getCurrentSessionId: () => 'active-ui-session',
        },
        chatMessages: {
            getDisplayMessages: () => [],
            getEntries: (id: string) => entriesBySession[id] ?? [],
            replaceSessionEntries: vi.fn(),
            ensureSessionLoaded,
            schedulePersist,
            isSessionResumable: (id: string) => resumableSessionIds.has(id),
            isCompacting: (id: string) => opts.compactingSessionIds?.has(id) ?? false,
        },
        agentRun: {
            send: sendAgentRun,
            stop: vi.fn(),
            abort: vi.fn(),
            getRunState: (id: string) => ({
                isStreaming: runningSessionIds.has(id),
                activeRunId: runningSessionIds.has(id) ? `run-${id}` : null,
            }),
            subscribeRunState: () => () => {},
        },
        fileSystem: {
            readFile: vi.fn(),
            writeFile: vi.fn(),
            stat: vi.fn(async (p: string) => {
                const found = opts.statMap?.[p]
                if (!found) throw new Error(`ENOENT: ${p}`)
                return { isDir: found.isDir }
            }),
        },
        models: {
            getModels: () =>
                opts.models ?? [
                    {
                        id: 'gpt-6.2-sol',
                        label: 'GPT 6.2 Sol',
                        reasoningLevels: [
                            { id: 'medium', requestValue: 'medium' },
                            { id: 'high', requestValue: 'high' },
                        ],
                    },
                    {
                        id: 'claude-opus-5.5',
                        label: 'Claude Opus 5.5',
                        reasoningLevels: [{ id: 'high', requestValue: 'high' }],
                    },
                ],
        },
        settings: {
            getSnapshot: () => ({
                modelId: opts.defaultModelId ?? 'gpt-6.2-sol',
                reasoningLevel: opts.defaultReasoningLevel ?? 'medium',
            }),
            get: async () => ({
                modelId: opts.defaultModelId ?? 'gpt-6.2-sol',
                reasoningLevel: opts.defaultReasoningLevel ?? 'medium',
            }),
        },
        persistence: {
            init: vi.fn(async () => {}),
            flush: flushPersistence,
        },
        subAgents: {
            getAgents: (parentSessionId?: string) =>
                parentSessionId
                    ? subAgents.filter((a) => a.parentSessionId === parentSessionId)
                    : subAgents,
            getAgent: (agentId: string) => subAgents.find((a) => a.id === agentId),
        },
    }

    const factories = new Map<string, ToolFactoryContribution>()
    const tokenMap = new Map<string, unknown>([
        [ProjectServiceToken.id, services.projects],
        [SessionServiceToken.id, services.sessions],
        [ChatMessageServiceToken.id, services.chatMessages],
        [AgentRunServiceToken.id, services.agentRun],
        [FileSystemServiceToken.id, services.fileSystem],
        [ModelCatalogServiceToken.id, services.models],
        [SettingsServiceToken.id, services.settings],
        [PersistenceServiceToken.id, services.persistence],
        [SubAgentServiceToken.id, services.subAgents],
    ])

    const ctx = {
        pluginId: 'cpa.core.bot',
        generation: 1,
        runtime: 'agent',
        capabilities: new Set([
            'bot.read',
            'bot.write',
            'bot.manage',
            'sessions.read',
            'sessions.write',
            'sessions.manage',
            'projects.read',
            'projects.write',
            'filesystem.read',
            'agent.run',
        ]),
        capabilityClient,
        register: (reg: any) => {
            if (reg.kind === 'tool-factory') {
                factories.set(reg.value.id, reg.value)
            }
            return { dispose() {} }
        },
        getService: (token: any) => tokenMap.get(token?.id ?? token),
    } as unknown as PluginContext

    botAgentEntry.activate(ctx)

    const resolveSession = (sessionId: string) => {
        const s = sessions.find((item) => item.id === sessionId)
        return s ? { botId: s.botId, title: s.title, scheduleId: s.scheduleId } : undefined
    }

    return {
        factories,
        services,
        capabilityClient,
        invoke,
        projects,
        sessions,
        saveProject,
        createSession,
        ensureSessionLoaded,
        flushPersistence,
        schedulePersist,
        sendAgentRun,
        resolveSession,
    }
}

const baseBotSession: SessionItem = {
    id: 'bot-sess-1',
    title: 'GitHub Issue Bot',
    botId: 'bot-1',
    pinned: false,
    createdAt: NOW_MS - 10 * HOUR_MS,
    updatedAt: NOW_MS,
}

const botToolCtx = {
    sessionId: 'bot-sess-1',
    cwd: '/tmp/bots/bot-1',
} as unknown as ToolExecutionContext

const normalToolCtx = {
    sessionId: 'normal-sess-1',
    cwd: '/workspace/demo',
} as unknown as ToolExecutionContext

describe('cpa.core.bot project & session management tools', () => {
    describe('Bot-only triple isolation', () => {
        it('does not instantiate any of the 5 tools for ordinary sessions or subagents, and exposes them with exposure=both in active or paused Bot main sessions', async () => {
            const normalSession: SessionItem = {
                id: 'normal-sess-1',
                title: 'Normal Session',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            const h = createHarness({
                sessions: [baseBotSession, normalSession],
                botStatus: { status: 'paused', pauseReason: 'user' },
            })

            for (const toolName of BOT_PROJECT_SESSION_TOOL_NAMES) {
                const factory = h.factories.get(toolName)
                expect(factory).toBeDefined()

                // Ordinary non-Bot session -> null
                expect(
                    await factory!.create({
                        platform: 'darwin',
                        services: {} as any,
                        sessionId: 'normal-sess-1',
                    }),
                ).toBeNull()

                // Subagent target even with Bot sessionId -> null
                expect(
                    await factory!.create({
                        platform: 'darwin',
                        services: {} as any,
                        sessionId: 'bot-sess-1',
                        targetAgent: 'subagent',
                    } as any),
                ).toBeNull()

                // Bot main session (even when manually paused for user interaction) -> instantiated
                const tool = await factory!.create({
                    platform: 'darwin',
                    services: {} as any,
                    sessionId: 'bot-sess-1',
                    targetAgent: 'main',
                } as any)
                expect(tool).not.toBeNull()
                expect(tool!.name).toBe(toolName)
                expect(tool!.targetAgent).toBe('main')
                expect(tool!.exposure).toBe('both')
            }
        })

        it('rejects execute() when called from a non-Bot session context', async () => {
            const h = createHarness({
                sessions: [
                    baseBotSession,
                    { id: 'normal-sess-1', title: 'Normal', pinned: false, createdAt: NOW_MS, updatedAt: NOW_MS },
                ],
                statMap: { '/workspace/repo': { isDir: true } },
            })
            const options = {
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            }

            const r1 = await createBotCreateProjectTool(options).execute(
                'c1',
                { name: 'Repo', path: '/workspace/repo' },
                normalToolCtx,
            )
            const r2 = await createBotSearchProjectSessionsTool(options).execute('c2', {}, normalToolCtx)
            const r3 = await createBotCreateSessionTool(options).execute(
                'c3',
                { project_id: 'p1', title: 'Task' },
                normalToolCtx,
            )
            const r4 = await createBotReadSessionOutputTool(options).execute(
                'c4',
                { session_id: 'normal-sess-1' },
                normalToolCtx,
            )
            const r5 = await createBotSendSessionMessageTool(options).execute(
                'c5',
                { session_id: 'normal-sess-1', message: 'Hi' },
                normalToolCtx,
            )

            for (const res of [r1, r2, r3, r4, r5]) {
                expect(res.isError).toBe(true)
            }
        })

        it('rejects dual-tagged sessions carrying both botId and scheduleId at factory and execute boundaries', async () => {
            const dualSession: SessionItem = {
                id: 'dual-sched-bot',
                title: 'Dual Tagged',
                botId: 'bot-1',
                scheduleId: 'sched-9',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            const h = createHarness({ sessions: [dualSession] })
            for (const toolName of BOT_PROJECT_SESSION_TOOL_NAMES) {
                const factory = h.factories.get(toolName)!
                expect(
                    await factory.create({
                        platform: 'darwin',
                        services: {} as any,
                        sessionId: 'dual-sched-bot',
                        targetAgent: 'main',
                    } as any),
                ).toBeNull()
            }
            const tool = createBotSearchProjectSessionsTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })
            const execRes = await tool.execute('c-dual', {}, { sessionId: 'dual-sched-bot', cwd: '/tmp' } as any)
            expect(execRes.isError).toBe(true)

            // Also rejects explicit ctx.scheduleId even when session metadata only carries botId
            const hBotOnly = createHarness({ sessions: [baseBotSession] })
            for (const toolName of BOT_PROJECT_SESSION_TOOL_NAMES) {
                const factory = hBotOnly.factories.get(toolName)!
                expect(
                    await factory.create({
                        platform: 'darwin',
                        services: {} as any,
                        sessionId: 'bot-sess-1',
                        scheduleId: 'sched-explicit',
                        targetAgent: 'main',
                    } as any),
                ).toBeNull()
            }
        })
    })

    describe('bot_create_project', () => {
        it('rejects relative paths, missing directories, and file paths', async () => {
            const h = createHarness({
                sessions: [baseBotSession],
                statMap: {
                    '/workspace/file.txt': { isDir: false },
                },
            })
            const tool = createBotCreateProjectTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })

            expect(() => tool.validate({ name: 'Bad', path: 'relative/dir' })).toThrow()

            const missingRes = await tool.execute(
                'c1',
                tool.validate({ name: 'Missing', path: '/workspace/does-not-exist' }),
                botToolCtx,
            )
            expect(missingRes.isError).toBe(true)

            const fileRes = await tool.execute(
                'c2',
                tool.validate({ name: 'NotDir', path: '/workspace/file.txt' }),
                botToolCtx,
            )
            expect(fileRes.isError).toBe(true)
            expect(h.saveProject).not.toHaveBeenCalled()
        })

        it('creates a new project with multi-path support, persists it, and stays idempotent across symlinks and trailing slashes', async () => {
            const h = createHarness({
                sessions: [baseBotSession],
                statMap: {
                    '/var/tmp/repo': { isDir: true },
                    '/var/tmp/repo/': { isDir: true },
                    '/private/var/tmp/repo': { isDir: true },
                    '/workspace/extra': { isDir: true },
                },
                realPathMap: {
                    '/var/tmp/repo': '/private/var/tmp/repo',
                    '/var/tmp/repo/': '/private/var/tmp/repo',
                    '/private/var/tmp/repo': '/private/var/tmp/repo',
                },
            })
            const tool = createBotCreateProjectTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
                generateId: () => 'proj_new_1',
            })

            const createdRes = await tool.execute(
                'c1',
                tool.validate({
                    name: 'My Repo',
                    path: '/private/var/tmp/repo/',
                    work_location: 'worktree',
                }),
                botToolCtx,
            )
            expect(createdRes.isError).toBe(false)
            const createdPayload = parseJsonResult(createdRes)
            expect(createdPayload.created).toBe(true)
            expect(createdPayload.existed).toBe(false)
            expect(createdPayload.project).toMatchObject({
                id: 'proj_new_1',
                name: 'My Repo',
                path: '/private/var/tmp/repo',
                paths: ['/private/var/tmp/repo'],
                workLocation: 'worktree',
            })
            expect(h.saveProject).toHaveBeenCalledTimes(1)
            expect(h.flushPersistence).toHaveBeenCalledTimes(1)

            // Calling again with symlink + trailing slash must return existing project idempotently
            const dupRes = await tool.execute(
                'c2',
                tool.validate({
                    name: 'Duplicate Name',
                    path: '/var/tmp/repo/',
                }),
                botToolCtx,
            )
            expect(dupRes.isError).toBe(false)
            const dupPayload = parseJsonResult(dupRes)
            expect(dupPayload.created).toBe(false)
            expect(dupPayload.existed).toBe(true)
            expect(dupPayload.project.id).toBe('proj_new_1')
            expect(h.saveProject).toHaveBeenCalledTimes(1)
        })

        it('serializes concurrent creation atomically, compares full multi-folder path sets, supports paths-only input, preserves .. for OS stat/realPath, and fails closed on realPath error', async () => {
            const h = createHarness({
                sessions: [baseBotSession],
                statMap: {
                    '/workspace/a': { isDir: true },
                    '/workspace/b': { isDir: true },
                    '/workspace/c': { isDir: true },
                    '/workspace/link/../real': { isDir: true },
                    '/workspace/bad-real': { isDir: true },
                },
                realPathMap: {
                    '/workspace/link/../real': '/private/real-target',
                },
                failRealPathFor: new Set(['/workspace/bad-real']),
            })
            let seq = 0
            const tool = createBotCreateProjectTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
                generateId: () => `proj_seq_${++seq}`,
            })

            // Concurrent creation of the same path must serialize atomically -> 1 created, 1 existed
            const [c1, c2] = await Promise.all([
                tool.execute('r1', tool.validate({ name: 'Concurrent', paths: ['/workspace/a', '/workspace/b'] }), botToolCtx),
                tool.execute('r2', tool.validate({ name: 'Concurrent', paths: ['/workspace/b', '/workspace/a'] }), botToolCtx),
            ])
            const p1 = parseJsonResult(c1)
            const p2 = parseJsonResult(c2)
            expect([p1.created, p2.created].sort()).toEqual([false, true])
            expect(p1.project.id).toBe(p2.project.id)
            expect(h.projects).toHaveLength(1)

            // Different multi-folder set [A, C] must NOT silently return existing [A, B]
            const diffSet = await tool.execute(
                'r3',
                tool.validate({ name: 'Distinct Set', path: '/workspace/a', paths: ['/workspace/c'] }),
                botToolCtx,
            )
            expect(diffSet.isError).toBe(false)
            expect(parseJsonResult(diffSet).created).toBe(true)
            expect(h.projects).toHaveLength(2)

            // Preserves '..' for OS stat & realPath before canonicalizing
            const dotDotRes = await tool.execute(
                'r4',
                tool.validate({ name: 'DotDot', path: '/workspace/link/../real/' }),
                botToolCtx,
            )
            expect(dotDotRes.isError).toBe(false)
            expect(parseJsonResult(dotDotRes).project.path).toBe('/private/real-target')

            // Fails closed when native:realPath fails
            const failRealRes = await tool.execute(
                'r5',
                tool.validate({ name: 'BadReal', path: '/workspace/bad-real' }),
                botToolCtx,
            )
            expect(failRealRes.isError).toBe(true)

            // Fails closed when native:realPath capabilityClient is missing altogether
            const noCapTool = createBotCreateProjectTool({
                capabilityClient: undefined,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })
            const noCapRes = await noCapTool.execute(
                'r6',
                noCapTool.validate({ name: 'NoCap', path: '/workspace/a' }),
                botToolCtx,
            )
            expect(noCapRes.isError).toBe(true)
        })
    })

    describe('bot_search_project_sessions', () => {
        it('enforces 4-hour window for completed sessions while exempting running and unfinished sessions, excludes Bot/subagent sessions, and returns matched projects including empty ones', async () => {
            const projectA: Project = {
                id: 'proj-a',
                name: 'Alpha Repo',
                path: '/private/var/repos/alpha',
                paths: ['/private/var/repos/alpha'],
                pinned: false,
                workLocation: 'local',
                createdAt: NOW_MS - 20 * HOUR_MS,
                updatedAt: NOW_MS - 20 * HOUR_MS,
            }
            const projectEmpty: Project = {
                id: 'proj-empty',
                name: 'Empty Repo',
                path: '/workspace/empty',
                paths: ['/workspace/empty'],
                pinned: false,
                createdAt: NOW_MS - 20 * HOUR_MS,
                updatedAt: NOW_MS - 20 * HOUR_MS,
            }

            const sessions: SessionItem[] = [
                baseBotSession,
                {
                    id: 'sess-recent-done',
                    title: 'Fix Issue #101',
                    projectId: 'proj-a',
                    branch: 'cpa/issue-101',
                    workLocation: 'worktree',
                    pinned: false,
                    createdAt: NOW_MS - 3.5 * HOUR_MS,
                    updatedAt: NOW_MS - 3 * HOUR_MS, // 3h ago -> within 4h window
                },
                {
                    id: 'sess-stale-done',
                    title: 'Fix Issue #99 (old)',
                    projectId: 'proj-a',
                    pinned: false,
                    createdAt: NOW_MS - 6 * HOUR_MS,
                    updatedAt: NOW_MS - 5 * HOUR_MS, // 5h ago completed -> MUST be excluded
                },
                {
                    id: 'sess-old-unfinished',
                    title: 'Fix Issue #88 interrupted',
                    projectId: 'proj-a',
                    pinned: false,
                    createdAt: NOW_MS - 9 * HOUR_MS,
                    updatedAt: NOW_MS - 8 * HOUR_MS, // 8h ago but unfinished -> MUST be included
                },
                {
                    id: 'sess-old-running',
                    title: 'Fix Issue #77 long running',
                    projectId: 'proj-a',
                    pinned: false,
                    createdAt: NOW_MS - 7 * HOUR_MS,
                    updatedAt: NOW_MS - 6 * HOUR_MS, // 6h ago but running -> MUST be included
                },
                {
                    id: 'sess-archived-recent',
                    title: 'Fix Issue #102 archived',
                    projectId: 'proj-a',
                    archivedAt: NOW_MS - 1 * HOUR_MS,
                    pinned: false,
                    createdAt: NOW_MS - 2 * HOUR_MS,
                    updatedAt: NOW_MS - 1 * HOUR_MS,
                },
                {
                    id: 'sess-subagent-1',
                    title: 'Subagent worker',
                    projectId: 'proj-a',
                    pinned: false,
                    createdAt: NOW_MS - 1 * HOUR_MS,
                    updatedAt: NOW_MS - 1 * HOUR_MS,
                },
                {
                    id: 'sess-unclassified',
                    title: 'No project chat',
                    pinned: false,
                    createdAt: NOW_MS - 1 * HOUR_MS,
                    updatedAt: NOW_MS - 1 * HOUR_MS,
                },
            ]

            const h = createHarness({
                projects: [projectA, projectEmpty],
                sessions,
                subAgents: [
                    {
                        id: 'sa-1',
                        name: 'worker',
                        color: '#fff',
                        icon: 'sparkle',
                        parentSessionId: 'sess-recent-done',
                        sessionId: 'sess-subagent-1',
                        modelId: 'gpt-6.2-sol',
                        status: 'completed',
                        createdAt: NOW_MS - 1 * HOUR_MS,
                        updatedAt: NOW_MS - 1 * HOUR_MS,
                    },
                ],
                runningSessionIds: new Set(['sess-old-running']),
                unfinishedScan: {
                    unfinishedSessionIds: ['sess-old-unfinished'],
                },
                realPathMap: {
                    '/var/repos/alpha': '/private/var/repos/alpha',
                    '/private/var/repos/alpha': '/private/var/repos/alpha',
                },
            })

            const tool = createBotSearchProjectSessionsTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })

            // A project scan can traverse every cached conversation.
            const snapshot = vi.fn(h.services.chatMessages.getEntries)
            const copy = vi.spyOn(h.services.chatMessages, 'getEntries')
            Object.assign(h.services.chatMessages, { getEntriesSnapshot: snapshot })
            const allRes = await tool.execute('c1', tool.validate({}), botToolCtx)
            expect(allRes.isError).toBe(false)
            expect(snapshot).toHaveBeenCalledWith('sess-recent-done')
            expect(copy).not.toHaveBeenCalled()
            const allData = parseJsonResult(allRes)
            expect(allData.completedSessionMaxAgeHours).toBe(4)
            expect(allData.matchedProjects.map((p: any) => p.id)).toEqual(['proj-a', 'proj-empty'])
            expect(allData.matchedProjects.find((p: any) => p.id === 'proj-empty')?.sessionCount).toBe(0)
            expect(allData.sessions.map((s: any) => s.id)).toEqual([
                'sess-recent-done',
                'sess-old-running',
                'sess-old-unfinished',
            ])
            expect(allData.sessions.find((s: any) => s.id === 'sess-old-unfinished')?.isUnfinished).toBe(true)
            expect(allData.sessions.find((s: any) => s.id === 'sess-old-running')?.isRunning).toBe(true)

            // Search by symlinked project_path + query
            const pathRes = await tool.execute(
                'c2',
                tool.validate({ project_path: '/var/repos/alpha/', query: '#101' }),
                botToolCtx,
            )
            const pathData = parseJsonResult(pathRes)
            expect(pathData.matchedProjects.map((p: any) => p.id)).toEqual(['proj-a'])
            expect(pathData.sessions.map((s: any) => s.id)).toEqual(['sess-recent-done'])

            // Status filter 'running'
            const runningRes = await tool.execute(
                'c3',
                tool.validate({ project_id: 'proj-a', status: 'running' }),
                botToolCtx,
            )
            const runningData = parseJsonResult(runningRes)
            expect(runningData.sessions.map((s: any) => s.id)).toEqual(['sess-old-running'])
        })

        it('verifies fallbackSessionIds via bounded hydration, supports status=error & limit=100, and reports runStatus', async () => {
            const project: Project = {
                id: 'proj-f',
                name: 'Fallback Repo',
                path: '/workspace/f',
                paths: ['/workspace/f'],
                pinned: false,
                createdAt: NOW_MS - 20 * HOUR_MS,
                updatedAt: NOW_MS - 20 * HOUR_MS,
            }
            const sessions: SessionItem[] = [
                baseBotSession,
                {
                    id: 'sess-fb-done',
                    title: 'Fallback Completed Old',
                    projectId: 'proj-f',
                    pinned: false,
                    createdAt: NOW_MS - 8 * HOUR_MS,
                    updatedAt: NOW_MS - 8 * HOUR_MS,
                },
                {
                    id: 'sess-fb-unfinished',
                    title: 'Fallback Unfinished Old',
                    projectId: 'proj-f',
                    pinned: false,
                    createdAt: NOW_MS - 9 * HOUR_MS,
                    updatedAt: NOW_MS - 9 * HOUR_MS,
                },
                {
                    id: 'sess-err',
                    title: 'Recent Error Session',
                    projectId: 'proj-f',
                    pinned: false,
                    createdAt: NOW_MS - 1 * HOUR_MS,
                    updatedAt: NOW_MS - 1 * HOUR_MS,
                },
            ]
            const h = createHarness({
                projects: [project],
                sessions,
                activeRuns: {
                    'sess-err': {
                        sessionId: 'sess-err',
                        runId: 'run-err',
                        clientId: 'c',
                        status: 'error',
                        updatedAt: NOW_MS - 1 * HOUR_MS,
                    },
                },
                unfinishedScan: {
                    fallbackSessionIds: ['sess-fb-done', 'sess-fb-unfinished'],
                },
                entriesBySession: {
                    'sess-fb-done': [
                        { id: 'u1', sessionId: 'sess-fb-done', kind: 'user', createdAt: 1, content: [{ type: 'text', text: 'hi' }] },
                        { id: 'a1', sessionId: 'sess-fb-done', kind: 'assistant', createdAt: 2, status: 'done', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] },
                    ],
                    'sess-fb-unfinished': [
                        { id: 'u2', sessionId: 'sess-fb-unfinished', kind: 'user', createdAt: 1, content: [{ type: 'text', text: 'still waiting' }] },
                    ],
                },
            })
            const tool = createBotSearchProjectSessionsTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })

            const allRes = await tool.execute('c1', tool.validate({ project_id: 'proj-f', limit: 100 }), botToolCtx)
            const allData = parseJsonResult(allRes)
            // sess-fb-done was verified as completed & >4h -> excluded; sess-fb-unfinished retained
            expect(allData.sessions.map((s: any) => s.id)).toEqual(['sess-err', 'sess-fb-unfinished'])
            expect(allData.sessions[0].runStatus).toBe('error')

            const errOnlyRes = await tool.execute('c2', tool.validate({ project_id: 'proj-f', status: 'error' }), botToolCtx)
            expect(parseJsonResult(errOnlyRes).sessions.map((s: any) => s.id)).toEqual(['sess-err'])

            const idleOnlyRes = await tool.execute('c3', tool.validate({ project_id: 'proj-f', status: 'idle' }), botToolCtx)
            expect(parseJsonResult(idleOnlyRes).sessions.map((s: any) => s.id)).toEqual(['sess-fb-unfinished'])

            // When session:findUnfinished throws, cold older sessions must be bounded-verified (NOT assumed completed),
            // and malformed session:get responses must remain visible as unfinishedState='unknown'
            h.sessions.push(
                {
                    id: 'sess-cold-pending',
                    title: 'Cold Pending Old',
                    projectId: 'proj-f',
                    pinned: false,
                    createdAt: NOW_MS - 10 * HOUR_MS,
                    updatedAt: NOW_MS - 10 * HOUR_MS,
                },
                {
                    id: 'sess-cold-malformed',
                    title: 'Cold Malformed Old',
                    projectId: 'proj-f',
                    pinned: false,
                    createdAt: NOW_MS - 11 * HOUR_MS,
                    updatedAt: NOW_MS - 11 * HOUR_MS,
                },
            )
            h.invoke.mockImplementation(async (method: string, args?: unknown[]) => {
                if (method === 'session:findUnfinished') {
                    throw new Error('DB_BUSY')
                }
                if (method === 'session:get') {
                    const sid = String(args?.[0] ?? '')
                    if (sid === 'sess-cold-pending') {
                        return {
                            id: sid,
                            entries: [
                                { id: 'u-deg', sessionId: sid, kind: 'user', createdAt: 1, content: [{ type: 'text', text: 'pending' }] },
                            ],
                        }
                    }
                    if (sid === 'sess-cold-malformed') {
                        return { id: sid, entries: 'malformed-not-an-array' }
                    }
                }
                return null
            })
            const degradedRes = await tool.execute('c4', tool.validate({ project_id: 'proj-f' }), botToolCtx)
            const degradedData = parseJsonResult(degradedRes)
            expect(degradedData.unfinishedScanDegraded).toBe(true)
            expect(degradedData.sessions.map((s: any) => s.id)).toContain('sess-cold-pending')
            const malformedEntry = degradedData.sessions.find((s: any) => s.id === 'sess-cold-malformed')
            expect(malformedEntry?.unfinishedState).toBe('unknown')

            // Per-session fallback error must NOT cascade to unrelated older completed sessions;
            // and trailing compaction after a user turn must still count as unfinished
            h.sessions.push(
                {
                    id: 'sess-unrelated-old-done',
                    title: 'Unrelated Old Done',
                    projectId: 'proj-f',
                    pinned: false,
                    createdAt: NOW_MS - 12 * HOUR_MS,
                    updatedAt: NOW_MS - 12 * HOUR_MS,
                },
                {
                    id: 'sess-user-compaction',
                    title: 'User Followed By Compaction',
                    projectId: 'proj-f',
                    pinned: false,
                    createdAt: NOW_MS - 13 * HOUR_MS,
                    updatedAt: NOW_MS - 13 * HOUR_MS,
                },
            )
            h.invoke.mockImplementation(async (method: string, args?: unknown[]) => {
                if (method === 'session:findUnfinished') {
                    return {
                        unfinishedSessionIds: [],
                        fallbackSessionIds: ['sess-cold-malformed', 'sess-user-compaction'],
                        activeSubAgents: [],
                    }
                }
                if (method === 'session:get') {
                    const sid = String(args?.[0] ?? '')
                    if (sid === 'sess-cold-malformed') {
                        return { id: sid, entries: 'corrupted' }
                    }
                    if (sid === 'sess-user-compaction') {
                        return {
                            id: sid,
                            entries: [
                                { id: 'uc1', sessionId: sid, kind: 'user', createdAt: 1, content: [{ type: 'text', text: 'do work' }] },
                                { id: 'cc1', sessionId: sid, kind: 'compaction', createdAt: 2, summary: 'sum', firstKeptEntryId: 'uc1' },
                            ],
                        }
                    }
                }
                return null
            })
            const isolatedRes = await tool.execute('c5', tool.validate({ project_id: 'proj-f' }), botToolCtx)
            const isolatedData = parseJsonResult(isolatedRes)
            expect(isolatedData.unfinishedScanDegraded).toBe(true)
            // Unrelated old completed session was NOT in fallbackSessionIds so it MUST stay excluded
            expect(isolatedData.sessions.map((s: any) => s.id)).not.toContain('sess-unrelated-old-done')
            // user -> compaction must be preserved as unfinished
            expect(isolatedData.sessions.find((s: any) => s.id === 'sess-user-compaction')?.isUnfinished).toBe(true)
        })
    })

    describe('bot_create_session', () => {
        it('silently creates a worktree or local session without stealing UI focus or overwriting project defaults, and validates model/reasoning', async () => {
            const project: Project = {
                id: 'proj-1',
                name: 'App',
                path: '/workspace/app',
                paths: ['/workspace/app'],
                pinned: false,
                workLocation: 'local',
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            const h = createHarness({
                projects: [
                    project,
                    {
                        id: 'proj-other',
                        name: 'Other',
                        path: '/workspace/other',
                        paths: ['/workspace/other'],
                        pinned: false,
                        createdAt: NOW_MS,
                        updatedAt: NOW_MS,
                    },
                    {
                        id: 'proj-dead',
                        name: 'Deleted Dir Project',
                        path: '/workspace/gone',
                        paths: ['/workspace/gone'],
                        pinned: false,
                        createdAt: NOW_MS,
                        updatedAt: NOW_MS,
                    },
                ],
                sessions: [baseBotSession],
                statMap: {
                    '/workspace/app': { isDir: true },
                    '/workspace/other': { isDir: true },
                },
            })
            const tool = createBotCreateSessionTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })

            // Invalid model rejected
            const badModelRes = await tool.execute(
                'c1',
                tool.validate({ project_id: 'proj-1', title: 'Task 1', model_id: 'nonexistent-model' }),
                botToolCtx,
            )
            expect(badModelRes.isError).toBe(true)

            // Invalid reasoning effort rejected
            const badEffortRes = await tool.execute(
                'c2',
                tool.validate({
                    project_id: 'proj-1',
                    title: 'Task 1',
                    model_id: 'gpt-6.2-sol',
                    reasoning_effort: 'ultra-mega',
                }),
                botToolCtx,
            )
            expect(badEffortRes.isError).toBe(true)

            // Valid worktree session creation by project_path
            const okRes = await tool.execute(
                'c3',
                tool.validate({
                    project_path: '/workspace/app/',
                    title: 'Fix Issue #123: startup crash',
                    work_location: 'worktree',
                    branch: 'dev',
                    model_id: 'gpt-6.2-sol',
                    reasoning_effort: 'high',
                }),
                botToolCtx,
            )
            expect(okRes.isError).toBe(false)
            const data = parseJsonResult(okRes)
            expect(data).toMatchObject({
                title: 'Fix Issue #123: startup crash',
                projectId: 'proj-1',
                projectName: 'App',
                workLocation: 'worktree',
                branch: 'dev',
                modelId: 'gpt-6.2-sol',
                reasoningEffort: 'high',
            })
            expect(h.createSession).toHaveBeenCalledWith(
                expect.objectContaining({
                    title: 'Fix Issue #123: startup crash',
                    projectId: 'proj-1',
                    workLocation: 'worktree',
                    environmentId: 'proj-1',
                    branch: 'dev',
                    modelId: 'gpt-6.2-sol',
                    reasoningEffort: 'high',
                    activate: false,
                    updateProjectDefaults: false,
                }),
            )
            expect(h.flushPersistence).toHaveBeenCalled()

            // Rejects mismatched project_id + project_path
            const mismatchRes = await tool.execute(
                'c4',
                tool.validate({ project_id: 'proj-1', project_path: '/workspace/other', title: 'Mismatch' }),
                botToolCtx,
            )
            expect(mismatchRes.isError).toBe(true)

            // Rejects project whose local directory no longer exists
            const deadDirRes = await tool.execute(
                'c5',
                tool.validate({ project_id: 'proj-dead', title: 'Dead dir task' }),
                botToolCtx,
            )
            expect(deadDirRes.isError).toBe(true)

            // Fails closed when neither capabilityClient nor fileSystem.stat can verify the directory
            const noProbeTool = createBotCreateSessionTool({
                capabilityClient: undefined,
                services: { ...h.services, fileSystem: undefined } as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })
            const noProbeRes = await noProbeTool.execute(
                'c6',
                noProbeTool.validate({ project_id: 'proj-1', title: 'Unverifiable dir' }),
                botToolCtx,
            )
            expect(noProbeRes.isError).toBe(true)
        })
    })

    describe('bot_read_session_output', () => {
        it('returns ONLY visible model output text (excluding user prompts, thinking, tool calls, tool results, internal entries), supports pagination/truncation, and handles live tool-only streaming', async () => {
            const targetSession: SessionItem = {
                id: 'sess-proj-1',
                title: 'Fix Issue #123',
                projectId: 'proj-1',
                branch: 'cpa/fix-123',
                workLocation: 'worktree',
                pinned: false,
                createdAt: NOW_MS - 10000,
                updatedAt: NOW_MS,
            }
            const entries: ConversationEntry[] = [
                {
                    id: 'u1',
                    sessionId: 'sess-proj-1',
                    kind: 'user',
                    createdAt: 1000,
                    content: [{ type: 'text', text: 'SECRET_USER_PROMPT_SHOULD_NOT_APPEAR' }],
                },
                {
                    id: 'a1-step1',
                    sessionId: 'sess-proj-1',
                    kind: 'assistant',
                    createdAt: 1100,
                    completedAt: 1200,
                    model: 'gpt-6.2-sol',
                    status: 'done',
                    stopReason: 'toolUse',
                    content: [
                        { type: 'thinking', thinking: 'SECRET_THINKING_TRACE' },
                        { type: 'text', text: 'Checking failing test first.' },
                        { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'SECRET_CMD' } },
                    ],
                },
                {
                    id: 'tr1',
                    sessionId: 'sess-proj-1',
                    kind: 'toolResult',
                    createdAt: 1250,
                    toolCallId: 'tc1',
                    toolName: 'bash',
                    isError: false,
                    content: [{ type: 'text', text: 'SECRET_TOOL_RESULT_STDOUT' }],
                },
                {
                    id: 'a1-step2',
                    sessionId: 'sess-proj-1',
                    kind: 'assistant',
                    createdAt: 1300,
                    completedAt: 1400,
                    model: 'gpt-6.2-sol',
                    status: 'done',
                    stopReason: 'stop',
                    errorMessage: 'SECRET_UPSTREAM_DIAGNOSTIC_WITH_ARGS',
                    content: [
                        { type: 'text', text: 'Intermediate block inside final entry.' },
                        { type: 'text', text: 'Fixed the bug in auth.ts and verified tests.' },
                    ],
                },
                {
                    id: 'a-internal',
                    sessionId: 'sess-proj-1',
                    kind: 'assistant',
                    visibility: 'internal',
                    createdAt: 1500,
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'SECRET_INTERNAL_TEXT' }],
                },
                {
                    id: 'u2',
                    sessionId: 'sess-proj-1',
                    kind: 'user',
                    createdAt: 2000,
                    content: [{ type: 'text', text: 'Follow up please' }],
                },
                {
                    id: 'a2-streaming',
                    sessionId: 'sess-proj-1',
                    kind: 'assistant',
                    createdAt: 2100,
                    model: 'gpt-6.2-sol',
                    status: 'streaming',
                    stopReason: 'pending',
                    content: [
                        { type: 'thinking', thinking: 'STREAMING_THINKING' },
                        { type: 'toolCall', id: 'tc2', name: 'read', arguments: { path: '/secret' } },
                    ],
                },
            ]

            const h = createHarness({
                projects: [
                    {
                        id: 'proj-1',
                        name: 'App',
                        path: '/workspace/app',
                        paths: ['/workspace/app'],
                        pinned: false,
                        createdAt: NOW_MS,
                        updatedAt: NOW_MS,
                    },
                ],
                sessions: [baseBotSession, targetSession],
                entriesBySession: { 'sess-proj-1': entries },
                runningSessionIds: new Set(['sess-proj-1']),
            })

            const tool = createBotReadSessionOutputTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })

            // Rejects reading another Bot session
            const botReadRes = await tool.execute('c0', tool.validate({ session_id: 'bot-sess-1' }), botToolCtx)
            expect(botReadRes.isError).toBe(true)

            // Reads model output only from target project session
            const res = await tool.execute('c1', tool.validate({ session_id: 'sess-proj-1' }), botToolCtx)
            expect(res.isError).toBe(false)
            expect(h.ensureSessionLoaded).toHaveBeenCalledWith('sess-proj-1')
            const rawText = res.content[0]!.type === 'text' ? res.content[0]!.text : ''
            expect(rawText).not.toContain('SECRET_USER_PROMPT_SHOULD_NOT_APPEAR')
            expect(rawText).not.toContain('SECRET_THINKING_TRACE')
            expect(rawText).not.toContain('SECRET_CMD')
            expect(rawText).not.toContain('SECRET_TOOL_RESULT_STDOUT')
            expect(rawText).not.toContain('SECRET_INTERNAL_TEXT')
            expect(rawText).not.toContain('STREAMING_THINKING')
            expect(rawText).not.toContain('SECRET_UPSTREAM_DIAGNOSTIC_WITH_ARGS')

            const data = parseJsonResult(res)
            expect(data.isRunning).toBe(true)
            expect(data.totalTurns).toBe(2)
            expect(data.outputs).toHaveLength(2)
            expect(data.outputs[0]).toMatchObject({
                turnIndex: 1,
                status: 'done',
                text: 'Checking failing test first.\n\nIntermediate block inside final entry.\n\nFixed the bug in auth.ts and verified tests.',
            })
            expect(data.outputs[0]).not.toHaveProperty('errorMessage')
            // Review Focus #4: live tool-only streaming turn reported without leaking tool calls
            expect(data.outputs[1]).toMatchObject({
                turnIndex: 2,
                status: 'streaming',
                text: '',
            })

            // include_intermediate_text = false returns strictly the LAST non-empty text block
            const finalOnly = extractSessionModelOutputs(entries, {
                includeIntermediateText: false,
                limit: 1,
                from: 'oldest',
            })
            expect(finalOnly.outputs).toHaveLength(1)
            expect(finalOnly.outputs[0]!.text).toBe('Fixed the bug in auth.ts and verified tests.')

            // Hard character budget never exceeds cap (even at maxTotalChars = 1) and prioritizes newest turn for from='latest'
            const hardBudget = extractSessionModelOutputs(
                [
                    { id: 't1', sessionId: 's', kind: 'assistant', createdAt: 1, status: 'done', stopReason: 'stop', content: [{ type: 'text', text: 'OLD_VERY_LONG_TURN' }] },
                    { id: 'u2', sessionId: 's', kind: 'user', createdAt: 2, content: [{ type: 'text', text: 'next' }] },
                    { id: 't2', sessionId: 's', kind: 'assistant', createdAt: 3, status: 'done', stopReason: 'stop', content: [{ type: 'text', text: 'NEWEST_KEY' }] },
                ],
                { from: 'latest', maxCharsPerTurn: 10, maxTotalChars: 10 },
            )
            expect(hardBudget.truncated).toBe(true)
            expect(hardBudget.outputs[1]!.text).toBe('NEWEST_KEY')
            expect(hardBudget.outputs[1]!.truncated).toBe(false)
            expect(hardBudget.outputs[0]!.text).toBe('')
            expect(hardBudget.outputs[0]!.truncated).toBe(true)
            expect(hardBudget.outputs[0]!.text.length + hardBudget.outputs[1]!.text.length).toBeLessThanOrEqual(10)

            // Rejects standalone (no projectId) and deleted-project sessions
            h.sessions.push(
                { id: 'sess-standalone', title: 'Standalone', pinned: false, createdAt: NOW_MS, updatedAt: NOW_MS },
                { id: 'sess-orphan', title: 'Orphan', projectId: 'proj-deleted', pinned: false, createdAt: NOW_MS, updatedAt: NOW_MS },
            )
            expect((await tool.execute('c-standalone', tool.validate({ session_id: 'sess-standalone' }), botToolCtx)).isError).toBe(true)
            expect((await tool.execute('c-orphan', tool.validate({ session_id: 'sess-orphan' }), botToolCtx)).isError).toBe(true)
        })
    })

    describe('bot_send_session_message', () => {
        it('hydrates target session before sending, dispatches asynchronously with preserveTitle/updateProjectDefaults, supports queue and steer, and rejects Bot/subagent/archived sessions', async () => {
            const idleSession: SessionItem = {
                id: 'sess-idle',
                title: 'Issue #123',
                projectId: 'proj-1',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            const busySession: SessionItem = {
                id: 'sess-busy',
                title: 'Issue #124',
                projectId: 'proj-1',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            const archivedSession: SessionItem = {
                id: 'sess-arch',
                title: 'Archived Issue',
                projectId: 'proj-1',
                archivedAt: NOW_MS - 1000,
                pinned: false,
                createdAt: NOW_MS - 5000,
                updatedAt: NOW_MS - 1000,
            }
            const subagentSession: SessionItem = {
                id: 'sess-sub',
                title: 'Subagent',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }

            const standaloneSession: SessionItem = {
                id: 'sess-standalone',
                title: 'Standalone Chat',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            const callOrder: string[] = []
            const h = createHarness({
                projects: [
                    {
                        id: 'proj-1',
                        name: 'App',
                        path: '/workspace/app',
                        paths: ['/workspace/app'],
                        pinned: false,
                        createdAt: NOW_MS,
                        updatedAt: NOW_MS,
                    },
                ],
                sessions: [baseBotSession, idleSession, busySession, archivedSession, subagentSession, standaloneSession],
                subAgents: [
                    {
                        id: 'sa-1',
                        name: 'helper',
                        color: '#fff',
                        icon: 'atom',
                        parentSessionId: 'sess-idle',
                        sessionId: 'sess-sub',
                        modelId: 'gpt-6.2-sol',
                        status: 'running',
                        createdAt: NOW_MS,
                        updatedAt: NOW_MS,
                    },
                ],
                runningSessionIds: new Set(['sess-busy']),
            })
            h.ensureSessionLoaded.mockImplementation(async () => {
                callOrder.push('ensureSessionLoaded')
            })
            h.sendAgentRun.mockImplementation(async (payload: any) => {
                callOrder.push('agentRun.send')
                return payload.sessionId
            })

            const tool = createBotSendSessionMessageTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })

            // Reject Bot, subagent, archived, standalone (non-project), missing sessions
            for (const badId of ['bot-sess-1', 'sess-sub', 'sess-arch', 'sess-standalone', 'sess-missing']) {
                const badRes = await tool.execute(
                    'bad',
                    tool.validate({ session_id: badId, message: 'Do work' }),
                    botToolCtx,
                )
                expect(badRes.isError).toBe(true)
            }

            // Idle session: hydrate BEFORE send, preserveTitle=true, updateProjectDefaults=false
            const startRes = await tool.execute(
                'c1',
                tool.validate({ session_id: 'sess-idle', message: 'Investigate #123' }),
                botToolCtx,
            )
            expect(startRes.isError).toBe(false)
            expect(callOrder).toEqual(['ensureSessionLoaded', 'agentRun.send'])
            expect(parseJsonResult(startRes)).toMatchObject({
                ok: true,
                sessionId: 'sess-idle',
                deliveryMode: 'started',
                wasRunning: false,
                isRunning: true,
            })
            expect(h.sendAgentRun).toHaveBeenCalledWith(
                expect.objectContaining({
                    sessionId: 'sess-idle',
                    text: 'Investigate #123',
                    followUpMode: 'queue',
                    preserveTitle: true,
                    updateProjectDefaults: false,
                }),
            )

            // Running session: default queue
            const queueRes = await tool.execute(
                'c2',
                tool.validate({ session_id: 'sess-busy', message: 'Also update docs' }),
                botToolCtx,
            )
            expect(queueRes.isError).toBe(false)
            expect(parseJsonResult(queueRes)).toMatchObject({
                ok: true,
                sessionId: 'sess-busy',
                deliveryMode: 'queued',
                wasRunning: true,
            })

            // Running session: explicit steer
            const steerRes = await tool.execute(
                'c3',
                tool.validate({
                    session_id: 'sess-busy',
                    message: 'Stop and rebase onto dev first',
                    follow_up_mode: 'steer',
                }),
                botToolCtx,
            )
            expect(steerRes.isError).toBe(false)
            expect(parseJsonResult(steerRes)).toMatchObject({
                ok: true,
                sessionId: 'sess-busy',
                deliveryMode: 'steered',
                wasRunning: true,
            })
            expect(h.sendAgentRun).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    sessionId: 'sess-busy',
                    text: 'Stop and rebase onto dev first',
                    followUpMode: 'steer',
                    preserveTitle: true,
                    updateProjectDefaults: false,
                }),
            )

            // Rejected dispatch (returns null or throws) -> isError: true
            h.sendAgentRun.mockResolvedValueOnce(null)
            const nullRes = await tool.execute(
                'c4',
                tool.validate({ session_id: 'sess-idle', message: 'Null dispatch' }),
                botToolCtx,
            )
            expect(nullRes.isError).toBe(true)

            h.sendAgentRun.mockRejectedValueOnce(new Error('network boom'))
            const errRes = await tool.execute(
                'c5',
                tool.validate({ session_id: 'sess-idle', message: 'Error dispatch' }),
                botToolCtx,
            )
            expect(errRes.isError).toBe(true)
            expect(errRes.content[0]!.type === 'text' ? errRes.content[0]!.text : '').toContain('network boom')
        })

        it('fails closed when cold-session verification fails or target archives during hydration, and downgrades steer during compaction', async () => {
            const target: SessionItem = {
                id: 'sess-cold',
                title: 'Cold Session',
                projectId: 'proj-1',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            const compactingTarget: SessionItem = {
                id: 'sess-compact',
                title: 'Compacting Session',
                projectId: 'proj-1',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            const h = createHarness({
                projects: [
                    {
                        id: 'proj-1',
                        name: 'App',
                        path: '/workspace/app',
                        paths: ['/workspace/app'],
                        pinned: false,
                        createdAt: NOW_MS,
                        updatedAt: NOW_MS,
                    },
                ],
                sessions: [baseBotSession, target, compactingTarget],
                statMap: { '/workspace/app': { isDir: true } },
                runningSessionIds: new Set(['sess-compact']),
                compactingSessionIds: new Set(['sess-compact']),
                failSessionGetFor: new Set(['sess-cold']),
            })
            const tool = createBotSendSessionMessageTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })

            // Storage verification fails for empty cold session -> MUST NOT call agentRun.send
            const coldFail = await tool.execute(
                'c1',
                tool.validate({ session_id: 'sess-cold', message: 'Should abort' }),
                botToolCtx,
            )
            expect(coldFail.isError).toBe(true)
            expect(h.sendAgentRun).not.toHaveBeenCalled()

            // Disk has persisted entries while in-memory getEntries stayed empty -> MUST NOT dispatch
            const staleColdTarget: SessionItem = {
                id: 'sess-disk-only',
                title: 'Disk Only',
                projectId: 'proj-1',
                pinned: false,
                createdAt: NOW_MS,
                updatedAt: NOW_MS,
            }
            h.sessions.push(staleColdTarget)
            h.invoke.mockImplementationOnce(async (method: string) => {
                if (method === 'session:get') {
                    return {
                        id: 'sess-disk-only',
                        entries: [
                            { id: 'u-disk', sessionId: 'sess-disk-only', kind: 'user', createdAt: 1, content: [{ type: 'text', text: 'earlier' }] },
                        ],
                    }
                }
                return null
            })
            const unhydratedRes = await tool.execute(
                'c1b',
                tool.validate({ session_id: 'sess-disk-only', message: 'Do not lose history' }),
                botToolCtx,
            )
            expect(unhydratedRes.isError).toBe(true)
            expect(h.sendAgentRun).not.toHaveBeenCalled()

            // session:get returning null (missing DB row) with empty memory MUST fail closed even without firstPromptAt
            h.invoke.mockImplementationOnce(async (method: string) => {
                if (method === 'session:get') return null
                return null
            })
            const missingRowRes = await tool.execute(
                'c1c',
                tool.validate({ session_id: 'sess-disk-only', message: 'Missing DB row' }),
                botToolCtx,
            )
            expect(missingRowRes.isError).toBe(true)
            expect(h.sendAgentRun).not.toHaveBeenCalled()

            // A brand-new session created via bot_create_session is trusted before its first message persists to SQLite
            const createTool = createBotCreateSessionTool({
                capabilityClient: h.capabilityClient,
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })
            const createdFreshRes = await createTool.execute(
                'c1d-create',
                createTool.validate({ project_id: 'proj-1', title: 'Fresh empty session' }),
                botToolCtx,
            )
            const freshSessionId = parseJsonResult(createdFreshRes).sessionId
            h.invoke.mockImplementationOnce(async (method: string) => {
                if (method === 'session:get') return null
                return null
            })
            const freshSendRes = await tool.execute(
                'c1d-send',
                tool.validate({ session_id: freshSessionId, message: 'First task prompt' }),
                botToolCtx,
            )
            expect(freshSendRes.isError).toBeFalsy()
            expect(h.sendAgentRun).toHaveBeenCalledWith(
                expect.objectContaining({
                    sessionId: freshSessionId,
                    text: 'First task prompt',
                    preserveTitle: true,
                    updateProjectDefaults: false,
                }),
            )
            h.sendAgentRun.mockClear()

            // Fresh Bot session that received a prompt via another entry (firstPromptAt set) MUST revoke trust and fail closed on null disk record
            const createdFresh2Res = await createTool.execute(
                'c1e-create',
                createTool.validate({ project_id: 'proj-1', title: 'Fresh then external prompt' }),
                botToolCtx,
            )
            const freshSessionId2 = parseJsonResult(createdFresh2Res).sessionId
            const freshRec2 = h.sessions.find((s) => s.id === freshSessionId2)!
            freshRec2.firstPromptAt = NOW_MS + 1000
            h.invoke.mockImplementationOnce(async (method: string) => {
                if (method === 'session:get') return null
                return null
            })
            const externalPromptRes = await tool.execute(
                'c1e-send',
                tool.validate({ session_id: freshSessionId2, message: 'Should fail closed' }),
                botToolCtx,
            )
            expect(externalPromptRes.isError).toBe(true)
            expect(h.sendAgentRun).not.toHaveBeenCalled()

            // Untrusted empty session with NO capabilityClient MUST fail closed even without firstPromptAt
            const noCapTool = createBotSendSessionMessageTool({
                services: h.services as any,
                resolveSession: h.resolveSession,
                now: () => NOW_MS,
            })
            const noCapRes = await noCapTool.execute(
                'c1f-send',
                noCapTool.validate({ session_id: 'sess-disk-only', message: 'Cannot verify without capabilityClient' }),
                botToolCtx,
            )
            expect(noCapRes.isError).toBe(true)
            expect(h.sendAgentRun).not.toHaveBeenCalled()

            // Interleaved concurrency: Dispatch A awaits session:get on fresh session; external prompt sets firstPromptAt;
            // Dispatch B revokes trust and rejects; Dispatch A resumes with null disk record -> BOTH A and B must reject.
            const createdFresh3Res = await createTool.execute(
                'c1g-create',
                createTool.validate({ project_id: 'proj-1', title: 'Interleaved concurrent fresh session' }),
                botToolCtx,
            )
            const freshSessionId3 = parseJsonResult(createdFresh3Res).sessionId
            let releaseDispatchAGet!: (val: unknown) => void
            let notifyDispatchAInGet!: () => void
            const dispatchAGetPromise = new Promise<unknown>((resolve) => {
                releaseDispatchAGet = resolve
            })
            const dispatchAEnteredGet = new Promise<void>((resolve) => {
                notifyDispatchAInGet = resolve
            })
            h.invoke.mockImplementationOnce(async (method: string) => {
                if (method === 'session:get') {
                    notifyDispatchAInGet()
                    return await dispatchAGetPromise
                }
                return null
            })
            const dispatchAPromise = tool.execute(
                'c1g-send-a',
                tool.validate({ session_id: freshSessionId3, message: 'Dispatch A' }),
                botToolCtx,
            )
            // Wait deterministically until Dispatch A is parked inside session:get
            await dispatchAEnteredGet
            // External message sets firstPromptAt on the target session
            const freshRec3 = h.sessions.find((s) => s.id === freshSessionId3)!
            freshRec3.firstPromptAt = NOW_MS + 2000
            // Dispatch B observes firstPromptAt, revokes trust mark, and rejects on null disk record
            h.invoke.mockImplementationOnce(async (method: string) => {
                if (method === 'session:get') return null
                return null
            })
            const dispatchBRes = await tool.execute(
                'c1g-send-b',
                tool.validate({ session_id: freshSessionId3, message: 'Dispatch B' }),
                botToolCtx,
            )
            expect(dispatchBRes.isError).toBe(true)
            // Now release Dispatch A's session:get with null -> A must ALSO reject
            releaseDispatchAGet(null)
            const dispatchARes = await dispatchAPromise
            expect(dispatchARes.isError).toBe(true)
            expect(h.sendAgentRun).not.toHaveBeenCalled()

            // Steer requested while compacting -> downgraded cleanly to queued
            const compactRes = await tool.execute(
                'c2',
                tool.validate({ session_id: 'sess-compact', message: 'Redirect', follow_up_mode: 'steer' }),
                botToolCtx,
            )
            expect(compactRes.isError).toBe(false)
            expect(parseJsonResult(compactRes)).toMatchObject({
                ok: true,
                deliveryMode: 'queued',
                followUpMode: 'queue',
                requestedFollowUpMode: 'steer',
                downgradedFromSteer: true,
            })

            // Archiving during hydration triggers post-hydration rejection
            h.ensureSessionLoaded.mockImplementationOnce(async () => {
                compactingTarget.archivedAt = NOW_MS
            })
            const raceRes = await tool.execute(
                'c3',
                tool.validate({ session_id: 'sess-compact', message: 'Too late' }),
                botToolCtx,
            )
            expect(raceRes.isError).toBe(true)
        })
    })
})
