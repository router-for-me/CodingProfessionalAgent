import { describe, expect, it, vi } from 'vitest'
import type {
    ModelCatalogEntry,
    PluginContext,
    ProtocolClient,
    ProtocolStreamInput,
    ProtocolStreamOptions,
    ToolFactoryContribution,
} from '@cpa/plugin-api'
import { SettingsServiceToken } from '@cpa/plugin-api'
import { RendererRegistry as ExtensionRegistry } from '@/plugins/platform/rendererRegistry'
import { CLIProxyAPIAgentService } from './CLIProxyAPIAgentService'
import { FakeNativeBridge } from './native/fakeNativeBridge'
import { AgentLoop } from './agent/agentLoop'
import { previewToolSetForPrompt } from './agent/toolSetPreview'
import { collectSpawnAgentToolCallIds } from './host/SubAgentHost'
import { projectConversation } from './session/projection'
import type { AssistantEntry, ConversationEntry, UserEntry } from './session/types'
import type { AssistantStreamEvent } from './agent/types'
import { toolsAgentEntry } from '../../../../plugins/bundled/cpa.core.tools/agent/index.js'
import { subagentAgentEntry } from '../../../../plugins/bundled/cpa.core.subagent/agent/index.js'
import { resourcesAgentEntry } from '../../../../plugins/bundled/cpa.core.resources/agent/index.js'
import { memoriesAgentEntry } from '../../../../plugins/bundled/cpa.core.memories/agent/index.js'
import codeModeAgentEntry from '../../../../plugins/bundled/cpa.core.code-mode/agent/index.js'
import { ProjectServiceToken, SessionServiceToken } from '@cpa/plugin-api'
import {
    BOT_ALLOWED_TOOLS,
    BOT_LIST_SUBAGENTS_TOOL_NAME,
    BOT_PROJECT_SESSION_TOOL_NAMES,
} from '../../../../plugins/bundled/cpa.core.bot/shared/botTypes.js'
import { botAgentEntry } from '../../../../plugins/bundled/cpa.core.bot/agent/index.js'

const botModel: ModelCatalogEntry = {
    id: 'claude-sonnet-4-5',
    label: 'Claude Sonnet 4.5',
    supportsFast: true,
    reasoningLevels: [],
    input: ['text', 'image'],
    contextWindow: 200_000,
    maxTokens: 8_192,
}

const unenhancedModel: ModelCatalogEntry = {
    ...botModel,
    id: 'other-model',
    label: 'Other Model',
}

function createFakePluginContext(
    registry: ExtensionRegistry,
    options?: { toolMode?: 'direct' | 'code' | 'code-only' },
): PluginContext {
    const settingsSnapshot = {
        toolMode: options?.toolMode ?? 'code',
        codeMode: { toolMode: options?.toolMode ?? 'code' },
    }
    const settingsService = {
        get: async () => settingsSnapshot,
        getSnapshot: () => settingsSnapshot,
        subscribe: () => () => {},
    }
    return {
        pluginId: 'test',
        generation: 1,
        runtime: 'agent',
        register: (contribution: any) => {
            if (contribution.kind === 'tool-factory') {
                registry.registerToolFactory(contribution.value)
            } else if (contribution.kind === 'resource-provider') {
                registry.registerResourceProvider(contribution.value)
            } else if (contribution.kind === 'hook' && typeof (registry as any).registerHook === 'function') {
                ;(registry as any).registerHook(contribution.value)
            }
            return { dispose() {} }
        },
        getService: (token: any) => {
            if (token === SettingsServiceToken || token?.id === SettingsServiceToken?.id) {
                return settingsService
            }
            return undefined
        },
        capabilityClient: {
            invoke: vi.fn(async () => ({})),
            subscribe: vi.fn(() => () => {}),
        },
    } as unknown as PluginContext
}

function registerSimpleToolFactory(
    registry: ExtensionRegistry,
    name: string,
    targets: Array<'main' | 'subagent' | 'all'> = ['all'],
    exposure?: 'direct' | 'code-nested' | 'both',
): void {
    const factory: ToolFactoryContribution = {
        id: name,
        name,
        order: 90,
        targets,
        riskLevel: 'read',
        requiresApproval: false,
        create: () => ({
            name,
            label: name,
            description: `Tool ${name}`,
            parameters: { type: 'object', properties: {} },
            targetAgent: targets.length === 1 ? targets[0] : 'all',
            ...(exposure ? { exposure } : {}),
            validate: (input) => input as Record<string, unknown>,
            execute: async () => ({ content: [{ type: 'text', text: 'ok' }], isError: false }),
        }),
    }
    registry.registerToolFactory(factory)
}

function makeRegistry(toolMode: 'direct' | 'code' | 'code-only' = 'code'): ExtensionRegistry {
    const registry = new ExtensionRegistry()
    const ctx = createFakePluginContext(registry, { toolMode })
    toolsAgentEntry.activate(ctx)
    subagentAgentEntry.activate(ctx)
    resourcesAgentEntry.activate(ctx)
    memoriesAgentEntry.activate(ctx)
    codeModeAgentEntry.activate(ctx)
    registerSimpleToolFactory(registry, 'todo', ['all'])
    registerSimpleToolFactory(registry, 'title', ['main'])
    registerSimpleToolFactory(registry, 'session_create', ['main'])
    registerSimpleToolFactory(registry, 'session_search', ['all'])
    registerSimpleToolFactory(registry, 'web_search', ['all'])
    registerSimpleToolFactory(registry, 'bot_set_timer', ['main'], 'direct')
    registerSimpleToolFactory(registry, 'bot_notify_user', ['main'], 'direct')
    registerSimpleToolFactory(registry, BOT_LIST_SUBAGENTS_TOOL_NAME, ['main'], 'both')
    for (const botToolName of BOT_PROJECT_SESSION_TOOL_NAMES) {
        registerSimpleToolFactory(registry, botToolName, ['main'], 'both')
    }
    registerSimpleToolFactory(registry, 'ask', ['main'])
    return registry
}

describe('CLIProxyAPIAgentService bot policies', () => {
    it('enables project-free workingDirectory tools with strict allowlist across direct + Code Mode exec and prunes memories_add/title prompts', async () => {
        const bridge = new FakeNativeBridge()
        bridge.setRuntimeInfo({
            platform: 'darwin',
            userConfigDir: '/config',
            homeDir: '/Users/tester',
            tempDir: '/tmp',
        })
        bridge.setFile('/mock/bots/bot-1/.keep', '')
        bridge.setFile('/Users/tester/.coding-professional-agent/AGENTS.md', 'GLOBAL_BOT_ENV_RULE: use python3')
        bridge.setFile('/Users/tester/.coding-professional-agent/SYSTEM.md', 'FORBIDDEN_GLOBAL_SYSTEM_MD')
        bridge.setFile('/Users/tester/.coding-professional-agent/APPEND_SYSTEM.md', 'FORBIDDEN_GLOBAL_APPEND_MD')
        bridge.setFile('/config/coding-professional-agent/agent/SYSTEM.md', 'FORBIDDEN_GLOBAL_SYSTEM_MD')
        bridge.setFile('/config/coding-professional-agent/agent/APPEND_SYSTEM.md', 'FORBIDDEN_GLOBAL_APPEND_MD')

        const registry = makeRegistry('code')
        const service = new CLIProxyAPIAgentService({
            bridge,
            extensionRegistry: registry,
        })

        try {
            const prepared = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: null,
                projectPaths: [],
                workingDirectory: '/mock/bots/bot-1',
                allowedToolNames: BOT_ALLOWED_TOOLS,
                customSystemPrompt: 'CUSTOM_BOT_IDENTITY_PROMPT',
                ignoreGlobalSystemFiles: true,
                localMemoryEnabled: true,
                requestApproval: false,
                sessionId: 'bot-sess-1',
                retryDelaysMs: [2000],
                retryOnAllErrors: true,
            })

            const toolPreview = await previewToolSetForPrompt(prepared.tools, { sessionId: 'bot-sess-1' })
            const allExposedNames = new Set([
                ...prepared.tools.map((t) => t.name),
                ...toolPreview.tools.map((t) => t.name),
                ...toolPreview.nestedTools.map((t) => t.name),
            ])

            // Main Bot session acts as a lightweight coordinator: heavy execution tools are excluded
            expect(allExposedNames.has('read')).toBe(false)
            expect(allExposedNames.has('bash')).toBe(false)
            expect(allExposedNames.has('web_search')).toBe(false)
            expect(allExposedNames.has('memories_search')).toBe(true)
            expect(allExposedNames.has('memories_read')).toBe(true)
            expect(allExposedNames.has('spawn_agent')).toBe(true)
            expect(allExposedNames.has('send_message')).toBe(true)
            expect(allExposedNames.has('stop_agent')).toBe(true)
            expect(allExposedNames.has(BOT_LIST_SUBAGENTS_TOOL_NAME)).toBe(true)
            expect(allExposedNames.has('session_search')).toBe(true)
            expect(allExposedNames.has('exec')).toBe(true)
            // Direct-only Bot tools stay top-level and are never nested inside Code Mode exec
            expect(toolPreview.tools.map((t) => t.name)).toContain('bot_notify_user')
            expect(toolPreview.tools.map((t) => t.name)).toContain('bot_set_timer')
            expect(toolPreview.nestedTools.map((t) => t.name)).not.toContain('bot_notify_user')
            expect(toolPreview.nestedTools.map((t) => t.name)).not.toContain('bot_set_timer')
            // Bot project/session management + list_subagents tools have exposure='both' so they work in Direct AND Code Mode exec
            expect(toolPreview.tools.map((t) => t.name)).toContain(BOT_LIST_SUBAGENTS_TOOL_NAME)
            expect(toolPreview.nestedTools.map((t) => t.name)).toContain(BOT_LIST_SUBAGENTS_TOOL_NAME)
            for (const botToolName of BOT_PROJECT_SESSION_TOOL_NAMES) {
                expect(toolPreview.tools.map((t) => t.name)).toContain(botToolName)
                expect(toolPreview.nestedTools.map((t) => t.name)).toContain(botToolName)
            }

            for (const forbidden of ['read', 'bash', 'web_search', 'edit', 'write', 'todo', 'title', 'memories_add', 'session_create', 'ask']) {
                expect(allExposedNames.has(forbidden)).toBe(false)
            }

            expect(prepared.systemPrompt).toContain('CUSTOM_BOT_IDENTITY_PROMPT')
            expect(prepared.systemPrompt).toContain('GLOBAL_BOT_ENV_RULE: use python3')
            expect(prepared.systemPrompt).not.toContain('FORBIDDEN_GLOBAL_SYSTEM_MD')
            expect(prepared.systemPrompt).not.toContain('FORBIDDEN_GLOBAL_APPEND_MD')
            expect(prepared.systemPrompt).toContain('memories_search')
            expect(prepared.systemPrompt).toContain('memories_read')
            expect(prepared.systemPrompt).not.toContain('memories_add')
            expect(prepared.systemPrompt).not.toContain('call the title tool')
        } finally {
            await service.dispose()
        }
    })

    it('synthesizes & persists enhanced system prompt when bot model matches appliedModelIds, and skips when unmatched', async () => {
        const bridge = new FakeNativeBridge()
        bridge.setRuntimeInfo({
            platform: 'darwin',
            userConfigDir: '/config',
            homeDir: '/Users/tester',
            tempDir: '/tmp',
        })
        bridge.setFile('/mock/bots/bot-2/.keep', '')
        bridge.setFile('/Users/tester/.coding-professional-agent/AGENTS.md', 'VERBATIM_GLOBAL_AGENTS_RULE')
        bridge.setFile('/Users/tester/.coding-professional-agent/SYSTEM.md', 'SHOULD_BE_IGNORED_SYSTEM')
        bridge.setFile('/config/coding-professional-agent/agent/SYSTEM.md', 'SHOULD_BE_IGNORED_SYSTEM')

        const persistedPrompts = new Map<string, string>()
        bridge.SessionGetSystemPrompt = vi.fn(async (sid: string) => persistedPrompts.get(sid) ?? null)
        bridge.SessionSetSystemPrompt = vi.fn(async (sid: string, prompt: string) => {
            persistedPrompts.set(sid, prompt)
            return true
        })

        const streamInputs: ProtocolStreamInput[] = []
        const fakeClient: ProtocolClient = {
            cancel: async () => {},
            dispose: () => {},
            async *stream(input: ProtocolStreamInput, _opts?: ProtocolStreamOptions): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
                streamInputs.push(input)
                // Enhancement synthesis call vs main chat call
                const isSynthCall = (input.tools?.length ?? 0) === 0 && input.entries.some((e) => e.kind === 'user')
                const text = isSynthCall
                    ? 'Synthesized autonomous bot operational guidelines preserving read, bash, bot_set_timer, bot_notify_user.'
                    : 'Done silently.'
                const final: AssistantEntry = {
                    ...input.seed,
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text }],
                }
                yield { type: 'done', reason: 'stop', message: final }
                return final
            },
        }

        const registry = makeRegistry('direct')
        const service = new CLIProxyAPIAgentService({
            bridge,
            extensionRegistry: registry,
            createClient: () => fakeClient,
        })

        try {
            // Case 1: Model matches appliedModelIds -> synthesizes & persists enhanced prompt with verbatim AGENTS.md
            const preparedEnhanced = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel, unenhancedModel],
                projectPath: null,
                workingDirectory: '/mock/bots/bot-2',
                allowedToolNames: ['read', 'bash', 'bot_set_timer', 'bot_notify_user'],
                customSystemPrompt: 'BOT_CUSTOM_CORE_PROMPT',
                ignoreGlobalSystemFiles: true,
                requestApproval: false,
                sessionId: 'bot-sess-enh',
                isNewSession: true,
                systemPromptEnhancement: {
                    enabled: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: botModel.id,
                    appliedModelIds: [botModel.id],
                },
            })

            const wakeupEntry: UserEntry = {
                id: 'u-enh',
                sessionId: 'bot-sess-enh',
                createdAt: 1,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[wakeup]' }],
            }
            for await (const _ev of service.streamChat({
                runId: 'run-enh-1',
                prepared: preparedEnhanced,
                sessionId: 'bot-sess-enh',
                entries: [wakeupEntry],
                userEntry: wakeupEntry,
                isNewSession: true,
                turnVisibility: 'internal',
            })) {
                // drain
            }

            expect(bridge.SessionSetSystemPrompt).toHaveBeenCalledTimes(1)
            const savedPrompt = persistedPrompts.get('bot-sess-enh')
            expect(savedPrompt).toContain('Synthesized autonomous bot operational guidelines')
            expect(savedPrompt).toContain('VERBATIM_GLOBAL_AGENTS_RULE')
            expect(savedPrompt).not.toContain('SHOULD_BE_IGNORED_SYSTEM')

            // Case 2: Model does NOT match appliedModelIds -> uses raw assembled prompt without enhancement
            const preparedRaw = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: unenhancedModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel, unenhancedModel],
                projectPath: null,
                workingDirectory: '/mock/bots/bot-2',
                allowedToolNames: ['read', 'bash', 'bot_set_timer', 'bot_notify_user'],
                customSystemPrompt: 'BOT_CUSTOM_CORE_PROMPT',
                ignoreGlobalSystemFiles: true,
                requestApproval: false,
                sessionId: 'bot-sess-raw',
                isNewSession: true,
                systemPromptEnhancement: {
                    enabled: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: botModel.id,
                    appliedModelIds: [botModel.id],
                },
            })

            const rawCallsBefore = streamInputs.length
            const rawWakeup: UserEntry = {
                id: 'u-raw',
                sessionId: 'bot-sess-raw',
                createdAt: 2,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[wakeup]' }],
            }
            for await (const _ev of service.streamChat({
                runId: 'run-raw-1',
                prepared: preparedRaw,
                sessionId: 'bot-sess-raw',
                entries: [rawWakeup],
                userEntry: rawWakeup,
                isNewSession: true,
                turnVisibility: 'internal',
            })) {
                // drain
            }

            expect(bridge.SessionSetSystemPrompt).toHaveBeenCalledTimes(1)
            const rawChatCall = streamInputs[rawCallsBefore]
            expect(rawChatCall.systemPrompt).toContain('BOT_CUSTOM_CORE_PROMPT')
            expect(rawChatCall.systemPrompt).toContain('VERBATIM_GLOBAL_AGENTS_RULE')
            expect(rawChatCall.systemPrompt).not.toContain('call the title tool')
        } finally {
            await service.dispose()
        }
    })

    it('keeps subagent linkage intact in SubAgentHost & collectSpawnAgentToolCallIds during silent internal turns', async () => {
        const bridge = new FakeNativeBridge()
        bridge.setRuntimeInfo({
            platform: 'darwin',
            userConfigDir: '/config',
            homeDir: '/Users/tester',
            tempDir: '/tmp',
        })
        bridge.setFile('/mock/bots/bot-3/.keep', '')

        let mainTurnCount = 0
        let childToolNames: string[] = []
        const fakeClient: ProtocolClient = {
            cancel: async () => {},
            dispose: () => {},
            async *stream(input: ProtocolStreamInput): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
                const isParentCall = (input.tools ?? []).some((t) => t.name === 'spawn_agent')
                if (isParentCall) {
                    mainTurnCount += 1
                    if (mainTurnCount === 1) {
                        const final: AssistantEntry = {
                            ...input.seed,
                            status: 'done',
                            stopReason: 'toolUse',
                            content: [
                                {
                                    type: 'toolCall',
                                    id: 'tc-spawn-bot-1',
                                    name: 'spawn_agent',
                                    arguments: {
                                        name: 'MonitorWorker',
                                        model: botModel.id,
                                        prompt: 'Check disk status',
                                    },
                                },
                            ],
                        }
                        yield { type: 'done', reason: 'toolUse', message: final }
                        return final
                    }
                    const final: AssistantEntry = {
                        ...input.seed,
                        status: 'done',
                        stopReason: 'stop',
                        content: [{ type: 'text', text: 'Subagent finished quietly.' }],
                    }
                    yield { type: 'done', reason: 'stop', message: final }
                    return final
                }
                // Child subagent call: verify child has coding tools like edit/write (not restricted by main allowlist)
                childToolNames = (input.tools ?? []).map((t) => t.name)
                const final: AssistantEntry = {
                    ...input.seed,
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'Subagent check OK' }],
                }
                yield { type: 'done', reason: 'stop', message: final }
                return final
            },
        }

        const registry = makeRegistry('direct')
        const service = new CLIProxyAPIAgentService({
            bridge,
            extensionRegistry: registry,
            createClient: () => fakeClient,
        })

        try {
            const prepared = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: null,
                workingDirectory: '/mock/bots/bot-3',
                allowedToolNames: BOT_ALLOWED_TOOLS,
                customSystemPrompt: 'BOT_SUBAGENT_PROMPT',
                ignoreGlobalSystemFiles: true,
                requestApproval: false,
                sessionId: 'bot-sess-sub',
            })

            const wakeup: UserEntry = {
                id: 'u-sub-1',
                sessionId: 'bot-sess-sub',
                createdAt: 10,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[wakeup]' }],
            }

            let finalEntries: ConversationEntry[] = []
            for await (const ev of service.streamChat({
                runId: 'run-sub-1',
                prepared,
                sessionId: 'bot-sess-sub',
                entries: [wakeup],
                userEntry: wakeup,
                turnVisibility: 'internal',
            })) {
                if (ev.type === 'agent-end' && ev.entries) {
                    finalEntries = [...ev.entries]
                }
            }

            // UI projection is completely silent
            expect(projectConversation(finalEntries)).toEqual([])
            // Raw entries preserve spawn_agent call for SubAgentHost / SubAgentPanel linkage
            const spawnCallIds = collectSpawnAgentToolCallIds(finalEntries)
            expect(spawnCallIds.has('tc-spawn-bot-1')).toBe(true)
            const subAgents = service.subAgents.list('bot-sess-sub')
            expect(subAgents).toHaveLength(1)
            expect(subAgents[0].parentSessionId).toBe('bot-sess-sub')
            expect(subAgents[0].name).toBe('MonitorWorker')
            // Child subagent retains full role/coding tools and excludes bot main-only tools
            expect(childToolNames).toContain('edit')
            expect(childToolNames).toContain('write')
            expect(childToolNames).not.toContain('bot_set_timer')
            expect(childToolNames).not.toContain('bot_notify_user')
            expect(childToolNames).not.toContain('ask')
        } finally {
            await service.dispose()
        }
    })

    it('invalidates cached sessionSystemPrompts when systemPromptRevision changes after editing a Bot', async () => {
        const bridge = new FakeNativeBridge()
        bridge.setRuntimeInfo({
            platform: 'darwin',
            userConfigDir: '/config',
            homeDir: '/Users/tester',
            tempDir: '/tmp',
        })
        bridge.setFile('/mock/bots/bot-rev/.keep', '')
        let persistedPrompt: string | null = null
        ;(bridge as any).SessionGetSystemPrompt = vi.fn(async () => persistedPrompt)
        ;(bridge as any).SessionSetSystemPrompt = vi.fn(async (_sid: string, prompt: string) => {
            persistedPrompt = prompt
            return true
        })

        let synthCount = 0
        const fakeClient: ProtocolClient = {
            cancel: async () => {},
            dispose: () => {},
            async *stream(input: ProtocolStreamInput, _opts?: ProtocolStreamOptions): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
                const isSynth = (input.tools?.length ?? 0) === 0 && input.entries.some((e) => e.kind === 'user')
                const text = isSynth
                    ? `Synthesized autonomous bot operational guidelines v${++synthCount} preserving read, bash, bot_set_timer, bot_notify_user.`
                    : `Reply using ${input.systemPrompt}`
                const final: AssistantEntry = {
                    ...input.seed,
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text }],
                }
                yield { type: 'done', reason: 'stop', message: final }
                return final
            },
        }

        const registry = makeRegistry('direct')
        const service = new CLIProxyAPIAgentService({
            bridge,
            extensionRegistry: registry,
            createClient: () => fakeClient,
        })

        try {
            const p1 = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: null,
                workingDirectory: '/mock/bots/bot-rev',
                allowedToolNames: ['read', 'bash', 'bot_set_timer', 'bot_notify_user'],
                customSystemPrompt: 'BASE_PROMPT_V1',
                systemPromptRevision: 'claude-sonnet-4-5:100:14',
                ignoreGlobalSystemFiles: true,
                requestApproval: false,
                sessionId: 'bot-sess-rev',
                systemPromptEnhancement: {
                    enabled: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: botModel.id,
                    appliedModelIds: [botModel.id],
                },
            })
            const u1: UserEntry = { id: 'u-r1', sessionId: 'bot-sess-rev', createdAt: 1, kind: 'user', content: [{ type: 'text', text: 'hi' }] }
            for await (const _ev of service.streamChat({ runId: 'r1', prepared: p1, sessionId: 'bot-sess-rev', entries: [u1], userEntry: u1 })) {
                // drain
            }
            expect(synthCount).toBe(1)

            // Simulate main-process bot:update clearing persisted prompt in SQLite
            persistedPrompt = null

            // Preparing with a new systemPromptRevision must evict in-memory sessionSystemPrompts cache and re-synthesize
            const p2 = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: null,
                workingDirectory: '/mock/bots/bot-rev',
                allowedToolNames: ['read', 'bash', 'bot_set_timer', 'bot_notify_user'],
                customSystemPrompt: 'BASE_PROMPT_V2',
                systemPromptRevision: 'claude-sonnet-4-5:200:14',
                ignoreGlobalSystemFiles: true,
                requestApproval: false,
                sessionId: 'bot-sess-rev',
                systemPromptEnhancement: {
                    enabled: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: botModel.id,
                    appliedModelIds: [botModel.id],
                },
            })
            const u2: UserEntry = { id: 'u-r2', sessionId: 'bot-sess-rev', createdAt: 2, kind: 'user', content: [{ type: 'text', text: 'hi again' }] }
            for await (const _ev of service.streamChat({ runId: 'r2', prepared: p2, sessionId: 'bot-sess-rev', entries: [u1, u2], userEntry: u2 })) {
                // drain
            }
            expect(synthCount).toBe(2)
        } finally {
            await service.dispose()
        }
    })

    it('exposes the 5 real botAgentEntry project/session tools in Direct AND real Code Mode for Bot main sessions only, and executes nested bot_search_project_sessions', async () => {
        const bridge = new FakeNativeBridge()
        bridge.setRuntimeInfo({
            platform: 'darwin',
            userConfigDir: '/config',
            homeDir: '/Users/tester',
            tempDir: '/tmp',
        })
        bridge.setFile('/mock/bots/bot-real/.keep', '')
        bridge.setFile('/mock/project/.keep', '')

        const registry = new ExtensionRegistry()
        const settingsSnapshot = { toolMode: 'code', codeMode: { toolMode: 'code' } }
        const fakeProjects = [
            {
                id: 'proj-real-1',
                name: 'Real Repo',
                path: '/mock/project',
                paths: ['/mock/project'],
                pinned: false,
                createdAt: 1,
                updatedAt: 1,
            },
        ]
        const fakeSessions = [
            { id: 'bot-sess-real', title: 'Issue Bot', botId: 'bot-real', pinned: false, createdAt: 1, updatedAt: 1 },
            {
                id: 'ordinary-sess-1',
                title: 'Normal Chat',
                projectId: 'proj-real-1',
                pinned: false,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            },
        ]
        const ctx = {
            pluginId: 'cpa.core.bot',
            generation: 1,
            runtime: 'agent',
            register: (contribution: any) => {
                if (contribution.kind === 'tool-factory') {
                    registry.registerToolFactory(contribution.value)
                } else if (contribution.kind === 'resource-provider') {
                    registry.registerResourceProvider(contribution.value)
                }
                return { dispose() {} }
            },
            getService: (token: any) => {
                if (token === SettingsServiceToken || token?.id === SettingsServiceToken?.id) {
                    return {
                        get: async () => settingsSnapshot,
                        getSnapshot: () => settingsSnapshot,
                        subscribe: () => () => {},
                    }
                }
                if (token === SessionServiceToken || token?.id === SessionServiceToken?.id) {
                    return {
                        getSnapshot: () => fakeSessions,
                        list: async () => fakeSessions,
                        get: async (id: string) => fakeSessions.find((s) => s.id === id),
                    }
                }
                if (token === ProjectServiceToken || token?.id === ProjectServiceToken?.id) {
                    return {
                        getSnapshot: () => fakeProjects,
                        list: async () => fakeProjects,
                    }
                }
                return undefined
            },
            capabilityClient: (() => {
                const listeners = new Set<(payload: any) => void>()
                const pendingDeliveries = new Map<string, (result: any) => void>()
                return {
                    has: () => true,
                    subscribe: (_channel: string, cb: (payload: any) => void) => {
                        listeners.add(cb)
                        return () => { listeners.delete(cb) }
                    },
                    invoke: vi.fn(async (method: string, args?: unknown[]) => {
                        if (method === 'code-cell:command') {
                            const cmd = (args?.[0] ?? {}) as any
                            if (cmd.type === 'prepare') return { ok: true }
                            if (cmd.type === 'deliver') {
                                pendingDeliveries.get(cmd.invocationId)?.(cmd.result)
                                return { ok: true }
                            }
                            if (cmd.type === 'start') {
                                const invocationId = 'nested-bot-search-1'
                                const delivered = new Promise<any>((resolve) => {
                                    pendingDeliveries.set(invocationId, resolve)
                                })
                                for (const cb of listeners) {
                                    cb({
                                        requestId: cmd.requestId,
                                        event: {
                                            type: 'tool-request',
                                            request: {
                                                cellId: 'cell-1',
                                                invocationId,
                                                toolName: 'bot_search_project_sessions',
                                                input: {},
                                            },
                                        },
                                    })
                                }
                                const nestedResult = await delivered
                                const textOut = nestedResult?.content?.[0]?.text ?? ''
                                return {
                                    cellId: 'cell-1',
                                    status: 'completed',
                                    content: [{ type: 'text', text: textOut }],
                                }
                            }
                            return { ok: true }
                        }
                        return null
                    }),
                }
            })(),
        } as unknown as PluginContext

        // Activate REAL botAgentEntry + REAL codeModeAgentEntry in the same registry
        botAgentEntry.activate(ctx)
        codeModeAgentEntry.activate(ctx)
        const service = new CLIProxyAPIAgentService({
            bridge,
            extensionRegistry: registry,
        })

        try {
            const botPrepared = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: null,
                projectPaths: [],
                workingDirectory: '/mock/bots/bot-real',
                allowedToolNames: BOT_ALLOWED_TOOLS,
                customSystemPrompt: 'BOT_PROMPT',
                ignoreGlobalSystemFiles: true,
                requestApproval: false,
                sessionId: 'bot-sess-real',
            })
            const botPreview = await previewToolSetForPrompt(botPrepared.tools, { sessionId: 'bot-sess-real' })
            for (const name of BOT_PROJECT_SESSION_TOOL_NAMES) {
                expect(botPreview.tools.map((t) => t.name)).toContain(name)
                expect(botPreview.nestedTools.map((t) => t.name)).toContain(name)
            }

            // Execute through the REAL AgentLoop + Code Mode exec dispatcher so AgentLoop itself injects
            // dispatchNestedTool and forwards sessionId='bot-sess-real' into bot_search_project_sessions
            let turn = 0
            const loopClient: ProtocolClient = {
                cancel: async () => {},
                dispose: () => {},
                async *stream(input: ProtocolStreamInput): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
                    turn += 1
                    const final: AssistantEntry =
                        turn === 1
                            ? {
                                  ...input.seed,
                                  status: 'done',
                                  stopReason: 'toolUse',
                                  content: [
                                      {
                                          type: 'toolCall',
                                          id: 'exec-call-1',
                                          name: 'exec',
                                          arguments: {
                                              description: 'Search project sessions via Code Mode',
                                              source: 'const res = await tools.bot_search_project_sessions({}); text(res);',
                                          },
                                      },
                                  ],
                              }
                            : {
                                  ...input.seed,
                                  status: 'done',
                                  stopReason: 'stop',
                                  content: [{ type: 'text', text: 'Completed check.' }],
                              }
                    yield { type: 'done', reason: final.stopReason === 'toolUse' ? 'toolUse' : 'stop', message: final }
                    return final
                },
            }
            const loopEvents: any[] = []
            for await (const ev of new AgentLoop({ client: loopClient }).run({
                runId: 'run-bot-cm-1',
                sessionId: 'bot-sess-real',
                model: botModel,
                entries: [],
                systemPrompt: botPrepared.systemPrompt,
                tools: botPrepared.tools,
                requestApproval: false,
            })) {
                loopEvents.push(ev)
            }
            const execEnd = loopEvents.find((e) => e.type === 'tool-end' && e.toolCallId === 'exec-call-1')
            expect(execEnd).toBeDefined()
            expect(execEnd.isError).toBe(false)
            const execText = JSON.stringify(execEnd.result)
            expect(execText).toContain('proj-real-1')
            expect(execText).toContain('ordinary-sess-1')

            const normalPrepared = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: '/mock/project',
                projectPaths: ['/mock/project'],
                requestApproval: false,
                sessionId: 'ordinary-sess-1',
            })
            const normalPreview = await previewToolSetForPrompt(normalPrepared.tools, { sessionId: 'ordinary-sess-1' })
            const normalAllNames = new Set([
                ...normalPrepared.tools.map((t) => t.name),
                ...normalPreview.tools.map((t) => t.name),
                ...normalPreview.nestedTools.map((t) => t.name),
            ])
            for (const name of BOT_PROJECT_SESSION_TOOL_NAMES) {
                expect(normalAllNames.has(name)).toBe(false)
            }
        } finally {
            await service.dispose()
        }
    })

    it('forces subagents enabled and exposes async non-blocking subagent tool descriptions when subagentExecutionMode is async', async () => {
        const bridge = new FakeNativeBridge()
        bridge.setRuntimeInfo({
            platform: 'darwin',
            userConfigDir: '/config',
            homeDir: '/Users/tester',
            tempDir: '/tmp',
        })
        bridge.setFile('/mock/bots/bot-async/.keep', '')
        const registry = makeRegistry('direct')
        const service = new CLIProxyAPIAgentService({
            bridge,
            extensionRegistry: registry,
        })

        try {
            const prepared = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: null,
                projectPaths: [],
                workingDirectory: '/mock/bots/bot-async',
                allowedToolNames: BOT_ALLOWED_TOOLS,
                customSystemPrompt: 'ASYNC_BOT_PROMPT',
                ignoreGlobalSystemFiles: true,
                subagentsSettings: { enabled: false, concurrency: 3, maxPerSession: 3, maxDepth: 1 },
                ensureSubagentsEnabled: true,
                subagentExecutionMode: 'async',
                requestApproval: false,
                sessionId: 'bot-sess-async',
            })

            const spawnTool = prepared.tools.find((t) => t.name === 'spawn_agent')
            const sendTool = prepared.tools.find((t) => t.name === 'send_message')
            expect(spawnTool).toBeDefined()
            expect(sendTool).toBeDefined()
            expect(spawnTool?.description).toContain('asynchronously in the background')
            expect(sendTool?.description).toContain('asynchronously without blocking')
            expect(prepared.tools.find((t) => t.name === 'read')).toBeUndefined()
            expect(prepared.tools.find((t) => t.name === 'bash')).toBeUndefined()
        } finally {
            await service.dispose()
        }
    })

    it('abort(runId) on session B does NOT abort running async background subagent belonging to Bot session A', async () => {
        const bridge = new FakeNativeBridge()
        bridge.setRuntimeInfo({
            platform: 'darwin',
            userConfigDir: '/config',
            homeDir: '/Users/tester',
            tempDir: '/tmp',
        })
        bridge.setFile('/mock/bots/bot-a/.keep', '')
        bridge.setFile('/mock/proj-b/.keep', '')

        let releaseChildA!: () => void
        const childAGate = new Promise<void>((resolve) => {
            releaseChildA = resolve
        })
        let childAStartedResolve!: () => void
        const childAStarted = new Promise<void>((resolve) => {
            childAStartedResolve = resolve
        })
        let sessionBStartedResolve!: () => void
        const sessionBStarted = new Promise<void>((resolve) => {
            sessionBStartedResolve = resolve
        })
        let childAAborted = false
        let childACompleted = false
        let botATurn = 0

        const fakeClient: ProtocolClient = {
            cancel: async () => {},
            dispose: () => {},
            async *stream(input: ProtocolStreamInput, options?: { signal?: AbortSignal }): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
                const signal = options?.signal
                const text = input.entries
                    .filter((e): e is UserEntry => e.kind === 'user')
                    .map((e) => e.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
                    .join('\n')
                const isBotAParent = text.includes('dispatch-worker-a') && (input.tools ?? []).some((t) => t.name === 'spawn_agent')
                if (isBotAParent) {
                    botATurn += 1
                    if (botATurn === 1) {
                        const final: AssistantEntry = {
                            ...input.seed,
                            status: 'done',
                            stopReason: 'toolUse',
                            content: [
                                {
                                    type: 'toolCall',
                                    id: 'tc-a-spawn',
                                    name: 'spawn_agent',
                                    arguments: {
                                        name: 'BgWorkerA',
                                        model: botModel.id,
                                        prompt: 'child-a-work',
                                    },
                                },
                            ],
                        }
                        yield { type: 'done', reason: 'toolUse', message: final }
                        return final
                    }
                    const final: AssistantEntry = {
                        ...input.seed,
                        status: 'done',
                        stopReason: 'stop',
                        content: [{ type: 'text', text: 'Dispatched BgWorkerA!' }],
                    }
                    yield { type: 'done', reason: 'stop', message: final }
                    return final
                }
                if (text.includes('child-a-work')) {
                    childAStartedResolve()
                    await new Promise<void>((resolve, reject) => {
                        const onAbort = () => {
                            childAAborted = true
                            reject(new Error('child A aborted'))
                        }
                        if (signal?.aborted) {
                            onAbort()
                            return
                        }
                        signal?.addEventListener('abort', onAbort, { once: true })
                        void childAGate.then(() => {
                            signal?.removeEventListener('abort', onAbort)
                            resolve()
                        })
                    })
                    childACompleted = true
                    const final: AssistantEntry = {
                        ...input.seed,
                        status: 'done',
                        stopReason: 'stop',
                        content: [{ type: 'text', text: 'Child A finished cleanly' }],
                    }
                    yield { type: 'done', reason: 'stop', message: final }
                    return final
                }
                // Session B hangs until aborted
                sessionBStartedResolve()
                await new Promise<void>((_resolve, reject) => {
                    if (signal?.aborted) {
                        reject(new Error('Session B aborted'))
                        return
                    }
                    signal?.addEventListener('abort', () => reject(new Error('Session B aborted')), { once: true })
                })
                const final: AssistantEntry = {
                    ...input.seed,
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'never' }],
                }
                yield { type: 'done', reason: 'stop', message: final }
                return final
            },
        }

        const registry = makeRegistry('direct')
        const service = new CLIProxyAPIAgentService({
            bridge,
            extensionRegistry: registry,
            createClient: () => fakeClient,
        })

        try {
            const prepA = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: null,
                projectPaths: [],
                workingDirectory: '/mock/bots/bot-a',
                allowedToolNames: BOT_ALLOWED_TOOLS,
                customSystemPrompt: 'BOT_A_PROMPT',
                ignoreGlobalSystemFiles: true,
                subagentsSettings: { enabled: false, concurrency: 3, maxPerSession: 3, maxDepth: 1 },
                ensureSubagentsEnabled: true,
                subagentExecutionMode: 'async',
                requestApproval: false,
                sessionId: 'bot-sess-A',
            })
            const userA: UserEntry = {
                id: 'u-a',
                sessionId: 'bot-sess-A',
                createdAt: 1,
                kind: 'user',
                content: [{ type: 'text', text: 'dispatch-worker-a' }],
            }
            for await (const _ev of service.streamChat({
                runId: 'run-A-1',
                prepared: prepA,
                sessionId: 'bot-sess-A',
                entries: [userA],
                userEntry: userA,
            })) {
                // Bot A finishes immediately while BgWorkerA stays running in background
            }
            await childAStarted

            // Start unrelated Session B and then abort Session B by runId
            const prepB = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel],
                projectPath: '/mock/proj-b',
                projectPaths: ['/mock/proj-b'],
                requestApproval: false,
                sessionId: 'sess-B',
            })
            const userB: UserEntry = {
                id: 'u-b',
                sessionId: 'sess-B',
                createdAt: 2,
                kind: 'user',
                content: [{ type: 'text', text: 'work-b' }],
            }
            const runBPromise = (async () => {
                try {
                    for await (const _ev of service.streamChat({
                        runId: 'run-B-1',
                        prepared: prepB,
                        sessionId: 'sess-B',
                        entries: [userB],
                        userEntry: userB,
                    })) {
                        // streaming B
                    }
                } catch {
                    // aborted expected
                }
            })()
            await sessionBStarted

            service.abort('run-B-1')
            await runBPromise

            // Child A MUST NOT have been aborted by abort('run-B-1')
            expect(childAAborted).toBe(false)
            releaseChildA()
            await new Promise((r) => setTimeout(r, 40))
            expect(childACompleted).toBe(true)
            expect(service.subAgents.list('bot-sess-A')[0]?.status).toBe('completed')
        } finally {
            await service.dispose()
        }
    })

    it('uses independent subagentRoles in Bot system prompt and SubAgentHost without inheriting global subagent roles', async () => {
        const bridge = new FakeNativeBridge()
        bridge.setRuntimeInfo({
            platform: 'darwin',
            userConfigDir: '/config',
            homeDir: '/Users/tester',
            tempDir: '/tmp',
        })
        bridge.setFile('/mock/bots/bot-roles-iso/.keep', '')

        const coderModel: ModelCatalogEntry = {
            ...botModel,
            id: 'gpt-6.2-sol',
            label: 'GPT 6.2 Sol',
            reasoningLevels: [
                { id: 'medium', requestValue: 'medium' },
                { id: 'high', requestValue: 'high' },
            ],
        }
        const globalOnlyModel: ModelCatalogEntry = {
            ...botModel,
            id: 'global-only-model',
            label: 'Global Only Model',
        }

        const childModelIds: string[] = []
        const childDeveloperPrompts: string[] = []
        const fakeClient: ProtocolClient = {
            cancel: async () => {},
            dispose: () => {},
            async *stream(
                input: ProtocolStreamInput,
                _opts?: ProtocolStreamOptions,
            ): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
                childModelIds.push(input.model.id)
                childDeveloperPrompts.push(input.developerPrompt ?? '')
                const final: AssistantEntry = {
                    ...input.seed,
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'Done' }],
                }
                yield { type: 'done', reason: 'stop', message: final }
                return final
            },
        }

        const registry = makeRegistry('direct')
        const service = new CLIProxyAPIAgentService({
            bridge,
            extensionRegistry: registry,
            createClient: () => fakeClient,
        })

        const globalRoles = [
            {
                id: 'global-role-legacy',
                name: 'Global Legacy',
                description: 'Global only instructions',
                modelId: globalOnlyModel.id,
                reasoningEffort: 'high',
            },
        ]
        const botRoles = [
            {
                id: 'bot-role-explore',
                name: '探索',
                description: 'Bot explore instructions',
                modelId: '',
                reasoningEffort: 'default',
                preset: true,
            },
            {
                id: 'bot-role-code',
                name: '编码',
                description: 'Bot dedicated coding instructions',
                modelId: coderModel.id,
                reasoningEffort: 'high',
                preset: true,
            },
        ]

        try {
            const prepared = await service.prepare({
                baseUrl: 'https://api.example.com',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel, coderModel, globalOnlyModel],
                projectPath: null,
                projectPaths: [],
                workingDirectory: '/mock/bots/bot-roles-iso',
                allowedToolNames: BOT_ALLOWED_TOOLS,
                customSystemPrompt: 'BOT_BASE_PROMPT',
                ignoreGlobalSystemFiles: true,
                subagentsSettings: {
                    enabled: false,
                    concurrency: 5,
                    maxPerSession: 3,
                    maxDepth: 1,
                    roles: globalRoles,
                },
                ensureSubagentsEnabled: true,
                subagentRoles: botRoles,
                subagentExecutionMode: 'sync',
                requestApproval: false,
                sessionId: 'bot-sess-roles-iso',
            })

            // Bot system prompt contains dedicated Bot roles and NEVER inherits global roles
            expect(prepared.systemPrompt).toContain('<id>bot-role-explore</id>')
            expect(prepared.systemPrompt).toContain('<id>bot-role-code</id>')
            expect(prepared.systemPrompt).toContain('Bot dedicated coding instructions')
            expect(prepared.systemPrompt).not.toContain('global-role-legacy')
            expect(prepared.systemPrompt).not.toContain('Global only instructions')
            expect(prepared.subagentsSettings?.roles).toEqual(botRoles)

            // Spawning with Bot role uses Bot-configured model & prompt
            await service.subAgents.spawn('Implement feature X', {
                name: 'coder-worker',
                role: 'bot-role-code',
                parentSessionId: 'bot-sess-roles-iso',
            })
            expect(childModelIds[0]).toBe(coderModel.id)
            expect(childDeveloperPrompts[0]).toContain('Bot dedicated coding instructions')

            // Spawning with a global-only role name must NOT resolve to global-only-model
            await service.subAgents.spawn('Should ignore global role', {
                name: 'unknown-worker',
                role: 'global-role-legacy',
                parentSessionId: 'bot-sess-roles-iso',
            })
            expect(childModelIds[1]).toBe(botModel.id)
            expect(childDeveloperPrompts[1]).not.toContain('Global only instructions')

            // Subsequent ordinary prepare() omitting subagentsSettings MUST NOT inherit Bot roles
            // from latestSnapshot; it must fall back to the un-overridden base global settings.
            const normalPrepared = await service.prepare({
                baseUrl: 'http://127.0.0.1:8317',
                apiKey: 'secret-key',
                modelId: botModel.id,
                reasoningLevel: 'medium',
                speed: 'standard',
                models: [botModel, coderModel, globalOnlyModel],
                projectPath: null,
                projectPaths: [],
                sessionId: 'normal-sess-after-bot',
            })
            expect(normalPrepared.subagentsSettings?.enabled).toBe(false)
            expect(normalPrepared.subagentsSettings?.roles).toEqual(globalRoles)
            expect(normalPrepared.systemPrompt).not.toContain('Bot dedicated coding instructions')
        } finally {
            await service.dispose()
        }
    })
})
