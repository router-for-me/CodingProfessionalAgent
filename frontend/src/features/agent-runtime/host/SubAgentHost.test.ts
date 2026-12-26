import { describe, expect, it, vi } from 'vitest'
import type {
    AgentTool,
    AssistantEntry,
    ConversationEntry,
    ModelCatalogEntry,
    ProtocolClient,
    SubAgentRecord,
    UserEntry,
} from '@cpa/plugin-api'
import type { PreparedAgentRun } from '@/features/agent/types'
import { AgentLoop, USER_PROMPT_HOOK_CONTEXT_PREFIX } from '../agent/agentLoop'
import type { AgentRunEvent } from '../agent/types'
import {
    collectSpawnAgentToolCallIds,
    isLinkedSubAgent,
    parseModelSpec,
    resolveCatalogModel,
    resolveChildReasoning,
    resolveInterruptedUserReplay,
    SubAgentHost,
    type SubAgentRunRequest,
} from './SubAgentHost'

const model: ModelCatalogEntry = {
    id: 'parent-model',
    label: 'Parent',
    supportsFast: true,
    reasoningLevels: [{ id: 'medium', requestValue: 'medium' }],
    input: ['text'],
    contextWindow: 128_000,
    maxTokens: 8_192,
}

const altModel: ModelCatalogEntry = {
    ...model,
    id: 'flash',
    label: 'Flash',
}

const readTool: AgentTool = {
    name: 'read',
    label: 'read',
    description: 'Read files',
    parameters: { type: 'object', properties: {} },
    validate: (input) => (input ?? {}) as Record<string, unknown>,
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
}

function preparedRun(): PreparedAgentRun {
    return {
        baseUrl: 'http://127.0.0.1:8317',
        apiKey: 'key',
        model,
        reasoningEffort: 'medium',
        speed: 'standard',
        requestApproval: false,
        fastContextCompaction: true,
        agentDir: '/cfg/agent',
        projectCwd: '/repo',
        projectPaths: ['/repo'],
        tools: [readTool],
        snapshot: {
            contextFiles: [],
            skills: [],
            prompts: [],
            systemPrompt: 'parent prompt',
            diagnostics: [],
        },
        diagnostics: [],
        systemPrompt: 'parent prompt',
        supportsImages: false,
        skills: [],
        prompts: [],
    }
}

function assistant(sessionId: string, text: string): AssistantEntry {
    return {
        id: `a-${text}`,
        sessionId,
        createdAt: 1,
        kind: 'assistant',
        content: [{ type: 'text', text }],
        stopReason: 'stop',
        status: 'done',
    }
}

function gate() {
    let open!: () => void
    const wait = new Promise<void>((resolve) => { open = resolve })
    return { wait, open }
}

async function* scriptedRun(
    request: SubAgentRunRequest,
    replies: string[],
): AsyncGenerator<AgentRunEvent> {
    const text = replies.shift() ?? 'done'
    const entry = assistant(request.sessionId, text)
    yield {
        type: 'agent-start',
        runId: request.runId,
        sessionId: request.sessionId,
    }
    yield {
        type: 'assistant-end',
        runId: request.runId,
        sessionId: request.sessionId,
        entry,
    }
    yield {
        type: 'agent-end',
        runId: request.runId,
        sessionId: request.sessionId,
        entries: [request.userEntry, entry],
    }
}

describe('SubAgentHost', () => {
    it('emits only live upserts to incremental listeners while preserving full snapshots for existing listeners', async () => {
        const host = new SubAgentHost({
            generateId: () => 'new-child',
            now: () => 10,
            run: (request) => scriptedRun(request, ['done']),
        })
        host.configure({ prepared: preparedRun(), codingTools: [readTool], models: [model] })
        host.setParentContext({ sessionId: 'bot', runId: 'run' })
        const snapshots: string[][] = []
        const updates: SubAgentRecord[][] = []
        host.subscribe({ onStateChange: (agents) => snapshots.push(agents.map((agent) => agent.id)) })
        host.subscribe({ stateMode: 'upserts', onStateChange: (agents) => updates.push([...agents]) })
        host.hydrate([{
            id: 'previous', sessionId: 'old-child', parentSessionId: 'other', name: 'Previous',
            color: 'blue', icon: 'sparkle', modelId: model.id, status: 'completed', createdAt: 1, updatedAt: 1,
        }])
        expect(snapshots).toEqual([[], ['previous']])
        expect(updates).toEqual([])

        await host.spawn('work', { name: 'Worker' })
        expect(updates[0]).toMatchObject([{ id: 'new-child', startHookState: 'pending' }])
        expect(updates[updates.length - 1]).toMatchObject([{ id: 'new-child', status: 'completed', lastMessage: 'done' }])
        expect(updates.every((records) => records.length === 1 && records[0]?.id === 'new-child')).toBe(true)
        expect(snapshots[snapshots.length - 1]).toEqual(['previous', 'new-child'])
    })

    it('uses the model-provided name and returns the last assistant message', async () => {
        const replies = ['final answer 146']
        let childSystemPrompt = ''
        const host = new SubAgentHost({
            generateId: () => 'agent-1',
            now: () => 10,
            run: (request) => {
                childSystemPrompt = request.systemPrompt
                return scriptedRun(request, replies)
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, altModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const result = await host.spawn('solve the problem', { name: 'Atlas' })
        expect(result.isError).toBeFalsy()
        expect(result.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent Atlas id=agent-1 context_tokens=9 (estimated) max_context_tokens=128000 context_usage=0.01% (estimated)]\nfinal answer 146',
        })
        const record = host.get('agent-1')
        expect(record?.name).toBe('Atlas')
        expect(childSystemPrompt).toContain('You are a sub-agent named Atlas.')
        expect(record?.status).toBe('completed')
        expect(record?.parentSessionId).toBe('parent')
        expect(record?.lastMessage).toBe('final answer 146')
        expect(record?.modelId).toBe('parent-model')
        expect(record?.reasoningEffort).toBe('medium')
    })

    it('keeps run-scoped tools and prepared state isolated across parent sessions', async () => {
        const requests: SubAgentRunRequest[] = []
        const host = new SubAgentHost({
            generateId: (() => {
                let count = 0
                return () => `isolated-${++count}`
            })(),
            now: () => 10,
            run: (request) => {
                requests.push(request)
                return scriptedRun(request, ['isolated child done'])
            },
        })
        const projectTool: AgentTool = {
            ...readTool,
            name: 'project-a-read',
            label: 'project-a-read',
        }
        const projectPrepared = {
            ...preparedRun(),
            projectCwd: '/repo-a',
            projectPaths: ['/repo-a'],
            tools: [projectTool],
        }
        const pureChatPrepared = {
            ...preparedRun(),
            projectCwd: undefined,
            projectPaths: [],
            tools: [],
        }
        const projectConfig = {
            prepared: projectPrepared,
            codingTools: [projectTool],
            models: [model],
        }
        const pureChatConfig = {
            prepared: pureChatPrepared,
            codingTools: [],
            models: [model],
        }

        host.configure(projectConfig)
        host.setParentContext(
            { sessionId: 'project-session', runId: 'project-run' },
            projectConfig,
        )
        host.configure(pureChatConfig)
        host.setParentContext(
            { sessionId: 'pure-chat-session', runId: 'pure-chat-run' },
            pureChatConfig,
        )
        host.clearParentContext('pure-chat-session', 'pure-chat-run')

        const result = await host.spawn('inspect project A', {
            name: 'ScopedWorker',
            parentSessionId: 'project-session',
        })

        expect(result.isError).toBeFalsy()
        expect(requests).toHaveLength(1)
        expect(requests[0]?.prepared).toBe(projectPrepared)
        expect(requests[0]?.tools.map((tool) => tool.name)).toEqual([
            'project-a-read',
        ])
        expect(requests[0]?.systemPrompt).toContain(
            'Current working directory: /repo-a',
        )
    })

    it('passes the requested catalog model into the child run', async () => {
        const replies = ['used flash']
        let seenModelId = ''
        const host = new SubAgentHost({
            generateId: () => 'agent-flash',
            now: () => 10,
            run: (request) => {
                seenModelId = request.model.id
                return scriptedRun(request, replies)
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, altModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        await host.spawn('solve with flash', {
            name: 'Flash',
            modelId: 'flash',
        })
        expect(seenModelId).toBe('flash')
        expect(host.get('agent-flash')?.modelId).toBe('flash')
    })

    it('sends an unknown requested model id upstream instead of the parent model', async () => {
        const replies = ['used requested']
        let seenModelId = ''
        const host = new SubAgentHost({
            generateId: () => 'agent-custom',
            now: () => 10,
            run: (request) => {
                seenModelId = request.model.id
                return scriptedRun(request, replies)
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, altModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        await host.spawn('use a custom slug', {
            name: 'Custom',
            modelId: 'gpt-mini',
        })
        expect(seenModelId).toBe('gpt-mini')
        expect(host.get('agent-custom')?.modelId).toBe('gpt-mini')
    })

    it('matches catalog models by label and keeps unknown ids for the wire', () => {
        expect(resolveCatalogModel([model, altModel], 'Flash', model).id).toBe('flash')
        expect(resolveCatalogModel([model, altModel], 'FLASH', model).id).toBe('flash')
        expect(resolveCatalogModel([model, altModel], 'gpt-mini', model)).toEqual({
            ...model,
            id: 'gpt-mini',
            label: 'gpt-mini',
        })
        expect(resolveCatalogModel([model, altModel], undefined, model).id).toBe(
            'parent-model',
        )

        const persistentParent: ModelCatalogEntry = {
            ...model,
            id: 'gpt-persistent-parent',
            label: 'GPT Persistent Parent',
            reasoningLevels: [
                { id: 'persistent', requestValue: 'persistent' },
                { id: 'high', requestValue: 'high' },
            ],
            cpaCapabilities: { webSearch: true },
            persistentConfig: {
                instructions: 'Persistent instructions',
                turnBudget: {
                    instructions: 'Budget instructions',
                    deadlineTemplate: 'Deadline: {{ deadline }}',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 3600,
                },
            },
        }
        const unknownResolved = resolveCatalogModel(
            [persistentParent],
            'unknown-custom-model',
            persistentParent,
        )
        expect(unknownResolved.id).toBe('unknown-custom-model')
        expect(unknownResolved.persistentConfig).toBeUndefined()
        expect(unknownResolved.cpaCapabilities).toBeUndefined()
        expect(unknownResolved.reasoningLevels).toEqual([{ id: 'high', requestValue: 'high' }])
        expect(resolveChildReasoning(unknownResolved, 'persistent', 'persistent')).toBe('high')

        const persistentOnlyParent: ModelCatalogEntry = {
            ...persistentParent,
            reasoningLevels: [{ id: 'persistent', requestValue: 'persistent' }],
        }
        const unknownFromPersistentOnly = resolveCatalogModel(
            [persistentOnlyParent],
            'unknown-only-model',
            persistentOnlyParent,
        )
        expect(unknownFromPersistentOnly.reasoningLevels).toEqual([])
        expect(
            resolveChildReasoning(unknownFromPersistentOnly, 'persistent', 'persistent'),
        ).toBeUndefined()
    })

    it('keeps a preferred reasoning effort when the child model advertises it', () => {
        expect(resolveChildReasoning(model, 'medium')).toBe('medium')
        expect(
            resolveChildReasoning(
                { ...model, reasoningLevels: [{ id: 'high', requestValue: 'high' }] },
                'medium',
            ),
        ).toBe('high')
        expect(
            resolveChildReasoning(
                {
                    ...model,
                    reasoningLevels: [
                        { id: 'persistent', requestValue: 'persistent' },
                        { id: 'high', requestValue: 'high' },
                    ],
                },
                'medium',
            ),
        ).toBe('high')
        expect(
            resolveChildReasoning(
                {
                    ...model,
                    reasoningLevels: [
                        { id: 'high', requestValue: 'high' },
                        { id: 'persistent', requestValue: 'persistent' },
                    ],
                },
                'persistent',
            ),
        ).toBe('persistent')
        expect(
            resolveChildReasoning({ ...model, reasoningLevels: [] }, 'medium'),
        ).toBeUndefined()
    })

    it('parses model spec with reasoning effort suffix', () => {
        expect(parseModelSpec('grok-4.6:xhigh')).toEqual({
            modelId: 'grok-4.6',
            reasoningEffort: 'xhigh',
        })
        expect(parseModelSpec('gpt-6.3-astra:persistent')).toEqual({
            modelId: 'gpt-6.3-astra',
            reasoningEffort: 'persistent',
        })
        expect(parseModelSpec('gemini-3.7-flash-high:high')).toEqual({
            modelId: 'gemini-3.7-flash-high',
            reasoningEffort: 'high',
        })
        expect(parseModelSpec('gpt-5.6-luna')).toEqual({
            modelId: 'gpt-5.6-luna',
        })
        expect(parseModelSpec(undefined)).toEqual({})
        expect(parseModelSpec('')).toEqual({})
    })

    it('resolves catalog model when modelId carries a reasoning effort suffix', () => {
        const grokModel: ModelCatalogEntry = {
            id: 'grok-4.6',
            label: 'Grok 4.6',
            supportsFast: false,
            reasoningLevels: [
                { id: 'high', requestValue: 'high' },
                { id: 'xhigh', requestValue: 'xhigh' },
            ],
            input: ['text'],
            contextWindow: 500_000,
            maxTokens: 16_384,
        }
        const resolved = resolveCatalogModel([grokModel], 'grok-4.6:xhigh', model)
        expect(resolved.id).toBe('grok-4.6')
        expect(resolved.label).toBe('Grok 4.6')
        expect(resolved.reasoningLevels).toHaveLength(2)
    })

    it('prioritizes explicit child reasoning effort over parent reasoning level', () => {
        const grokModel: ModelCatalogEntry = {
            id: 'grok-4.6',
            label: 'Grok 4.6',
            supportsFast: false,
            reasoningLevels: [
                { id: 'high', requestValue: 'high' },
                { id: 'xhigh', requestValue: 'xhigh' },
            ],
            input: ['text'],
            contextWindow: 500_000,
            maxTokens: 16_384,
        }
        // Explicit 'xhigh' should win over parent's 'high'
        expect(resolveChildReasoning(grokModel, 'xhigh', 'high')).toBe('xhigh')
        // When child effort is omitted (undefined), parent's 'high' is used
        expect(resolveChildReasoning(grokModel, undefined, 'high')).toBe('high')
    })

    it('passes model and explicit reasoning effort into SubAgentRunRequest when model:thinking format is used', async () => {
        const grokModel: ModelCatalogEntry = {
            id: 'grok-4.6',
            label: 'Grok 4.6',
            supportsFast: false,
            reasoningLevels: [
                { id: 'high', requestValue: 'high' },
                { id: 'xhigh', requestValue: 'xhigh' },
            ],
            input: ['text'],
            contextWindow: 500_000,
            maxTokens: 16_384,
        }
        let capturedRequest: SubAgentRunRequest | null = null
        const host = new SubAgentHost({
            generateId: () => 'subagent-grok',
            now: () => 10,
            run: (request) => {
                capturedRequest = request
                return scriptedRun(request, ['grok completed'])
            },
        })
        host.configure({
            prepared: { ...preparedRun(), reasoningEffort: 'high' },
            codingTools: [readTool],
            models: [model, grokModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        await host.spawn('review code', {
            name: 'GrokReviewer',
            modelId: 'grok-4.6:xhigh',
        })

        expect(capturedRequest).not.toBeNull()
        const req = capturedRequest as SubAgentRunRequest | null
        expect(req?.model.id).toBe('grok-4.6')
        expect(req?.reasoningEffort).toBe('xhigh')

        const record = host.get('subagent-grok')
        expect(record?.modelId).toBe('grok-4.6')
        expect(record?.reasoningEffort).toBe('xhigh')
    })

    it.each(['fast', 'standard', 'max'])('publishes and restores executed speed %s through the subagent record', async (speed) => {
        let capturedRequest: SubAgentRunRequest | null = null
        const host = new SubAgentHost({
            generateId: () => 'subagent-fast',
            now: () => 10,
            run: (request) => {
                capturedRequest = request
                expect(host.get(request.agentId)?.speed).toBe(request.speed)
                return scriptedRun(request, ['fast child completed'])
            },
        })
        host.configure({
            prepared: { ...preparedRun(), speed },
            codingTools: [readTool],
            models: [model],
        })
        const publishedSpeeds: Array<string | undefined> = []
        host.subscribe({ onStateChange: (agents) => publishedSpeeds.push(agents[0]?.speed) })
        host.setParentContext({ sessionId: 'parent', runId: 'run-fast' })

        await host.spawn('fast task', {
            name: 'FastWorker',
        })

        expect(capturedRequest).not.toBeNull()
        const req = capturedRequest as SubAgentRunRequest | null
        expect(req?.speed).toBe(speed)
        expect(publishedSpeeds).toContain(speed)
        const records = host.list()
        expect(records[0]?.speed).toBe(speed)
        const restored = new SubAgentHost({ generateId: () => 'restored', now: () => 20, run: (request) => scriptedRun(request, []) })
        restored.hydrate(JSON.parse(JSON.stringify(records)))
        expect(restored.list()[0]?.speed).toBe(speed)
    })

    it('keeps the session speed captured at dispatch while a child waits for a slot', async () => {
        const started = gate()
        const release = gate()
        const requests: SubAgentRunRequest[] = []
        let id = 0
        let speed = 'standard'
        const host = new SubAgentHost({
            generateId: () => 'worker-' + ++id,
            now: () => 10,
            run: async function* (request) {
                requests.push(request)
                if (requests.length === 1) {
                    started.open()
                    await release.wait
                }
                yield* scriptedRun(request, ['done'])
            },
        })
        host.configure({
            prepared: preparedRun(), codingTools: [readTool], models: [model],
            subagentsSettings: { enabled: true, concurrency: 1, maxPerSession: 1, maxDepth: 1 },
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run', getRuntimeSettings: () => ({ speed }) })

        const first = host.spawn('First task', { name: 'First' })
        await started.wait
        speed = 'fast'
        const second = host.spawn('Second task', { name: 'Second' })
        expect(host.list('parent').some((agent) => agent.status === 'queued')).toBe(true)
        speed = 'standard'
        host.clearParentContext('parent', 'run')
        release.open()
        await Promise.all([first, second])

        expect(requests.map((request) => request.speed)).toEqual(['standard', 'fast'])
        expect(host.get(requests[0]!.agentId)?.speed).toBe('standard')
        expect(host.get(requests[1]!.agentId)?.speed).toBe('fast')
    })

    it('queues send_message while running and applies it on the next turn', async () => {
        const replies = ['first', 'follow-up done']
        let releaseFirst!: () => void
        const firstTurnStarted = new Promise<void>((resolve) => {
            releaseFirst = resolve
        })
        let holdFirst = new Promise<void>(() => {
            // resolved after send_message queues
        })
        let releaseHold!: () => void
        holdFirst = new Promise<void>((resolve) => {
            releaseHold = resolve
        })
        let turn = 0
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `id-${++n}`
            })(),
            now: () => 1,
            run: async function* (request) {
                turn += 1
                if (turn === 1) {
                    releaseFirst()
                    await holdFirst
                }
                yield* scriptedRun(request, replies)
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const spawnPromise = host.spawn('first task', { name: 'Relay' })
        await firstTurnStarted
        const agents = host.list('parent')
        expect(agents).toHaveLength(1)
        const sent = await host.sendMessage(agents[0]!.id, 'continue')
        expect(sent.content[0]).toMatchObject({
            type: 'text',
            text: `[sub-agent Relay id=${agents[0]!.id} context_tokens=unknown max_context_tokens=128000 context_usage=unknown]\nMessage sent to Relay`,
        })
        releaseHold()
        const result = await spawnPromise
        expect(result.content[0]?.type).toBe('text')
        expect(String(result.content[0] && 'text' in result.content[0] ? result.content[0].text : '')).toContain(
            'follow-up done',
        )
    })

    it('emits userEntry immediately on send_message while running so sidebar displays follow-up message without delay', async () => {
        let releaseFirst!: () => void
        const firstTurnStarted = new Promise<void>((resolve) => {
            releaseFirst = resolve
        })
        let releaseHold!: () => void
        const holdFirst = new Promise<void>((resolve) => {
            releaseHold = resolve
        })
        let turn = 0
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `msg-id-${++n}`
            })(),
            now: () => 1,
            run: async function* (request) {
                turn += 1
                if (turn === 1) {
                    releaseFirst()
                    await holdFirst
                }
                yield* scriptedRun(request, ['step 1', 'step 2'])
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const emittedUserEntries: UserEntry[] = []
        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => {
                emittedUserEntries.push(entry)
            },
        })

        const spawnPromise = host.spawn('first task', { name: 'LiveWorker' })
        await firstTurnStarted
        const agent = host.list('parent')[0]!
        expect(emittedUserEntries).toHaveLength(1)
        expect(emittedUserEntries[0]?.content[0]).toMatchObject({
            type: 'text',
            text: 'first task',
        })

        // Call send_message while turn 1 is still running
        const sent = await host.sendMessage(agent.id, 'follow up while running')
        expect(sent.content[0]).toMatchObject({
            type: 'text',
            text: `[sub-agent LiveWorker id=${agent.id} context_tokens=unknown max_context_tokens=128000 context_usage=unknown]\nMessage sent to LiveWorker`,
        })

        // Verify: The second userEntry is emitted IMMEDIATELY before turn 1 completes
        expect(emittedUserEntries).toHaveLength(2)
        expect(emittedUserEntries[1]?.content[0]).toMatchObject({
            type: 'text',
            text: 'follow up while running',
        })
        expect(emittedUserEntries[1]?.sessionId).toBe(agent.sessionId)

        // Complete turn 1 and let turn 2 finish
        releaseHold()
        await spawnPromise
    })

    it('resolves sub-agent by name or bracketed identifier on send_message', async () => {
        const replies = ['spawned', 'turn by name', 'turn by bracket']
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `res-id-${++n}`
            })(),
            now: () => 1,
            run: (request) => scriptedRun(request, replies),
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        await host.spawn('task', { name: 'MyWorker' })
        const agent = host.list('parent')[0]!

        // Send by subagent name directly
        const resByName = await host.sendMessage('MyWorker', 'do via name')
        expect(String(resByName.content[0] && 'text' in resByName.content[0] ? resByName.content[0].text : '')).toContain(
            'turn by name',
        )

        // Send by bracketed identifier format like "[Sub-agent MyWorker (res-id-1)]"
        const resByBracket = await host.sendMessage(`[Sub-agent MyWorker (${agent.id})]`, 'do via bracket')
        expect(String(resByBracket.content[0] && 'text' in resByBracket.content[0] ? resByBracket.content[0].text : '')).toContain(
            'turn by bracket',
        )
    })

    it('send_message on an idle agent waits for the new last message', async () => {
        const replies = ['spawned', 'second turn']
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `id-${++n}`
            })(),
            now: () => 1,
            run: (request) => scriptedRun(request, replies),
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        await host.spawn('task', { name: 'Helper' })
        const agent = host.list('parent')[0]!
        const result = await host.sendMessage(agent.id, 'do more')
        expect(result.content[0]?.type).toBe('text')
        expect(String(result.content[0] && 'text' in result.content[0] ? result.content[0].text : '')).toContain(
            'second turn',
        )
    })

    it('returns a retry hint when send_message text is empty', async () => {
        const host = new SubAgentHost({
            generateId: () => 'x',
            now: () => 1,
            run: async function* () {},
        })
        const result = await host.sendMessage('any-id', '   ')
        expect(result.isError).toBe(true)
        expect(result.content[0]).toMatchObject({
            type: 'text',
            text: 'send_message requires a non-empty message. Retry send_message with the follow-up text in message; do not omit message.',
        })
    })

    it('stop aborts a running agent', async () => {
        let startedResolve!: () => void
        const started = new Promise<void>((resolve) => {
            startedResolve = resolve
        })
        const host = new SubAgentHost({
            generateId: () => 'agent-stop',
            now: () => 1,
            run: async function* (request) {
                yield {
                    type: 'agent-start',
                    runId: request.runId,
                    sessionId: request.sessionId,
                }
                startedResolve()
                await new Promise<void>((resolve) => {
                    if (request.signal.aborted) {
                        resolve()
                        return
                    }
                    request.signal.addEventListener('abort', () => resolve(), {
                        once: true,
                    })
                })
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const spawnPromise = host.spawn('long task', { name: 'Beacon' })
        await started
        expect(host.get('agent-stop')?.status).toBe('running')
        const stopped = host.stop('agent-stop')
        const result = await spawnPromise
        expect(stopped.content[0]).toMatchObject({
            type: 'text',
            text: 'Stopped Beacon',
        })
        expect(result.isError).toBe(true)
        expect(host.get('agent-stop')?.status).toBe('aborted')
    })

    it('requires a model-provided name', async () => {
        const host = new SubAgentHost({
            generateId: () => 'x',
            now: () => 1,
            run: async function* () {},
        })
        const result = await host.spawn('task')
        expect(result).toMatchObject({
            isError: true,
            content: [{ type: 'text', text: 'spawn_agent requires a non-empty name' }],
        })
    })

    it('returns a retry hint when spawn prompt is empty', async () => {
        const host = new SubAgentHost({
            generateId: () => 'x',
            now: () => 1,
            run: async function* () {},
        })
        const result = await host.spawn('   ', { name: 'Reviewer' })
        expect(result.isError).toBe(true)
        expect(result.content[0]).toMatchObject({
            type: 'text',
            text: 'spawn_agent requires a non-empty prompt. Retry spawn_agent once with the complete task instructions in prompt; do not omit prompt.',
        })
    })

    it('adds a suffix when the model reuses a name in the same parent session', async () => {
        const replies = ['first', 'second']
        let nextId = 0
        const host = new SubAgentHost({
            generateId: () => `agent-${++nextId}`,
            now: () => 1,
            run: (request) => scriptedRun(request, replies),
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        await host.spawn('first task', { name: 'Atlas' })
        await host.spawn('second task', { name: 'Atlas' })

        expect(host.list('parent').map((agent) => agent.name)).toEqual(['Atlas', 'Atlas 2'])
    })

    it('rejects spawn without a parent session', async () => {
        const host = new SubAgentHost({
            generateId: () => 'x',
            now: () => 1,
            run: async function* () {
                // unused
            },
        })
        const result = await host.spawn('task', { name: 'Fallback' })
        expect(result.isError).toBe(true)
    })

    it('removeUnlinkedForParent drops agents whose spawn call left history', async () => {
        let startedResolve!: () => void
        const started = new Promise<void>((resolve) => {
            startedResolve = resolve
        })
        const host = new SubAgentHost({
            generateId: () => 'agent-drop',
            now: () => 1,
            run: async function* (request) {
                yield {
                    type: 'agent-start',
                    runId: request.runId,
                    sessionId: request.sessionId,
                }
                startedResolve()
                await new Promise<void>((resolve) => {
                    if (request.signal.aborted) {
                        resolve()
                        return
                    }
                    request.signal.addEventListener('abort', () => resolve(), {
                        once: true,
                    })
                })
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.hydrate([
            {
                id: 'keep',
                name: 'Keep',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'keep',
                modelId: 'parent-model',
                status: 'completed',
                createdAt: 1,
                updatedAt: 1,
                parentToolCallId: 'call-keep',
            },
            {
                id: 'other-parent',
                name: 'Other',
                color: '#9b7dff',
                icon: 'sparkle',
                parentSessionId: 'other',
                sessionId: 'other-parent',
                modelId: 'parent-model',
                status: 'completed',
                createdAt: 1,
                updatedAt: 1,
                parentToolCallId: 'call-other',
            },
        ])

        const spawnPromise = host.spawn('long task', {
            name: 'Drop',
            toolCallId: 'call-drop',
        })
        await started
        expect(host.get('agent-drop')?.status).toBe('running')

        const removed = host.removeUnlinkedForParent('parent', [
            {
                id: 'a-keep',
                sessionId: 'parent',
                createdAt: 1,
                kind: 'assistant',
                content: [
                    {
                        type: 'toolCall',
                        id: 'call-keep',
                        name: 'spawn_agent',
                        arguments: {},
                    },
                ],
                stopReason: 'toolUse',
                status: 'done',
            },
        ])

        expect(removed.map((agent) => agent.id).sort()).toEqual(['agent-drop'])
        expect(host.get('agent-drop')).toBeUndefined()
        expect(host.get('keep')?.id).toBe('keep')
        expect(host.get('other-parent')?.id).toBe('other-parent')
        await spawnPromise
        expect(host.get('agent-drop')).toBeUndefined()
    })

    it('collects spawn_agent tool-call ids including normalized aliases', () => {
        const ids = collectSpawnAgentToolCallIds([
            {
                id: 'a1',
                sessionId: 's',
                createdAt: 1,
                kind: 'assistant',
                content: [
                    {
                        type: 'toolCall',
                        id: 'call-1|extra',
                        name: 'spawn_agent',
                        arguments: {},
                    },
                    {
                        type: 'toolCall',
                        id: 'call-read',
                        name: 'read',
                        arguments: {},
                    },
                ],
                stopReason: 'toolUse',
                status: 'done',
            },
        ])
        expect(ids.has('call-1|extra')).toBe(true)
        expect(ids.has('call-1')).toBe(true)
        expect(ids.has('call-read')).toBe(false)
        expect(
            isLinkedSubAgent({ parentToolCallId: 'call-1' }, ids),
        ).toBe(true)
        expect(
            isLinkedSubAgent({ parentToolCallId: 'missing' }, ids),
        ).toBe(false)
    })

    it('hydrates persisted running agents and preserves their status', () => {
        const host = new SubAgentHost({
            generateId: () => 'x',
            now: () => 1,
            run: async function* () {},
        })
        host.hydrate([
            {
                id: 'old',
                name: 'Einstein',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'p',
                sessionId: 'old',
                modelId: 'parent-model',
                status: 'running',
                createdAt: 1,
                updatedAt: 1,
            },
        ])
        expect(host.get('old')?.status).toBe('running')
    })

    it('inherits language from prepared run into child system prompt', async () => {
        let childSystemPrompt = ''
        const host = new SubAgentHost({
            generateId: () => 'agent-lang',
            now: () => 10,
            run: (request) => {
                childSystemPrompt = request.systemPrompt
                return scriptedRun(request, ['reply'])
            },
        })
        const prepared = {
            ...preparedRun(),
            language: 'zh-CN',
        }
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        await host.spawn('test lang', { name: 'Atlas' })
        expect(childSystemPrompt).toContain(
            '- Respond in Simplified Chinese. This is mandatory: do not respond in another language unless the user explicitly requests a different language.',
        )
    })

    it('resumes a subagent with existing entries and completes', async () => {
        let executedRequests: SubAgentRunRequest[] = []
        const host = new SubAgentHost({
            generateId: () => 'resume-id',
            now: () => 10,
            run: (request) => {
                executedRequests.push(request)
                return scriptedRun(request, ['Subagent done work'])
            },
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        host.hydrate([
            {
                id: 'sub-1',
                name: 'Worker',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'sub-1',
                modelId: 'parent-model',
                status: 'running',
                createdAt: 1,
                updatedAt: 1,
            },
        ])

        const res = await host.resumeSubAgent('sub-1', {
            entries: [
                {
                    id: 'u1',
                    sessionId: 'sub-1',
                    createdAt: 1,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Original subagent task' }],
                },
            ],
        })

        expect(res.content[0].text).toContain('Worker')
        expect(res.content[0].text).toContain('Subagent done work')
        expect(host.get('sub-1')?.status).toBe('completed')
        expect(host.get('sub-1')?.lastMessage).toBe('Subagent done work')
        expect(executedRequests).toHaveLength(1)
        expect(executedRequests[0].agentId).toBe('sub-1')
    })

    it('uses the tool execution session when another run overwrites the shared parent context', async () => {
        const host = new SubAgentHost({
            generateId: () => 'isolated-subagent',
            now: () => 10,
            run: (request) => scriptedRun(request, ['Finished in the correct parent']),
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({
            sessionId: 'other-parent', runId: 'other-run', getRuntimeSettings: () => ({ speed: 'fast' }),
        })

        await host.spawn('Review the target session', {
            name: 'Reviewer',
            modelId: model.id,
            toolCallId: 'call-target-parent',
            parentSessionId: 'target-parent',
        })

        expect(host.list('target-parent')).toHaveLength(1)
        expect(host.list('target-parent')[0]).toMatchObject({
            id: 'isolated-subagent',
            parentSessionId: 'target-parent',
            parentToolCallId: 'call-target-parent',
            speed: 'standard',
        })
        expect(host.list('other-parent')).toHaveLength(0)
    })

    it('spawn reuses existing subagent matching toolCallId and awaits it without duplicating', async () => {
        let executedRequests: SubAgentRunRequest[] = []
        const host = new SubAgentHost({
            generateId: () => 'new-sub-id',
            now: () => 10,
            run: (request) => {
                executedRequests.push(request)
                return scriptedRun(request, ['Subagent finished work'])
            },
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        host.hydrate([
            {
                id: 'existing-sub-1',
                name: 'ExistingWorker',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'existing-sub-1',
                modelId: 'parent-model',
                parentToolCallId: 'call-spawn-1',
                status: 'running',
                createdAt: 1,
                updatedAt: 1,
            },
        ])

        const res = await host.spawn('Do task again', {
            name: 'AnyName',
            toolCallId: 'call-spawn-1',
        })

        expect(res.content[0].text).toContain('ExistingWorker')
        expect(res.content[0].text).toContain('Subagent finished work')
        // No duplicate agent was created in host
        expect(host.list()).toHaveLength(1)
        expect(host.get('existing-sub-1')?.status).toBe('completed')
        expect(executedRequests).toHaveLength(1)
        expect(executedRequests[0].agentId).toBe('existing-sub-1')
    })

    it('spawn immediately returns already completed subagent result for matching toolCallId', async () => {
        let ran = false
        const host = new SubAgentHost({
            generateId: () => 'new-sub-id',
            now: () => 10,
            run: (request) => {
                ran = true
                return scriptedRun(request, ['Subagent output'])
            },
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        host.hydrate([
            {
                id: 'completed-sub-1',
                name: 'DoneWorker',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'completed-sub-1',
                modelId: 'parent-model',
                parentToolCallId: 'call-done-1',
                status: 'completed',
                lastMessage: 'I already finished all the analysis.',
                createdAt: 1,
                updatedAt: 1,
            },
        ])

        const res = await host.spawn('Do task', {
            name: 'DoneWorker',
            toolCallId: 'call-done-1',
        })

        expect(res.content[0].text).toContain('DoneWorker')
        expect(res.content[0].text).toContain('I already finished all the analysis.')
        expect(ran).toBe(false)
        expect(host.list()).toHaveLength(1)
    })

    it('does not pass parent getRuntimeSettings to child run request so child is only controlled by parent arguments', async () => {
        let capturedRequest: any = null
        const host = new SubAgentHost({
            generateId: () => 'sub-agent-id',
            now: () => 10,
            run: (request) => {
                capturedRequest = request
                return scriptedRun(request, ['Subagent output'])
            },
        })

        const prepared = preparedRun()
        host.configure({
            prepared: { ...prepared, reasoningEffort: 'xhigh', speed: 'fast' },
            codingTools: [readTool],
            models: [
                model,
                {
                    id: 'child-model',
                    label: 'Child Model',
                    supportsFast: false,
                    reasoningLevels: [
                        { id: 'low', requestValue: 'low' },
                        { id: 'high', requestValue: 'high' },
                        { id: 'xhigh', requestValue: 'xhigh' },
                    ],
                    input: ['text'],
                    contextWindow: 128000,
                    maxTokens: 4096,
                },
            ],
        })
        host.setParentContext({
            sessionId: 'parent',
            runId: 'run-1',
            getRuntimeSettings: () => ({
                reasoningEffort: 'xhigh',
                reasoningLevel: 'xhigh',
                speed: 'fast',
            }),
        })

        await host.spawn('Analyze the issue', {
            name: 'Worker',
            modelId: 'child-model',
            reasoningEffort: 'high',
        })

        expect(capturedRequest).toBeDefined()
        expect(capturedRequest.model.id).toBe('child-model')
        expect(capturedRequest.speed).toBe('standard')
        expect(host.get(capturedRequest.agentId)?.speed).toBe('standard')
        // Must strictly preserve the explicit reasoningEffort from spawn_agent argument
        expect(capturedRequest.reasoningEffort).toBe('high')
        // Must NOT pass parent getRuntimeSettings to child run request
        expect(capturedRequest.getRuntimeSettings).toBeUndefined()
    })

    it('records completedAt on stop and accumulates pausedMs on resume', async () => {
        let clock = 1000
        const host = new SubAgentHost({
            generateId: () => 'sub-timing-1',
            now: () => clock,
            run: (request) => scriptedRun(request, ['First step done']),
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        host.hydrate([
            {
                id: 'sub-timing-1',
                name: 'Worker',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'sub-timing-1',
                modelId: 'parent-model',
                status: 'running',
                createdAt: 1000,
                updatedAt: 1000,
            },
        ])

        // Advance to 5000 and stop the agent
        clock = 5000
        host.stopAgent('sub-timing-1')

        const stopped = host.get('sub-timing-1')
        expect(stopped?.status).toBe('aborted')
        expect(stopped?.completedAt).toBe(5000)

        // Advance 20 seconds while stopped (from 5000 to 25000)
        clock = 25000
        await host.resumeSubAgent('sub-timing-1', {
            entries: [
                {
                    id: 'u1',
                    sessionId: 'sub-timing-1',
                    createdAt: 1000,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Resume task' }],
                },
            ],
        })

        const completed = host.get('sub-timing-1')
        expect(completed?.status).toBe('completed')
        // Paused duration was 25000 - 5000 = 20000ms
        expect(completed?.pausedMs).toBe(20000)
        expect(completed?.completedAt).toBe(25000)
    })

    it('accumulates pausedMs across idle sendMessage follow-up turns so elapsed time excludes idle gaps', async () => {
        const HOUR = 60 * 60 * 1000
        const MIN = 60 * 1000
        let clock = HOUR // 1:00:00
        let observedRunningRecord: SubAgentRecord | undefined
        let turnCount = 0

        const host = new SubAgentHost({
            generateId: (() => {
                let seq = 0
                return () => 'sub-send-timing-' + (++seq)
            })(),
            now: () => clock,
            run: (request) =>
                (async function* () {
                    turnCount += 1
                    if (turnCount === 1) {
                        // Turn 1 runs for 2 minutes: 1:00 -> 1:02
                        clock += 2 * MIN
                    } else if (turnCount === 2) {
                        // Snapshot state while turn 2 is running
                        observedRunningRecord = host.get(request.agentId)
                        // Turn 2 runs for 1 minute: 2:00 -> 2:01
                        clock += 1 * MIN
                    } else {
                        // Turn 3 runs for 30 seconds: 3:00 -> 3:00:30
                        clock += 30_000
                    }
                    yield* scriptedRun(request, ['Turn ' + turnCount + ' done'])
                })(),
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        // Turn 1: 1:00 -> 1:02 (2 minutes)
        await host.spawn('First task', { name: 'Worker' })
        const afterTurn1 = host.list('parent')[0]!
        expect(afterTurn1.status).toBe('completed')
        expect(afterTurn1.createdAt).toBe(HOUR)
        expect(afterTurn1.completedAt).toBe(HOUR + 2 * MIN)
        expect(afterTurn1.pausedMs).toBeUndefined()

        // Idle for 58 minutes, then send_message at 2:00 -> 2:01 (1 minute)
        clock = 2 * HOUR
        await host.sendMessage(afterTurn1.id, 'Second task')

        // While running turn 2, completedAt must be cleared and pausedMs must exclude the 58m idle gap
        expect(observedRunningRecord?.status).toBe('running')
        expect(observedRunningRecord?.completedAt).toBeUndefined()
        expect(observedRunningRecord?.pausedMs).toBe(58 * MIN)

        const afterTurn2 = host.get(afterTurn1.id)!
        expect(afterTurn2.status).toBe('completed')
        expect(afterTurn2.completedAt).toBe(2 * HOUR + 1 * MIN)
        expect(afterTurn2.pausedMs).toBe(58 * MIN)
        // Net elapsed = (2:01 - 1:00) - 58m = 3 minutes
        expect(afterTurn2.completedAt! - afterTurn2.createdAt - (afterTurn2.pausedMs ?? 0)).toBe(3 * MIN)

        // Idle for 59 minutes, then send_message again at 3:00 -> 3:00:30 (30 seconds)
        clock = 3 * HOUR
        await host.sendMessage(afterTurn1.id, 'Third task')
        const afterTurn3 = host.get(afterTurn1.id)!
        expect(afterTurn3.status).toBe('completed')
        expect(afterTurn3.completedAt).toBe(3 * HOUR + 30_000)
        expect(afterTurn3.pausedMs).toBe((58 + 59) * MIN)
        // Net elapsed = 2m + 1m + 30s = 3m 30s
        expect(afterTurn3.completedAt! - afterTurn3.createdAt - (afterTurn3.pausedMs ?? 0)).toBe(3 * MIN + 30_000)
    })

    it('falls back to updatedAt when sendMessage restarts a legacy hydrated subagent without completedAt', async () => {
        const MIN = 60 * 1000
        let clock = 60 * MIN
        const host = new SubAgentHost({
            generateId: () => 'sub-legacy-1',
            now: () => clock,
            run: (request) =>
                (async function* () {
                    clock += 1 * MIN
                    yield* scriptedRun(request, ['Follow-up done'])
                })(),
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        // Legacy hydrated record: ran 0:00 -> 0:02 (2 minutes), no completedAt stored
        host.hydrate([
            {
                id: 'sub-legacy-1',
                name: 'LegacyWorker',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'sub-legacy-1',
                modelId: 'parent-model',
                status: 'completed',
                createdAt: 0,
                updatedAt: 2 * MIN,
            },
        ])

        await host.sendMessage('sub-legacy-1', 'Continue work')
        const final = host.get('sub-legacy-1')!
        expect(final.pausedMs).toBe(58 * MIN)
        expect(final.completedAt).toBe(61 * MIN)
        expect(final.completedAt! - final.createdAt - (final.pausedMs ?? 0)).toBe(3 * MIN)
    })

    it('releases idle child history after eviction and reloads it before acknowledging a follow-up', async () => {
        let id = 0
        const requests: SubAgentRunRequest[] = []
        const history: ConversationEntry[] = []
        const order: string[] = []
        const getEntries = vi.fn(async () => {
            order.push('load')
            return [...history]
        })
        const host = new SubAgentHost({
            generateId: () => 'id-' + ++id,
            now: () => 42,
            run: async function* (request) {
                requests.push(request)
                const reply = assistant(request.sessionId, 'reply-' + requests.length)
                history.splice(0, history.length, ...request.entries, request.userEntry, reply)
                yield { type: 'assistant-end', entry: reply }
                yield { type: 'agent-end', entries: [...history] }
            },
        })
        const config = { prepared: preparedRun(), codingTools: [readTool], models: [model], getEntries }
        host.configure(config, 'bot')
        host.setParentContext({ sessionId: 'bot', runId: 'run' })
        const onStateChange = vi.fn()
        host.subscribe({ onStateChange, onUserEntry: (entry) => { if (entry.pendingStatus) order.push('queue') } })
        await host.spawn('first', { name: 'Worker' })
        const child = host.list()[0]!
        const runtime = () => (host as any).runtimes.get(child.id)
        expect(runtime().entries).toHaveLength(2)
        const initial = [...history]
        host.clearParentContext('bot')
        host.configure(config, 'other')
        onStateChange.mockClear()
        host.evictIdleSession(child.sessionId)
        expect(runtime()?.entries ?? []).toHaveLength(0)
        expect(host.get(child.id)).toEqual(child)
        expect(onStateChange).not.toHaveBeenCalled()

        host.configure({ ...config, executionMode: 'async' }, 'bot')
        host.setParentContext({ sessionId: 'bot', runId: 'run-2' })
        order.length = 0
        getEntries.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([])
        expect((await host.sendMessage(child.id, 'retry')).isError).toBe(true)
        expect((await host.sendMessage(child.id, 'retry')).isError).toBe(true)
        expect(requests).toHaveLength(1)
        expect(order).toEqual([])
        await host.sendMessage(child.id, 'second')
        await vi.waitFor(() => expect(host.isLive(child.id)).toBe(false))
        expect(order).toEqual(['load', 'queue'])
        expect(requests[1]?.entries).toEqual(initial)

        await host.sendMessage(child.id, 'third', undefined, { toolCallId: 'call' })
        await vi.waitFor(() => expect(host.isLive(child.id)).toBe(false))
        host.evictIdleSession(child.sessionId)
        expect(runtime()?.entries ?? []).toHaveLength(0)
        await host.sendMessage(child.id, 'third', undefined, { toolCallId: 'call' })
        expect(requests).toHaveLength(3)
        expect(host.isLive(child.id)).toBe(false)
    })

    it('uses the latest completed turn when a concurrent post-eviction enqueue closes during persistence', async () => {
        const firstStarted = gate()
        const finishFirst = gate()
        const allowSecondRead = gate()
        const secondPersisting = gate()
        const finishSecondWrite = gate()
        const firstSettled = gate()
        const secondSettled = gate()
        let id = 0
        const requests: SubAgentRunRequest[] = []
        let history: ConversationEntry[] = []
        const host = new SubAgentHost({
            generateId: () => 'race-' + ++id, now: () => 42,
            run: async function* (request) {
                requests.push(request)
                if (request.userEntry.parentToolCallId === 'first') {
                    firstStarted.open()
                    await finishFirst.wait
                }
                const reply = assistant(request.sessionId, 'reply-' + requests.length)
                history = [...request.entries, request.userEntry, reply]
                yield { type: 'assistant-end', entry: reply }
                yield { type: 'agent-end', entries: history }
            },
        })
        const getEntries = vi.fn(async () => [...history])
        const config = { prepared: preparedRun(), codingTools: [readTool], models: [model], getEntries }
        host.configure(config, 'bot')
        host.setParentContext({ sessionId: 'bot', runId: 'run' })
        await host.spawn('initial', { name: 'Worker' })
        const child = host.list()[0]!
        host.evictIdleSession(child.sessionId)
        host.configure({ ...config, executionMode: 'async' }, 'bot')
        host.subscribe({
            onStateChange: () => {},
            onUserEntry(entry) {
                if (entry.parentToolCallId === 'second' && entry.pendingStatus) {
                    secondPersisting.open()
                    return finishSecondWrite.wait
                }
            },
            onAsyncAgentSettled: () => (requests.length === 2 ? firstSettled : secondSettled).open(),
        })
        const initial = [...history]
        getEntries.mockResolvedValueOnce(initial).mockImplementationOnce(async () => {
            await allowSecondRead.wait
            return initial
        })
        const first = host.sendMessage(child.id, 'first follow-up', undefined, { toolCallId: 'first' })
        const second = host.sendMessage(child.id, 'second follow-up', undefined, { toolCallId: 'second' })
        await firstStarted.wait
        allowSecondRead.open()
        await secondPersisting.wait
        finishFirst.open()
        await firstSettled.wait
        finishSecondWrite.open()
        await Promise.all([first, second, secondSettled.wait])
        expect(requests).toHaveLength(3)
        expect(requests[2]?.entries.map((entry) => entry.id)).toEqual([
            ...initial.map((entry) => entry.id), requests[1]!.userEntry.id, 'a-reply-2',
        ])
    })

    it('remembers one eviction while a stopped child is still persisting its completion callback', async () => {
        const persisting = gate()
        const commit = gate()
        const cancelled = vi.fn()
        const settled = vi.fn()
        const host = new SubAgentHost({
            generateId: () => 'stopping', now: () => 42,
            run: (request) => scriptedRun(request, ['done']),
        })
        host.configure({
            prepared: preparedRun(), models: [model], codingTools: [readTool],
            executionMode: 'async', getEntries: async () => [],
        })
        host.setParentContext({ sessionId: 'bot', runId: 'run' })
        host.subscribe({
            onStateChange: () => {},
            onAsyncAgentDurableRecord() {
                persisting.open()
                return commit.wait
            },
            onAsyncAgentDurableCancel: cancelled,
            onAsyncAgentSettled: settled,
        })
        await host.spawn('initial', { name: 'Worker' })
        await persisting.wait
        host.stop('stopping')
        expect(host.get('stopping')?.status).toBe('aborted')
        expect(host.isLive('stopping')).toBe(true)
        const count = () => (host as any).runtimes.get('stopping')?.entries.length ?? 0
        host.evictIdleSession('stopping')
        expect(count()).toBe(2)
        commit.open()
        await vi.waitFor(() => expect(host.isLive('stopping')).toBe(false))
        expect(cancelled).toHaveBeenCalledTimes(1)
        expect(settled).not.toHaveBeenCalled()
        expect(count()).toBe(0)
    })

    it('defers a terminal eviction until the stop hook releases its run config', async () => {
        const host = new SubAgentHost({
            generateId: () => 'hook-child', now: () => 42,
            run: (request) => scriptedRun(request, ['done']),
        })
        const count = () => (host as any).runtimes.get('hook-child')?.entries.length ?? 0
        let duringStop: number | undefined
        host.configure({
            prepared: {
                ...preparedRun(),
                generationSnapshot: {
                    hooks: [{
                        event: 'SubagentStop',
                        async execute() {
                            host.evictIdleSession('hook-child')
                            duringStop = count()
                            return {}
                        },
                    }],
                } as any,
            },
            codingTools: [readTool], models: [model], getEntries: async () => [],
        })
        host.setParentContext({ sessionId: 'bot', runId: 'run' })
        const result = await host.spawn('first', { name: 'Worker' })
        expect(result.content[0]?.text).toContain('done')
        expect(duringStop).toBe(2)
        expect(count()).toBe(0)
    })

    it('keeps non-reloadable, running, pending and finalizing child histories during eviction', async () => {
        const host = new SubAgentHost({
            generateId: () => 'child', now: () => 42,
            run: (request) => scriptedRun(request, ['done']),
        })
        const config = { prepared: preparedRun(), codingTools: [readTool], models: [model] }
        host.configure(config)
        host.setParentContext({ sessionId: 'bot', runId: 'run' })
        await host.spawn('first', { name: 'Worker' })
        const state = host as any
        const retained = () => state.runtimes.get('child')?.entries
        host.evictIdleSession('child')
        expect(retained()).toHaveLength(2)
        host.configure({ ...config, getEntries: async () => [] }, 'bot')
        await host.sendMessage('child', 'second')
        const entries = retained()
        expect(entries).toHaveLength(2)
        const runtime = state.runtimes.get('child')
        runtime.running = true
        host.evictIdleSession('child')
        expect(retained()).toBe(entries)
        runtime.running = false
        runtime.inbox.push('pending')
        host.evictIdleSession('child')
        expect(retained()).toBe(entries)
        runtime.inbox.length = 0
        for (const pending of [state.pendingStarts, state.activeFinalizingResumes, state.activeAgentConfigs]) {
            pending.set('child', {})
            host.evictIdleSession('child')
            expect(retained()).toBe(entries)
            pending.delete('child')
        }
        host.evictIdleSession('child')
        expect(retained() ?? []).toHaveLength(0)
    })

    it('finalizes runtime entries with streaming status upon subagent completion', async () => {
        const host = new SubAgentHost({
            generateId: () => 'sub-finalize-1',
            now: () => 30000,
            run: async function* (request) {
                yield {
                    type: 'assistant-end',
                    entry: {
                        id: 'a1',
                        sessionId: request.sessionId,
                        kind: 'assistant',
                        content: [{ type: 'text', text: 'All done' }],
                        status: 'streaming',
                        stopReason: 'pending',
                        createdAt: 10000,
                    },
                }
            },
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        await host.spawn('Run task', { name: 'Finalizer' })
        const agent = host.get('sub-finalize-1')
        expect(agent?.status).toBe('completed')
        expect(agent?.completedAt).toBe(30000)

        const runtime = (host as any).runtimes.get('sub-finalize-1')
        expect(runtime?.entries).toHaveLength(1)
        expect(runtime?.entries[0]).toMatchObject({
            id: 'a1',
            status: 'done',
            stopReason: 'stop',
            completedAt: 30000,
        })
    })

    it('rejects spawn when subagents are disabled in settings', async () => {
        const host = new SubAgentHost({
            generateId: () => 'sub-disabled-1',
            now: () => 1000,
            run: (request) => scriptedRun(request, ['Done']),
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
            subagentsSettings: {
                enabled: false,
                concurrency: 10,
                maxPerSession: 3,
                maxDepth: 1,
            },
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const res = await host.spawn('Do work', { name: 'Worker' })
        expect(res.isError).toBe(true)
        expect(res.content[0]?.text).toContain('Subagents are disabled in settings')
    })

    it('queues subagent when exceeding maxPerSession limit and drains FIFO when slot is freed', async () => {
        let clock = 1000
        let finishFirstAgent!: () => void
        const firstAgentPromise = new Promise<void>((resolve) => {
            finishFirstAgent = resolve
        })

        const host = new SubAgentHost({
            generateId: (() => {
                let count = 0
                return () => `sub-queue-${++count}`
            })(),
            now: () => clock++,
            run: (request) => {
                if (request.agentId === 'sub-queue-1') {
                    return (async function* () {
                        await firstAgentPromise
                        yield {
                            type: 'assistant-end',
                            entry: {
                                id: 'e1',
                                sessionId: request.sessionId,
                                kind: 'assistant',
                                content: [{ type: 'text', text: 'Agent 1 done' }],
                            },
                        }
                    })()
                }
                return scriptedRun(request, ['Agent 2 done'])
            },
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 10,
                maxPerSession: 1, // Single session concurrency limit is 1
                maxDepth: 1,
            },
        })
        host.setParentContext({ sessionId: 'session-A', runId: 'run-1' })

        // 1. Spawn first subagent (takes the only slot)
        const p1 = host.spawn('Task 1', { name: 'Worker1' })
        expect(host.get('sub-queue-1')?.status).toBe('running')

        // 2. Spawn second subagent in same session (exceeds maxPerSession=1, must be queued)
        let agent2UpdateStatus = ''
        const p2 = host.spawn('Task 2', {
            name: 'Worker2',
            onUpdate: (u) => {
                if ((u?.details as any)?.status) {
                    agent2UpdateStatus = (u.details as any).status
                }
            },
        })

        expect(agent2UpdateStatus).toBe('queued')
        const queuedAgent = host.list('session-A').find((a) => a.name === 'Worker2')
        expect(queuedAgent?.status).toBe('queued')

        // 3. Complete first subagent -> releases slot and wakes up Worker2
        finishFirstAgent?.()
        const [res1, res2] = await Promise.all([p1, p2])

        expect(res1.isError).toBe(false)
        expect(res2.isError).toBe(false)
        const finalAgents = host.list('session-A')
        expect(finalAgents.find((a) => a.name === 'Worker1')?.status).toBe('completed')
        expect(finalAgents.find((a) => a.name === 'Worker2')?.status).toBe('completed')
    })

    it('queues subagents when exceeding global concurrency and drains by createdAt FIFO order', async () => {
        let clock = 1000
        let finishFirstAgent!: () => void
        const firstAgentPromise = new Promise<void>((resolve) => {
            finishFirstAgent = resolve
        })

        const host = new SubAgentHost({
            generateId: (() => {
                let count = 0
                return () => `global-sub-${++count}`
            })(),
            now: () => clock++,
            run: (request) => {
                if (request.agentId === 'global-sub-1') {
                    return (async function* () {
                        await firstAgentPromise
                        yield {
                            type: 'assistant-end',
                            entry: {
                                id: 'e1',
                                sessionId: request.sessionId,
                                kind: 'assistant',
                                content: [{ type: 'text', text: 'Global 1 done' }],
                            },
                        }
                    })()
                }
                return scriptedRun(request, ['Task done'])
            },
        })
        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 1, // Global concurrency is 1
                maxPerSession: 5,
                maxDepth: 1,
            },
        })

        // Spawn in session-1
        host.setParentContext({ sessionId: 'session-1', runId: 'run-1' })
        const p1 = host.spawn('Task 1', { name: 'Worker1' })

        // Spawn in session-2 (must be queued due to global concurrency limit)
        host.setParentContext({ sessionId: 'session-2', runId: 'run-2' })
        const p2 = host.spawn('Task 2', { name: 'Worker2' })

        const session2Agents = host.list('session-2')
        expect(session2Agents.find((a) => a.name === 'Worker2')?.status).toBe('queued')

        // Release first agent
        finishFirstAgent?.()
        const [r1, r2] = await Promise.all([p1, p2])
        expect(r1.isError).toBe(false)
        expect(r2.isError).toBe(false)
        expect(host.list('session-2').find((a) => a.name === 'Worker2')?.status).toBe('completed')
    })

    it('enforces depth limit: omits subagent tools/instructions when depth >= maxDepth', async () => {
        let childRunTools: AgentTool[] = []
        let childRunSystemPrompt = ''

        const spawnTool: AgentTool = {
            name: 'spawn_agent',
            label: 'spawn_agent',
            description: 'Spawn a subagent',
            parameters: { type: 'object', properties: {} },
            validate: (input) => (input ?? {}) as Record<string, unknown>,
            execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        }

        const host = new SubAgentHost({
            generateId: () => 'sub-depth-1',
            now: () => 1000,
            run: (request) => {
                childRunTools = [...request.tools]
                childRunSystemPrompt = request.systemPrompt
                return scriptedRun(request, ['Task done'])
            },
        })
        const prepared = preparedRun()

        // Test 1: maxDepth = 1 (default) -> spawned child (depth 1) must NOT receive spawn_agent and must NOT see subagent roles
        host.configure({
            prepared,
            codingTools: [readTool],
            allTools: [readTool, spawnTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 10,
                maxPerSession: 3,
                maxDepth: 1,
                roles: [
                    {
                        id: 'leaf-role',
                        name: 'Leaf Role',
                        description: 'Some role prompt.',
                        modelId: 'parent-model',
                        reasoningEffort: 'medium',
                    },
                ],
            },
        })
        host.setParentContext({ sessionId: 'session-root', runId: 'run-1' })

        await host.spawn('Run task', { name: 'ChildOne' })
        expect(childRunTools.some((t) => t.name === 'spawn_agent')).toBe(false)
        expect(childRunSystemPrompt).toContain('Do not spawn other agents.')
        expect(childRunSystemPrompt).not.toContain('<available_roles>')
        expect(childRunSystemPrompt).not.toContain('<id>leaf-role</id>')

        // Test 2: maxDepth = 2 -> spawned child (depth 1) MUST receive spawn_agent
        childRunTools = []
        childRunSystemPrompt = ''
        const host2 = new SubAgentHost({
            generateId: () => 'sub-depth-nested',
            now: () => 1000,
            run: (request) => {
                childRunTools = [...request.tools]
                childRunSystemPrompt = request.systemPrompt
                return scriptedRun(request, ['Nested task done'])
            },
        })
        host2.configure({
            prepared,
            codingTools: [readTool],
            allTools: [readTool, spawnTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 10,
                maxPerSession: 3,
                maxDepth: 2,
                roles: [
                    {
                        id: 'nested-role',
                        name: 'Nested Reviewer',
                        description: 'Inspect nested code.',
                        modelId: 'parent-model',
                        reasoningEffort: 'medium',
                    },
                ],
            },
        })
        host2.setParentContext({ sessionId: 'session-root', runId: 'run-1' })

        await host2.spawn('Run nested task', { name: 'ChildTwo' })
        expect(childRunTools.some((t) => t.name === 'spawn_agent')).toBe(true)
        expect(childRunSystemPrompt).not.toContain('Do not spawn other agents.')
        expect(childRunSystemPrompt).toContain('You may spawn child subagents if necessary.')
        expect(childRunSystemPrompt).toContain('<available_roles>')
        expect(childRunSystemPrompt).toContain('<id>nested-role</id>')
        expect(childRunSystemPrompt).toContain(
            'When encountering scenarios matching any of these defined roles when dispatching a sub-agent, prioritize using the user-defined subagent role rather than deciding the model, reasoning effort, or prompt on your own.'
        )
    })

    it('injects developer-level prompt at the head when spawning with a matching configured role and prioritizes role model/effort', async () => {
        let childRunSystemPrompt = ''
        let childRunDeveloperPrompt: string | undefined
        let childModel: ModelCatalogEntry | undefined
        let childReasoningEffort: string | undefined

        const roleModel: ModelCatalogEntry = {
            ...model,
            id: 'gpt-5.5',
            label: 'GPT 5.5',
            reasoningLevels: [{ id: 'high', requestValue: 'high' }],
        }

        const host = new SubAgentHost({
            generateId: () => 'sub-role-agent',
            now: () => 1000,
            run: (request) => {
                childRunSystemPrompt = request.systemPrompt
                childRunDeveloperPrompt = request.developerPrompt
                childModel = request.model
                childReasoningEffort = request.reasoningEffort
                return scriptedRun(request, ['Role task completed'])
            },
        })

        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model, roleModel],
            subagentsSettings: {
                enabled: true,
                concurrency: 10,
                maxPerSession: 3,
                maxDepth: 1,
                roles: [
                    {
                        id: 'reviewer-id',
                        name: '代码审查员',
                        description: '负责严格的代码规范审查与安全审计指令。',
                        modelId: 'gpt-5.5',
                        reasoningEffort: 'high',
                    },
                ],
            },
        })
        host.setParentContext({ sessionId: 'session-root', runId: 'run-1' })

        // Even if the caller passed parent-model, role-configured model should take precedence
        await host.spawn('请审查这个提交', {
            name: 'ReviewerBot',
            role: '代码审查员',
            modelId: 'parent-model',
        })

        // Verify developerPrompt property on request is populated as developer-level instructions
        expect(childRunDeveloperPrompt).toBeDefined()
        expect(childRunDeveloperPrompt).toContain('Role: 代码审查员')
        expect(childRunDeveloperPrompt).toContain('负责严格的代码规范审查与安全审计指令。')

        // Verify base system prompt is generated cleanly
        expect(childRunSystemPrompt).toContain('You are a sub-agent named ReviewerBot')

        // Verify role's configured model and reasoning effort take priority
        expect(childModel?.id).toBe('gpt-5.5')
        expect(childReasoningEffort).toBe('high')
    })

    it('matches configured role by unique role id and handles whitespace', async () => {
        let childRunDeveloperPrompt: string | undefined

        const host = new SubAgentHost({
            generateId: () => 'sub-role-id-agent',
            now: () => 1000,
            run: (request) => {
                childRunDeveloperPrompt = request.developerPrompt
                return scriptedRun(request, ['Done'])
            },
        })

        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 10,
                maxPerSession: 3,
                maxDepth: 1,
                roles: [
                    {
                        id: 'unique-reviewer-id',
                        name: ' Reviewer With Spaces ',
                        description: 'Special instructions for unique reviewer.',
                        modelId: 'parent-model',
                        reasoningEffort: 'medium',
                    },
                ],
            },
        })
        host.setParentContext({ sessionId: 'session-root', runId: 'run-1' })

        // Match by exact ID
        await host.spawn('Task', { name: 'Bot', role: 'unique-reviewer-id' })
        expect(childRunDeveloperPrompt).toContain('Special instructions for unique reviewer.')

        // Match by trimmed name
        await host.spawn('Task 2', { name: 'Bot2', role: 'Reviewer With Spaces' })
        expect(childRunDeveloperPrompt).toContain('Special instructions for unique reviewer.')
    })

    it('preserves role developer prompt on resumed subagent and follow-up turns', async () => {
        let lastDeveloperPrompt: string | undefined

        const host = new SubAgentHost({
            generateId: () => 'sub-turn-agent',
            now: () => 1000,
            run: (request) => {
                lastDeveloperPrompt = request.developerPrompt
                return scriptedRun(request, ['Turn done'])
            },
        })

        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 10,
                maxPerSession: 3,
                maxDepth: 1,
                roles: [
                    {
                        id: 'role-turn-id',
                        name: 'Tester Role',
                        description: 'Instructions for testing turns.',
                        modelId: 'parent-model',
                        reasoningEffort: 'medium',
                    },
                ],
            },
        })
        host.setParentContext({ sessionId: 'session-root', runId: 'run-1' })

        await host.spawn('Initial prompt', {
            name: 'TurnBot',
            role: 'role-turn-id',
        })
        expect(lastDeveloperPrompt).toContain('Instructions for testing turns.')

        const subAgentId = host.list()[0]?.id!
        lastDeveloperPrompt = undefined

        // Send follow up message
        await host.sendMessage(subAgentId, 'Follow up prompt')
        expect(lastDeveloperPrompt).toContain('Instructions for testing turns.')
    })

    it('restores depth accurately and blocks roles/tools when restored subagent reaches maxDepth', async () => {
        let childRunTools: AgentTool[] = []
        let childRunSystemPrompt = ''
        let childRunDeveloperPrompt: string | undefined

        const spawnTool: AgentTool = {
            name: 'spawn_agent',
            label: 'spawn_agent',
            description: 'Spawn a subagent',
            parameters: { type: 'object', properties: {} },
            validate: (input) => (input ?? {}) as Record<string, unknown>,
            execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        }

        const host = new SubAgentHost({
            generateId: () => 'sub-restored-turn',
            now: () => 1000,
            run: (request) => {
                childRunTools = [...request.tools]
                childRunSystemPrompt = request.systemPrompt
                childRunDeveloperPrompt = request.developerPrompt
                return scriptedRun(request, ['Nested task finished'])
            },
        })

        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            allTools: [readTool, spawnTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 10,
                maxPerSession: 3,
                maxDepth: 2,
                roles: [
                    {
                        id: 'nested-role-id',
                        name: 'Nested Specialist',
                        description: 'Specialist prompt for nested tasks.',
                        modelId: 'parent-model',
                        reasoningEffort: 'medium',
                    },
                ],
            },
        })
        host.setParentContext({ sessionId: 'session-root', runId: 'run-1' })

        // Hydrate a restored depth-2 subagent (at maxDepth = 2, so cannot spawn child subagents)
        host.hydrate([
            {
                id: 'child-depth-2',
                name: 'NestedChild',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'session-root',
                sessionId: 'child-depth-2',
                modelId: 'parent-model',
                status: 'completed',
                depth: 2,
                parentAgentId: 'parent-agent-id',
                roleId: 'nested-role-id',
                roleName: 'Nested Specialist',
                rolePrompt: 'Specialist prompt for nested tasks.',
                createdAt: 1000,
                updatedAt: 1000,
            },
        ])

        // Resume / send message to the restored depth-2 subagent
        await host.sendMessage('child-depth-2', 'Continue work')

        // Verify: It cannot spawn child agents because depth 2 >= maxDepth 2
        expect(childRunTools.some((t) => t.name === 'spawn_agent')).toBe(false)
        expect(childRunSystemPrompt).toContain('Do not spawn other agents.')
        expect(childRunSystemPrompt).not.toContain('<available_roles>')
        expect(childRunSystemPrompt).not.toContain('<id>nested-role-id</id>')

        // Verify: Developer prompt is still injected properly
        expect(childRunDeveloperPrompt).toContain('Specialist prompt for nested tasks.')
    })

    it('injects <git> section into subagent system prompt when prepared.gitSettings are present', async () => {
        let childSystemPrompt = ''
        const replies = ['done']
        const host = new SubAgentHost({
            generateId: () => 'subagent-git-1',
            now: () => 1000,
            run: (request) => {
                childSystemPrompt = request.systemPrompt
                return scriptedRun(request, replies)
            },
        })

        const preparedWithGit = {
            ...preparedRun(),
            gitSettings: {
                mergeMethod: 'merge' as const,
                alwaysForcePush: true,
                createDraftPr: false,
                commitInstructions: 'Prefix with subagent task ID',
                prInstructions: 'List changes clearly',
            },
        }

        host.configure({
            prepared: preparedWithGit,
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'session-1', runId: 'run-1' })

        await host.spawn('Do git operations', {
            name: 'git-subagent',
            modelId: 'parent-model',
        })

        expect(childSystemPrompt).toContain('<git>')
        expect(childSystemPrompt).toContain('Use the "merge" method when merging pull requests.')
        expect(childSystemPrompt).not.toContain('Pull request merge method:')
        expect(childSystemPrompt).toContain('When pushing branches to the remote repository, always use force push with lease (e.g. "git push --force-with-lease").')
        expect(childSystemPrompt).not.toContain('Always force push:')
        expect(childSystemPrompt).toContain('Do not create pull requests as draft by default (create regular, ready-for-review pull requests).')
        expect(childSystemPrompt).not.toContain('Create draft pull requests:')
        expect(childSystemPrompt).toContain('Commit instructions: Prefix with subagent task ID')
        expect(childSystemPrompt).toContain('Pull request instructions: List changes clearly')
        expect(childSystemPrompt).toContain('</git>')
    })

    it('reuses parent session enhancedSystemPrompt for sub-agent turns and strips English Role boilerplate from developerPrompt', async () => {
        const requests: SubAgentRunRequest[] = []
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `id-${++n}`
            })(),
            now: () => 1000,
            run: async function* (request) {
                requests.push(request)
                const done: AssistantEntry = {
                    id: 'a-sub',
                    sessionId: request.sessionId,
                    kind: 'assistant',
                    model: request.model.id,
                    content: [{ type: 'text', text: 'done' }],
                    status: 'done',
                    stopReason: 'stop',
                    createdAt: 1001,
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: done }
                yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [request.userEntry, done] }
            },
        })

        const prepared = preparedRun()
        host.configure({
            prepared,
            codingTools: [readTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 5,
                maxPerSession: 5,
                maxDepth: 2,
                roles: [
                    {
                        id: 'role-reviewer',
                        name: 'Reviewer',
                        description: 'Check bugs carefully.',
                        modelId: model.id,
                        reasoningEffort: 'medium',
                    },
                ],
            },
            getEnhancedSystemPrompt: (parentId: string) =>
                parentId === 'session-1' ? 'PARENT_ENHANCED_PROMPT' : undefined,
        } as any, 'session-1')
        host.setParentContext({ sessionId: 'session-1', runId: 'run-1' })

        await host.spawn('Review code', {
            name: 'rev-1',
            modelId: 'parent-model',
            role: 'role-reviewer',
        })
        await host.sendMessage('rev-1', 'Follow up review')

        expect(requests).toHaveLength(2)
        expect(requests[0]?.systemPrompt).toBe('PARENT_ENHANCED_PROMPT')
        expect(requests[1]?.systemPrompt).toBe('PARENT_ENHANCED_PROMPT')
        expect(requests[0]?.enhancedSystemPrompt).toBe('PARENT_ENHANCED_PROMPT')
        expect(requests[1]?.enhancedSystemPrompt).toBe('PARENT_ENHANCED_PROMPT')
        expect(requests[0]?.developerPrompt).toBe('[Reviewer]\nCheck bugs carefully.')
        expect(requests[0]?.developerPrompt).not.toContain('You must strictly act according to the following role prompt instructions:')
    })

    it('resolves parent enhanced system prompt asynchronously on resumeSubAgent and fails closed on error', async () => {
        const requests: SubAgentRunRequest[] = []
        const host = new SubAgentHost({
            generateId: (() => { let n = 0; return () => `async-id-${++n}` })(),
            now: () => 1000,
            run: async function* (request) {
                requests.push(request)
                const done: AssistantEntry = {
                    id: 'done-async',
                    sessionId: request.sessionId,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Resumed ok' }],
                    status: 'done',
                    stopReason: 'stop',
                    createdAt: 1001,
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: done }
                yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [request.userEntry, done] }
            },
        })

        const resolveEnhancedSystemPrompt = vi.fn(async (parentId: string) =>
            parentId === 'session-1' ? 'PERSISTED_PARENT_ENHANCED_PROMPT' : undefined,
        )
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
            resolveEnhancedSystemPrompt,
        } as any, 'session-1')
        host.hydrate([
            {
                id: 'sa-1',
                sessionId: 'child-1',
                parentSessionId: 'session-1',
                name: 'Worker',
                color: '#3dd68c',
                icon: 'atom',
                status: 'aborted',
                modelId: model.id,
                createdAt: 100,
                updatedAt: 200,
            },
        ])

        const userEntry: UserEntry = {
            id: 'u-child-1',
            sessionId: 'child-1',
            kind: 'user',
            content: [{ type: 'text', text: 'Continue work' }],
            createdAt: 101,
        }

        const okRes = await host.resumeSubAgent('sa-1', { entries: [userEntry] })
        expect(okRes.isError).toBeFalsy()
        expect(resolveEnhancedSystemPrompt).toHaveBeenCalledWith(
            'session-1',
            expect.any(AbortSignal),
        )
        expect(requests).toHaveLength(1)
        expect(requests[0]?.systemPrompt).toBe('PERSISTED_PARENT_ENHANCED_PROMPT')
        expect(requests[0]?.enhancedSystemPrompt).toBe('PERSISTED_PARENT_ENHANCED_PROMPT')

        // Fail closed when reading persisted parent prompt fails
        const failHost = new SubAgentHost({
            generateId: (() => { let n = 0; return () => `fail-id-${++n}` })(),
            now: () => 1000,
            run: async function* (request) {
                requests.push(request)
                yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [] }
            },
        })
        failHost.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
            resolveEnhancedSystemPrompt: vi.fn(async () => {
                throw new Error('SQLite read failed')
            }),
        } as any, 'session-1')
        failHost.hydrate([
            {
                id: 'sa-fail',
                sessionId: 'child-fail',
                parentSessionId: 'session-1',
                name: 'Worker',
                color: '#3dd68c',
                icon: 'atom',
                status: 'aborted',
                modelId: model.id,
                createdAt: 100,
                updatedAt: 200,
            },
        ])
        const failRes = await failHost.resumeSubAgent('sa-fail', { entries: [userEntry] })
        expect(failRes.isError).toBe(true)
        expect(requests).toHaveLength(1)
        expect(failHost.list().find((a) => a.id === 'sa-fail')?.status).toBe('error')
    })

    it('fails closed instead of falling back to buildSubAgentSystemPrompt when enhancement is enabled and parent enhanced prompt is missing', async () => {
        const requests: SubAgentRunRequest[] = []
        const host = new SubAgentHost({
            generateId: () => 'fail-closed-sub',
            now: () => 1000,
            run: async function* (request) {
                requests.push(request)
                yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [] }
            },
        })

        host.configure({
            prepared: {
                ...preparedRun(),
                systemPromptEnhancement: {
                    enabled: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: '',
                },
            },
            codingTools: [readTool],
            models: [model],
            resolveEnhancedSystemPrompt: vi.fn(async () => undefined),
        }, 'session-1')
        host.hydrate([
            {
                id: 'sa-no-prompt',
                sessionId: 'child-no-prompt',
                parentSessionId: 'session-1',
                name: 'Worker',
                color: '#3dd68c',
                icon: 'atom',
                status: 'aborted',
                modelId: model.id,
                createdAt: 100,
                updatedAt: 200,
            },
        ])

        const res = await host.resumeSubAgent('sa-no-prompt', {
            entries: [
                {
                    id: 'u-child-np',
                    sessionId: 'child-no-prompt',
                    kind: 'user',
                    content: [{ type: 'text', text: 'Resume' }],
                    createdAt: 101,
                },
            ],
        })

        expect(res.isError).toBe(true)
        expect(requests).toHaveLength(0)
        expect(host.list().find((a) => a.id === 'sa-no-prompt')?.status).toBe('error')
    })

    it('forwards runtime AbortSignal to resolveEnhancedSystemPrompt and cancels when stop() is called during prompt synthesis', async () => {
        const requests: SubAgentRunRequest[] = []
        const host = new SubAgentHost({
            generateId: () => 'stop-during-synth',
            now: () => 1000,
            run: async function* (request) {
                requests.push(request)
                yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [] }
            },
        })

        let capturedSignal: AbortSignal | undefined
        let synthesisStarted!: () => void
        const synthesisStartedPromise = new Promise<void>((resolve) => {
            synthesisStarted = resolve
        })

        host.configure({
            prepared: {
                ...preparedRun(),
                systemPromptEnhancement: {
                    enabled: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: '',
                },
            },
            codingTools: [readTool],
            models: [model],
            resolveEnhancedSystemPrompt: vi.fn(async (_parentId: string, signal?: AbortSignal) => {
                capturedSignal = signal
                synthesisStarted()
                return await new Promise<string | undefined>((_resolve, reject) => {
                    if (signal?.aborted) {
                        const err = new Error('Aborted')
                        err.name = 'AbortError'
                        reject(err)
                        return
                    }
                    signal?.addEventListener('abort', () => {
                        const err = new Error('Aborted')
                        err.name = 'AbortError'
                        reject(err)
                    }, { once: true })
                })
            }) as any,
        }, 'session-1')

        host.hydrate([
            {
                id: 'sa-stop-synth',
                sessionId: 'child-stop-synth',
                parentSessionId: 'session-1',
                name: 'Worker',
                color: '#3dd68c',
                icon: 'atom',
                status: 'aborted',
                modelId: model.id,
                createdAt: 100,
                updatedAt: 200,
            },
        ])

        const resumePromise = host.resumeSubAgent('sa-stop-synth', {
            entries: [
                {
                    id: 'u-child-stop',
                    sessionId: 'child-stop-synth',
                    kind: 'user',
                    content: [{ type: 'text', text: 'Resume' }],
                    createdAt: 101,
                },
            ],
        })

        await synthesisStartedPromise
        expect(capturedSignal).toBeInstanceOf(AbortSignal)
        expect(capturedSignal?.aborted).toBe(false)

        const stopRes = host.stop('sa-stop-synth')
        expect(stopRes.isError).toBeFalsy()
        expect(capturedSignal?.aborted).toBe(true)

        const res = await resumePromise
        expect(res.isError).toBe(true)
        expect(requests).toHaveLength(0)
        expect(host.list().find((a) => a.id === 'sa-stop-synth')?.status).toBe('aborted')
    })

    it('previews code-only tools and loads async system-prompt resource providers for sub-agent prompts', async () => {
        const requests: SubAgentRunRequest[] = []
        const host = new SubAgentHost({
            generateId: () => `id-${requests.length + 1}`,
            now: () => 1000,
            async *run(request) {
                requests.push(request)
                yield {
                    type: 'assistant-end',
                    entry: assistant(request.sessionId, 'done'),
                }
            },
        })

        const execTool: AgentTool = {
            name: 'exec',
            label: 'Execute Code',
            description: 'INITIAL_EXEC_DESC',
            promptDescription: 'INITIAL_EXEC_PROMPT',
            parameters: { type: 'object', properties: {} },
            exposure: 'direct',
            needsNestedDispatcher: true,
            toolPolicyId: 'code-only',
            previewToolSet: vi.fn(async (tools: readonly AgentTool[]) => ({
                policyId: 'code-only',
                tools: tools
                    .filter((t) => t.name === 'exec')
                    .map((t) => ({
                        ...t,
                        description: 'FULL_SUBAGENT_TS_DECL',
                        promptDescription: 'SUBAGENT_CODE_ONLY_EXEC_SUMMARY',
                    })),
                nestedTools: tools.filter((t) => t.name === 'read'),
            })),
            prepareToolSet: vi.fn(async () => ({ policyId: 'code-only', tools: [], nestedTools: [] })),
            validate: (input) => (input ?? {}) as Record<string, unknown>,
            execute: async () => ({ content: [] }),
        }

        const providerLoad = vi.fn(async (input: { tools?: Array<{ name: string }> }) => [
            {
                id: 'code-mode-batch-guidance',
                content: `SUBAGENT_BATCH_GUIDANCE:${(input.tools ?? []).map((t) => t.name).join(',')}`,
                order: 80,
            },
        ])

        const registry = {
            getSystemPrompts: () => [],
            getHookContributions: () => [],
            getResourceProviders: (kind?: string, target?: string) =>
                kind === 'system-prompt' && (target === 'subagent' || target === 'all')
                    ? [{ id: 'code-mode-batch-guidance', kind: 'system-prompt', order: 80, targetAgent: 'all', load: providerLoad }]
                    : [],
        }

        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool, execTool],
            allTools: [readTool, execTool],
            models: [model],
            extensionRegistry: registry,
        })
        host.setParentContext({ sessionId: 'parent-s', runId: 'parent-r' })

        const res = await host.spawn('inspect repo', { name: 'helper' })
        expect(res.isError).toBeFalsy()
        expect(requests).toHaveLength(1)
        const childReq = requests[0]!
        expect(execTool.previewToolSet).toHaveBeenCalledTimes(1)
        expect(providerLoad).toHaveBeenCalledTimes(1)
        expect(childReq.systemPrompt).toContain('- exec: SUBAGENT_CODE_ONLY_EXEC_SUMMARY')
        expect(childReq.systemPrompt).not.toContain('FULL_SUBAGENT_TS_DECL')
        expect(childReq.systemPrompt).not.toContain('- read:')
        expect(childReq.systemPrompt).toContain('Use read to examine files instead of cat or sed')
        expect(childReq.systemPrompt).toContain('SUBAGENT_BATCH_GUIDANCE:exec')
        // Request retains full tools so child AgentLoop can run prepareToolSet() at execution time.
        expect(childReq.tools.map((t) => t.name)).toEqual(['read', 'exec'])
    })

    it('includes exact context_tokens, max_context_tokens, and context_usage on spawn_agent and send_message results', async () => {
        const bigModel: ModelCatalogEntry = {
            ...model,
            id: 'big-model',
            label: 'Big Model',
            contextWindow: 400_000,
        }
        let turn = 0
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `ctx-id-${++n}`
            })(),
            now: () => 100,
            run: async function* (request) {
                turn += 1
                const entry: AssistantEntry =
                    turn === 1
                        ? {
                              id: 'a-turn-1',
                              sessionId: request.sessionId,
                              createdAt: 101,
                              kind: 'assistant',
                              content: [{ type: 'text', text: 'first turn output' }],
                              stopReason: 'stop',
                              status: 'done',
                              usage: {
                                  input: 40_000,
                                  output: 5_123,
                                  cacheRead: 0,
                                  cacheWrite: 0,
                                  totalTokens: 45_123,
                                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                              },
                          }
                        : {
                              id: 'a-turn-2',
                              sessionId: request.sessionId,
                              createdAt: 102,
                              kind: 'assistant',
                              content: [{ type: 'text', text: 'second turn output' }],
                              stopReason: 'stop',
                              status: 'done',
                              // Exercise fallback sum when totalTokens is 0 but component fields are populated.
                              usage: {
                                  input: 120_000,
                                  output: 12_345,
                                  cacheRead: 80_000,
                                  cacheWrite: 1_000,
                                  totalTokens: 0,
                                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                              },
                          }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, entry],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, bigModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const spawnRes = await host.spawn('analyze module', { name: 'Analyst', modelId: 'big-model' })
        expect(spawnRes.isError).toBeFalsy()
        expect(spawnRes.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent Analyst id=ctx-id-1 context_tokens=45123 max_context_tokens=400000 context_usage=11.28%]\nfirst turn output',
        })

        const sendRes = await host.sendMessage('ctx-id-1', 'continue analysis')
        expect(sendRes.isError).toBeFalsy()
        expect(sendRes.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent Analyst id=ctx-id-1 context_tokens=213345 max_context_tokens=400000 context_usage=53.34%]\nsecond turn output',
        })
    })

    it('reports post-compaction active context tokens rather than cumulative pre-compaction usage', async () => {
        const bigModel: ModelCatalogEntry = {
            ...model,
            id: 'compact-model',
            label: 'Compact Model',
            contextWindow: 200_000,
        }
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `cmp-id-${++n}`
            })(),
            now: () => 200,
            run: async function* (request) {
                const preCompactAssistant: AssistantEntry = {
                    id: 'a-pre',
                    sessionId: request.sessionId,
                    createdAt: 201,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'heavy work' }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: 170_000,
                        output: 10_000,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 180_000,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                const compactionEntry = {
                    id: 'cmp-1',
                    sessionId: request.sessionId,
                    createdAt: 202,
                    kind: 'compaction' as const,
                    summary: 'compact summary',
                    firstKeptEntryId: 'a-post',
                    tokensBefore: 180_000,
                }
                const postCompactAssistant: AssistantEntry = {
                    id: 'a-post',
                    sessionId: request.sessionId,
                    createdAt: 203,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'post-compaction reply' }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: 24_000,
                        output: 1_000,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 25_000,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: postCompactAssistant }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [request.userEntry, preCompactAssistant, compactionEntry, postCompactAssistant],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, bigModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const res = await host.spawn('long task', { name: 'Compactor', modelId: 'compact-model' })
        expect(res.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent Compactor id=cmp-id-1 context_tokens=25000 max_context_tokens=200000 context_usage=12.50%]\npost-compaction reply',
        })
    })

    it('loads persisted entries to compute exact context metrics when spawn replays an already completed sub-agent', async () => {
        const persistedModel: ModelCatalogEntry = {
            ...model,
            id: 'persisted-model',
            label: 'Persisted Model',
            contextWindow: 300_000,
        }
        const persistedAssistant: AssistantEntry = {
            id: 'a-persisted',
            sessionId: 'completed-sub-metrics',
            createdAt: 2,
            kind: 'assistant',
            content: [{ type: 'text', text: 'already done' }],
            stopReason: 'stop',
            status: 'done',
            usage: {
                input: 50_000,
                output: 10_000,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 60_000,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
        }
        const host = new SubAgentHost({
            generateId: () => 'unused',
            now: () => 10,
            run: (request) => scriptedRun(request, ['should not run']),
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, persistedModel],
            getEntries: vi.fn(async () => [persistedAssistant]),
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.hydrate([
            {
                id: 'completed-sub-metrics',
                name: 'RestoredWorker',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'completed-sub-metrics',
                modelId: 'persisted-model',
                parentToolCallId: 'call-replay-metrics',
                status: 'completed',
                lastMessage: 'already done',
                createdAt: 1,
                updatedAt: 2,
            },
        ])

        const res = await host.spawn('Do task', {
            name: 'RestoredWorker',
            toolCallId: 'call-replay-metrics',
        })
        expect(res.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent RestoredWorker id=completed-sub-metrics context_tokens=60000 max_context_tokens=300000 context_usage=20.00%]\nalready done',
        })
    })

    it('includes latest known context metrics when send_message queues a follow-up during an active second turn', async () => {
        const bigModel: ModelCatalogEntry = {
            ...model,
            id: 'queue-model',
            label: 'Queue Model',
            contextWindow: 200_000,
        }
        let turn = 0
        let releaseSecondStarted!: () => void
        const secondTurnStarted = new Promise<void>((resolve) => {
            releaseSecondStarted = resolve
        })
        let releaseSecondHold!: () => void
        const holdSecond = new Promise<void>((resolve) => {
            releaseSecondHold = resolve
        })

        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `q-id-${++n}`
            })(),
            now: () => 10,
            run: async function* (request) {
                turn += 1
                if (turn === 2) {
                    releaseSecondStarted()
                    await holdSecond
                }
                const entry: AssistantEntry = {
                    id: `a-q-${turn}`,
                    sessionId: request.sessionId,
                    createdAt: 10 + turn,
                    kind: 'assistant',
                    content: [{ type: 'text', text: `turn ${turn} done` }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: 20_000 * turn,
                        output: 5_000,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 20_000 * turn + 5_000,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, entry],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, bigModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        await host.spawn('turn 1', { name: 'Runner', modelId: 'queue-model' })
        const secondPromise = host.sendMessage('q-id-1', 'turn 2')
        await secondTurnStarted

        const queuedRes = await host.sendMessage('q-id-1', 'turn 3 queued')
        expect(queuedRes.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent Runner id=q-id-1 context_tokens=25000 (last_completed_turn) max_context_tokens=200000 context_usage=12.50% (last_completed_turn)]\nMessage sent to Runner',
        })

        releaseSecondHold()
        const finalRes = await secondPromise
        expect(finalRes.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent Runner id=q-id-1 context_tokens=65000 max_context_tokens=200000 context_usage=32.50%]\nturn 3 done',
        })
    })

    it('reports unknown context metrics instead of fake zeros when replay history fails or model window is unknown', async () => {
        const host = new SubAgentHost({
            generateId: () => 'unused',
            now: () => 10,
            run: (request) => scriptedRun(request, ['unused']),
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
            getEntries: vi.fn(async () => {
                throw new Error('disk read failure')
            }),
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.hydrate([
            {
                id: 'replayed-unknown-model',
                name: 'LegacyWorker',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'replayed-unknown-model',
                modelId: 'removed-model-id',
                parentToolCallId: 'call-removed-model',
                status: 'completed',
                lastMessage: 'previous answer',
                createdAt: 1,
                updatedAt: 2,
            },
        ])

        const res = await host.spawn('Do task', {
            name: 'LegacyWorker',
            toolCallId: 'call-removed-model',
        })
        expect(res.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent LegacyWorker id=replayed-unknown-model context_tokens=unknown max_context_tokens=unknown context_usage=unknown]\nprevious answer',
        })
    })

    it('prevents context_usage display rounding from crossing strict 30% and 75% policy boundaries', async () => {
        const boundaryModel: ModelCatalogEntry = {
            ...model,
            id: 'boundary-200k',
            label: 'Boundary 200K',
            contextWindow: 200_000,
        }
        const tokenSequence = [59_999, 60_000, 60_001, 149_999, 150_000, 150_001]
        let idx = 0
        const host = new SubAgentHost({
            generateId: () => 'boundary-agent',
            now: () => 10,
            run: async function* (request) {
                const used = tokenSequence[idx++]!
                const entry: AssistantEntry = {
                    id: `a-b-${idx}`,
                    sessionId: request.sessionId,
                    createdAt: 10 + idx,
                    kind: 'assistant',
                    content: [{ type: 'text', text: `reply ${used}` }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: used,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: used,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [request.userEntry, entry],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, boundaryModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const expectedPercents = ['29.99%', '30.00%', '30.01%', '74.99%', '75.00%', '75.01%']
        const first = await host.spawn('step 0', { name: 'Edge', modelId: 'boundary-200k' })
        expect(first.content[0]?.text).toContain(`context_tokens=59999 max_context_tokens=200000 context_usage=${expectedPercents[0]}`)

        for (let i = 1; i < tokenSequence.length; i += 1) {
            const next = await host.sendMessage('boundary-agent', `step ${i}`)
            expect(next.content[0]?.text).toContain(
                `context_tokens=${tokenSequence[i]} max_context_tokens=200000 context_usage=${expectedPercents[i]}`,
            )
        }
    })

    it('marks sub-agent as error and returns isError when stream yields an error event without throwing', async () => {
        const bigModel: ModelCatalogEntry = {
            ...model,
            id: 'err-model',
            label: 'Err Model',
            contextWindow: 200_000,
        }
        let turn = 0
        const host = new SubAgentHost({
            generateId: () => 'err-agent',
            now: () => 10,
            run: async function* (request) {
                turn += 1
                if (turn === 1) {
                    const okEntry: AssistantEntry = {
                        id: 'a-ok',
                        sessionId: request.sessionId,
                        createdAt: 11,
                        kind: 'assistant',
                        content: [{ type: 'text', text: 'turn 1 ok' }],
                        stopReason: 'stop',
                        status: 'done',
                        usage: {
                            input: 30_000,
                            output: 0,
                            cacheRead: 0,
                            cacheWrite: 0,
                            totalTokens: 30_000,
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                        },
                    }
                    yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                    yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: okEntry }
                    yield {
                        type: 'agent-end',
                        runId: request.runId,
                        sessionId: request.sessionId,
                        entries: [request.userEntry, okEntry],
                    }
                    return
                }
                const errEntry: AssistantEntry = {
                    id: 'a-err',
                    sessionId: request.sessionId,
                    createdAt: 12,
                    kind: 'assistant',
                    content: [],
                    stopReason: 'error',
                    status: 'error',
                    errorMessage: 'upstream rate limit',
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: errEntry }
                yield { type: 'error', runId: request.runId, sessionId: request.sessionId, message: 'upstream rate limit' }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, errEntry],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, bigModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const spawnRes = await host.spawn('start', { name: 'Fragile', modelId: 'err-model' })
        expect(spawnRes.isError).toBeFalsy()

        const followUp = await host.sendMessage('err-agent', 'follow up')
        expect(followUp.isError).toBe(true)
        expect(host.get('err-agent')?.status).toBe('error')
        expect(followUp.content[0]?.text).toContain('[sub-agent Fragile id=err-agent ')
        expect(followUp.content[0]?.text).toContain('upstream rate limit')
        expect(followUp.content[0]?.text).toContain('(estimated)')
    })

    it('reports unknown (never last_completed_turn) when send_message queues during turn 1 even if initial userEntry was preloaded', async () => {
        let releaseTurn1Started!: () => void
        const turn1Started = new Promise<void>((resolve) => {
            releaseTurn1Started = resolve
        })
        let releaseTurn1Hold!: () => void
        const holdTurn1 = new Promise<void>((resolve) => {
            releaseTurn1Hold = resolve
        })
        const storedEntries: UserEntry[] = []
        let turn = 0
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `preload-id-${++n}`
            })(),
            now: () => 10,
            run: async function* (request) {
                turn += 1
                if (turn === 1) {
                    releaseTurn1Started()
                    await holdTurn1
                }
                yield* scriptedRun(request, [`reply ${turn}`])
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
            getEntries: async () => [...storedEntries],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => {
                storedEntries.push(entry)
            },
        })

        const spawnPromise = host.spawn('initial prompt text', { name: 'Preloaded' })
        await turn1Started

        const queued = await host.sendMessage('preload-id-1', 'queued follow-up')
        expect(queued.content[0]).toEqual({
            type: 'text',
            text: '[sub-agent Preloaded id=preload-id-1 context_tokens=unknown max_context_tokens=128000 context_usage=unknown]\nMessage sent to Preloaded',
        })

        releaseTurn1Hold()
        await spawnPromise
    })

    it('clears cached contextWindow when a subsequent turn runs with a model no longer in catalog', async () => {
        const tempModel: ModelCatalogEntry = {
            ...model,
            id: 'ephemeral-model',
            label: 'Ephemeral Model',
            contextWindow: 400_000,
        }
        let turn = 0
        const host = new SubAgentHost({
            generateId: () => 'cache-clear-agent',
            now: () => 10,
            run: async function* (request) {
                turn += 1
                const entry: AssistantEntry = {
                    id: `a-cc-${turn}`,
                    sessionId: request.sessionId,
                    createdAt: 10 + turn,
                    kind: 'assistant',
                    content: [{ type: 'text', text: `turn ${turn}` }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: 50_000,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 50_000,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, entry],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model, tempModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const res1 = await host.spawn('step 1', { name: 'Shifter', modelId: 'ephemeral-model' })
        expect(res1.content[0]?.text).toContain('context_tokens=50000 max_context_tokens=400000 context_usage=12.50%')

        // Model is removed from catalog before the next turn.
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        }, 'parent')
        const res2 = await host.sendMessage('cache-clear-agent', 'step 2')
        expect(res2.content[0]?.text).toContain('context_tokens=50000 max_context_tokens=unknown context_usage=unknown')
    })

    it('marks sub-agent as aborted and returns isError when stream yields aborted event without host signal abort', async () => {
        const host = new SubAgentHost({
            generateId: () => 'upstream-abort-agent',
            now: () => 10,
            run: async function* (request) {
                const abortedEntry: AssistantEntry = {
                    id: 'a-aborted',
                    sessionId: request.sessionId,
                    createdAt: 11,
                    kind: 'assistant',
                    content: [],
                    stopReason: 'aborted',
                    status: 'aborted',
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: abortedEntry }
                yield { type: 'aborted', runId: request.runId, sessionId: request.sessionId }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [request.userEntry, abortedEntry],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const res = await host.spawn('work', { name: 'Aborter' })
        expect(res.isError).toBe(true)
        expect(host.get('upstream-abort-agent')?.status).toBe('aborted')
        expect(res.content[0]?.text).toContain('[sub-agent Aborter id=upstream-abort-agent ')
    })

    it('reports unexecuted queued follow-up messages when the active turn fails with an error', async () => {
        let releaseTurn1Started!: () => void
        const turn1Started = new Promise<void>((resolve) => {
            releaseTurn1Started = resolve
        })
        let releaseTurn1Hold!: () => void
        const holdTurn1 = new Promise<void>((resolve) => {
            releaseTurn1Hold = resolve
        })
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `drop-q-${++n}`
            })(),
            now: () => 10,
            run: async function* (request) {
                releaseTurn1Started()
                await holdTurn1
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'error', runId: request.runId, sessionId: request.sessionId, message: 'upstream crashed' }
                yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [request.userEntry] }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const spawnPromise = host.spawn('turn 1', { name: 'DropGuard' })
        await turn1Started
        await host.sendMessage('drop-q-1', 'follow-up that cannot run')
        releaseTurn1Hold()

        const spawnRes = await spawnPromise
        expect(spawnRes.isError).toBe(true)
        expect(spawnRes.content[0]?.text).toContain('upstream crashed')
        expect(spawnRes.content[0]?.text).toContain('1 queued follow-up message was not executed')
    })

    it('does not mark trailing empty toolResult or partial NaN usage components as exact', async () => {
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `strict-exact-${++n}`
            })(),
            now: () => 10,
            run: async function* (request) {
                const doneWithTrailing: AssistantEntry = {
                    id: 'a-exact-base',
                    sessionId: request.sessionId,
                    createdAt: 11,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'base reply' }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: 10_000,
                        output: 500,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 10_500,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                const emptyToolResult = {
                    id: 'tr-empty',
                    sessionId: request.sessionId,
                    createdAt: 12,
                    kind: 'toolResult' as const,
                    toolCallId: 'tc-1',
                    toolName: 'bash',
                    content: [{ type: 'text' as const, text: '' }],
                    isError: false,
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: doneWithTrailing }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [request.userEntry, doneWithTrailing, emptyToolResult],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const trailingRes = await host.spawn('check trailing', { name: 'TrailingCheck' })
        expect(trailingRes.content[0]?.text).toContain('context_tokens=10500 (estimated)')

        const nanHost = new SubAgentHost({
            generateId: () => 'nan-usage-agent',
            now: () => 10,
            run: async function* (request) {
                const nanUsageEntry: AssistantEntry = {
                    id: 'a-nan',
                    sessionId: request.sessionId,
                    createdAt: 11,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'nan usage reply' }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: Number.NaN,
                        output: 55,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 0,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: nanUsageEntry }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [request.userEntry, nanUsageEntry],
                }
            },
        })
        nanHost.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        nanHost.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const nanRes = await nanHost.spawn('check nan', { name: 'NanCheck' })
        expect(nanRes.content[0]?.text).not.toContain('context_tokens=55 ')
        expect(nanRes.content[0]?.text).toContain('(estimated)')
    })

    it('does not treat output-only usage without input tokens as exact context total', async () => {
        const host = new SubAgentHost({
            generateId: () => 'output-only-usage-agent',
            now: () => 10,
            run: async function* (request) {
                const outputOnlyEntry: AssistantEntry = {
                    id: 'a-output-only',
                    sessionId: request.sessionId,
                    createdAt: 11,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'short reply' }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: 0,
                        output: 55,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 0,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: outputOnlyEntry }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [request.userEntry, outputOnlyEntry],
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const res = await host.spawn('prompt without upstream input usage', { name: 'OutputOnly' })
        expect(res.content[0]?.text).not.toContain('context_tokens=55 ')
        expect(res.content[0]?.text).toContain('(estimated)')
    })

    it('reports unexecuted queued follow-up messages when the active turn is aborted upstream', async () => {
        let releaseTurn1Started!: () => void
        const turn1Started = new Promise<void>((resolve) => {
            releaseTurn1Started = resolve
        })
        let releaseTurn1Hold!: () => void
        const holdTurn1 = new Promise<void>((resolve) => {
            releaseTurn1Hold = resolve
        })
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `abort-drop-q-${++n}`
            })(),
            now: () => 10,
            run: async function* (request) {
                releaseTurn1Started()
                await holdTurn1
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'aborted', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [request.userEntry] }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const spawnPromise = host.spawn('turn 1', { name: 'AbortDropGuard' })
        await turn1Started
        await host.sendMessage('abort-drop-q-1', 'queued follow-up dropped on abort')
        releaseTurn1Hold()

        const spawnRes = await spawnPromise
        expect(spawnRes.isError).toBe(true)
        expect(host.get('abort-drop-q-1')?.status).toBe('aborted')
        expect(spawnRes.content[0]?.text).toContain('AbortDropGuard was stopped')
        expect(spawnRes.content[0]?.text).toContain('1 queued follow-up message was not executed')
    })

    it('consistently reports all 2 unexecuted queued messages on external AbortSignal, stop(), and concurrent resumeSubAgent waiters', async () => {
        // Case 1: External AbortSignal with 2 queued messages and a concurrent resumeSubAgent waiter
        {
            let releaseTurn1Started!: () => void
            const turn1Started = new Promise<void>((resolve) => {
                releaseTurn1Started = resolve
            })
            let releaseTurn1Hold!: () => void
            const holdTurn1 = new Promise<void>((resolve) => {
                releaseTurn1Hold = resolve
            })
            const host = new SubAgentHost({
                generateId: (() => {
                    let n = 0
                    return () => `ext-abort-${++n}`
                })(),
                now: () => 10,
                run: async function* (request) {
                    releaseTurn1Started()
                    await holdTurn1
                    yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                    yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [request.userEntry] }
                },
            })
            host.configure({
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
            })
            host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

            const controller = new AbortController()
            const spawnPromise = host.spawn('turn 1', { name: 'ExtAbort', signal: controller.signal })
            await turn1Started
            await host.sendMessage('ext-abort-1', 'queued 1')
            await host.sendMessage('ext-abort-1', 'queued 2')
            const resumeWaiter = host.resumeSubAgent('ext-abort-1')
            controller.abort()
            releaseTurn1Hold()

            const [spawnRes, resumeRes] = await Promise.all([spawnPromise, resumeWaiter])
            expect(spawnRes.isError).toBe(true)
            expect(resumeRes.isError).toBe(true)
            expect(spawnRes.content[0]?.text).toContain('ExtAbort was stopped')
            expect(spawnRes.content[0]?.text).toContain('2 queued follow-up messages were not executed')
            expect(resumeRes.content[0]?.text).toContain('ExtAbort was stopped')
            expect(resumeRes.content[0]?.text).toContain('2 queued follow-up messages were not executed')
        }

        // Case 2: stop() with 2 queued messages and a concurrent resumeSubAgent waiter
        {
            let releaseTurn1Started!: () => void
            const turn1Started = new Promise<void>((resolve) => {
                releaseTurn1Started = resolve
            })
            let releaseTurn1Hold!: () => void
            const holdTurn1 = new Promise<void>((resolve) => {
                releaseTurn1Hold = resolve
            })
            const host = new SubAgentHost({
                generateId: (() => {
                    let n = 0
                    return () => `stop-abort-${++n}`
                })(),
                now: () => 10,
                run: async function* (request) {
                    releaseTurn1Started()
                    await holdTurn1
                    yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                    yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [request.userEntry] }
                },
            })
            host.configure({
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
            })
            host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

            const spawnPromise = host.spawn('turn 1', { name: 'StopAbort' })
            await turn1Started
            await host.sendMessage('stop-abort-1', 'queued 1')
            await host.sendMessage('stop-abort-1', 'queued 2')
            const resumeWaiter = host.resumeSubAgent('stop-abort-1')
            host.stop('stop-abort-1')
            releaseTurn1Hold()

            const [spawnRes, resumeRes] = await Promise.all([spawnPromise, resumeWaiter])
            expect(spawnRes.isError).toBe(true)
            expect(resumeRes.isError).toBe(true)
            expect(spawnRes.content[0]?.text).toContain('StopAbort was stopped')
            expect(spawnRes.content[0]?.text).toContain('2 queued follow-up messages were not executed')
            expect(resumeRes.content[0]?.text).toContain('StopAbort was stopped')
            expect(resumeRes.content[0]?.text).toContain('2 queued follow-up messages were not executed')
        }
    })

    it('snapshots spawn terminal result before awaiting async SubagentStop hook so a retry cannot overwrite it', async () => {
        let releaseTurn1Started!: () => void
        const turn1Started = new Promise<void>((resolve) => {
            releaseTurn1Started = resolve
        })
        let releaseTurn1Hold!: () => void
        const holdTurn1 = new Promise<void>((resolve) => {
            releaseTurn1Hold = resolve
        })
        let releaseStopHookStarted!: () => void
        const stopHookStarted = new Promise<void>((resolve) => {
            releaseStopHookStarted = resolve
        })
        let releaseStopHookHold!: () => void
        const holdStopHook = new Promise<void>((resolve) => {
            releaseStopHookHold = resolve
        })
        let turn = 0
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `hook-race-${++n}`
            })(),
            now: () => 10,
            run: async function* (request) {
                turn += 1
                if (turn === 1) {
                    releaseTurn1Started()
                    await holdTurn1
                    yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                    yield { type: 'aborted', runId: request.runId, sessionId: request.sessionId }
                    yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [request.userEntry] }
                    return
                }
                yield* scriptedRun(request, ['retry succeeded'])
            },
        })
        const basePrepared = preparedRun()
        host.configure({
            prepared: {
                ...basePrepared,
                generationSnapshot: {
                    hooks: [
                        {
                            event: 'SubagentStop',
                            async execute() {
                                releaseStopHookStarted()
                                await holdStopHook
                                return {}
                            },
                        },
                    ],
                } as any,
            },
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const spawnPromise = host.spawn('turn 1', { name: 'HookRace' })
        await turn1Started
        await host.sendMessage('hook-race-1', 'queued 1')
        const resumeWaiter = host.resumeSubAgent('hook-race-1')
        releaseTurn1Hold()

        const resumeRes = await resumeWaiter
        expect(resumeRes.isError).toBe(true)
        expect(resumeRes.content[0]?.text).toContain('HookRace was stopped')
        expect(resumeRes.content[0]?.text).toContain('1 queued follow-up message was not executed')

        await stopHookStarted
        const retryRes = await host.sendMessage('hook-race-1', 'retry while SubagentStop hook pending')
        expect(retryRes.isError).toBe(false)
        expect(retryRes.content[0]?.text).toContain('retry succeeded')

        releaseStopHookHold()
        const spawnRes = await spawnPromise
        expect(spawnRes.isError).toBe(true)
        expect(spawnRes.content[0]?.text).toContain('HookRace was stopped')
        expect(spawnRes.content[0]?.text).toContain('1 queued follow-up message was not executed')
        expect(spawnRes.content[0]?.text).not.toContain('retry succeeded')
        expect(spawnRes).toEqual(resumeRes)
    })

    it('snapshots spawn error result and context metrics before awaiting async SubagentStop hook', async () => {
        let releaseTurn1Started!: () => void
        const turn1Started = new Promise<void>((resolve) => {
            releaseTurn1Started = resolve
        })
        let releaseTurn1Hold!: () => void
        const holdTurn1 = new Promise<void>((resolve) => {
            releaseTurn1Hold = resolve
        })
        let releaseStopHookStarted!: () => void
        const stopHookStarted = new Promise<void>((resolve) => {
            releaseStopHookStarted = resolve
        })
        let releaseStopHookHold!: () => void
        const holdStopHook = new Promise<void>((resolve) => {
            releaseStopHookHold = resolve
        })
        let turn = 0
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `err-hook-race-${++n}`
            })(),
            now: () => 10,
            run: async function* (request) {
                turn += 1
                if (turn === 1) {
                    releaseTurn1Started()
                    await holdTurn1
                    yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                    yield { type: 'error', runId: request.runId, sessionId: request.sessionId, message: 'turn 1 failed' }
                    yield { type: 'agent-end', runId: request.runId, sessionId: request.sessionId, entries: [request.userEntry] }
                    return
                }
                const retryEntry: AssistantEntry = {
                    id: 'a-retry-heavy',
                    sessionId: request.sessionId,
                    createdAt: 20,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'heavy retry succeeded' }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: 160_000,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 160_000,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: retryEntry }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, retryEntry],
                }
            },
        })
        const bigModel: ModelCatalogEntry = { ...model, contextWindow: 200_000 }
        const basePrepared = preparedRun()
        host.configure({
            prepared: {
                ...basePrepared,
                model: bigModel,
                generationSnapshot: {
                    hooks: [
                        {
                            event: 'SubagentStop',
                            async execute() {
                                releaseStopHookStarted()
                                await holdStopHook
                                return {}
                            },
                        },
                    ],
                } as any,
            },
            codingTools: [readTool],
            models: [bigModel],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        const spawnPromise = host.spawn('turn 1', { name: 'ErrHookRace' })
        await turn1Started
        const resumeWaiter = host.resumeSubAgent('err-hook-race-1')
        releaseTurn1Hold()

        const resumeRes = await resumeWaiter
        expect(resumeRes.isError).toBe(true)
        expect(resumeRes.content[0]?.text).toContain('turn 1 failed')
        expect(resumeRes.content[0]?.text).not.toContain('160000')

        await stopHookStarted
        const retryRes = await host.sendMessage('err-hook-race-1', 'heavy retry while stop hook pending')
        expect(retryRes.isError).toBe(false)
        expect(retryRes.content[0]?.text).toContain('context_tokens=160000 max_context_tokens=200000 context_usage=80.00%')

        releaseStopHookHold()
        const spawnRes = await spawnPromise
        expect(spawnRes).toEqual(resumeRes)
    })

    it('alwaysEnhance=true invokes resolveSubAgentEnhancedPrompt with child core prompt parts on fresh spawn, passes isNewSession=false on sendMessage and resumeSubAgent, and enforces fail-closed only on fresh spawn', async () => {
        const requests: SubAgentRunRequest[] = []
        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `always-sa-${++idSeq}`,
            now: () => 2000,
            run: async function* (request) {
                requests.push(request)
                const done: AssistantEntry = {
                    id: `a-${requests.length}`,
                    sessionId: request.sessionId,
                    kind: 'assistant',
                    model: request.model.id,
                    content: [{ type: 'text', text: `reply-${requests.length}` }],
                    status: 'done',
                    stopReason: 'stop',
                    createdAt: 2001,
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: done }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, done],
                }
            },
        })

        const observedCalls: Array<{
            parentSessionId: string
            childSessionId: string
            modelId: string
            isNewSession: boolean
            mutableCore?: string
            verbatimContext?: string
            requiredToolNames?: readonly string[]
        }> = []
        const resolveParentSpy = vi.fn(async () => 'SHOULD_NOT_BE_CALLED')
        const resolveChildSpy = vi.fn(async (req: any, _signal?: AbortSignal): Promise<string | undefined> => {
            const ctx = req.isNewSession ? await req.buildPromptContext() : undefined
            observedCalls.push({
                parentSessionId: req.parentSessionId,
                childSessionId: req.childSessionId,
                modelId: req.model.id,
                isNewSession: req.isNewSession,
                mutableCore: ctx?.mutableCoreSystemPrompt,
                verbatimContext: ctx?.verbatimContextPrompt,
                requiredToolNames: ctx?.requiredToolNames,
            })
            return `CHILD_ENHANCED_${req.childSessionId}`
        })

        const basePrepared = preparedRun()
        host.configure({
            prepared: {
                ...basePrepared,
                snapshot: {
                    ...basePrepared.snapshot,
                    contextFiles: [{ path: '/repo/AGENTS.md', content: 'VERBATIM_AGENTS_RULE' }],
                    verbatimContextPrompt: 'VERBATIM_AGENTS_RULE',
                },
                systemPromptEnhancement: {
                    enabled: true,
                    alwaysEnhance: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: '',
                },
            },
            codingTools: [readTool],
            models: [model],
            subagentsSettings: {
                enabled: true,
                concurrency: 5,
                maxPerSession: 5,
                maxDepth: 2,
                roles: [
                    {
                        id: 'role-reviewer',
                        name: 'Reviewer',
                        description: 'Inspect diff strictly.',
                        modelId: model.id,
                        reasoningEffort: 'medium',
                    },
                ],
            },
            resolveEnhancedSystemPrompt: resolveParentSpy,
            resolveSubAgentEnhancedPrompt: resolveChildSpy,
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const spawnRes = await host.spawn('Audit module', { name: 'RevA', role: 'role-reviewer' })
        expect(spawnRes.isError).toBeFalsy()
        expect(resolveParentSpy).not.toHaveBeenCalled()
        expect(observedCalls).toHaveLength(1)
        expect(observedCalls[0]).toMatchObject({
            parentSessionId: 'session-main',
            childSessionId: 'always-sa-1',
            modelId: model.id,
            isNewSession: true,
            verbatimContext: 'VERBATIM_AGENTS_RULE',
            requiredToolNames: ['read'],
        })
        expect(observedCalls[0]?.mutableCore).toContain('RevA')
        expect(observedCalls[0]?.mutableCore).not.toContain('VERBATIM_AGENTS_RULE')
        expect(observedCalls[0]?.mutableCore).not.toContain('Inspect diff strictly.')
        expect(requests[0]?.systemPrompt).toBe('CHILD_ENHANCED_always-sa-1')
        expect(requests[0]?.enhancedSystemPrompt).toBe('CHILD_ENHANCED_always-sa-1')
        expect(requests[0]?.developerPrompt).toBe('[Reviewer]\nInspect diff strictly.')

        // sendMessage continuation must pass isNewSession: false and reuse child prompt
        const sendRes = await host.sendMessage('always-sa-1', 'Check edge case')
        expect(sendRes.isError).toBeFalsy()
        expect(observedCalls).toHaveLength(2)
        expect(observedCalls[1]).toMatchObject({
            childSessionId: 'always-sa-1',
            isNewSession: false,
        })
        expect(requests[1]?.systemPrompt).toBe('CHILD_ENHANCED_always-sa-1')

        // Legacy hydrated sub-agent without persisted prompt under alwaysEnhance=true:
        // resumeSubAgent and sendMessage pass isNewSession=false and fall back cleanly instead of failing closed.
        resolveChildSpy.mockImplementationOnce(async (req: any) => {
            observedCalls.push({
                parentSessionId: req.parentSessionId,
                childSessionId: req.childSessionId,
                modelId: req.model.id,
                isNewSession: req.isNewSession,
            })
            return undefined
        })
        host.hydrate([
            {
                id: 'legacy-sa',
                sessionId: 'legacy-sa',
                parentSessionId: 'session-main',
                name: 'LegacyWorker',
                color: '#3dd68c',
                icon: 'atom',
                status: 'aborted',
                modelId: model.id,
                createdAt: 100,
                updatedAt: 200,
            },
        ])
        const resumeRes = await host.resumeSubAgent('legacy-sa', {
            entries: [
                {
                    id: 'u-legacy',
                    sessionId: 'legacy-sa',
                    kind: 'user',
                    content: [{ type: 'text', text: 'Continue legacy' }],
                    createdAt: 101,
                },
            ],
        })
        expect(resumeRes.isError).toBeFalsy()
        expect(observedCalls[2]).toMatchObject({ childSessionId: 'legacy-sa', isNewSession: false })
        expect(requests[2]?.enhancedSystemPrompt).toBeUndefined()
        expect(requests[2]?.systemPrompt).toContain('LegacyWorker')

        // Fresh spawn returning undefined MUST fail closed
        resolveChildSpy.mockResolvedValueOnce(undefined)
        const failSpawn = await host.spawn('Must fail closed', { name: 'FailWorker' })
        expect(failSpawn.isError).toBe(true)
        expect(requests).toHaveLength(3)
    })

    it('excludes main-only title tool and current role description from mutableCoreSystemPrompt for depth-1 delegating sub-agents while preserving developerPrompt and role metadata', async () => {
        const requests: SubAgentRunRequest[] = []
        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `nested-role-${++idSeq}`,
            now: () => 2000,
            run: async function* (req) {
                requests.push(req)
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield {
                    type: 'assistant-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entry: assistant(req.sessionId, 'ok'),
                }
                yield { type: 'agent-end', runId: req.runId, sessionId: req.sessionId }
            },
        })

        let capturedCtx:
            | {
                  mutableCoreSystemPrompt: string
                  requiredToolNames: readonly string[]
              }
            | undefined
        const spawnTool: AgentTool = { ...readTool, name: 'spawn_agent', label: 'spawn_agent', exposure: 'direct' }
        const sendTool: AgentTool = { ...readTool, name: 'send_message', label: 'send_message', exposure: 'direct' }
        const titleTool: AgentTool = { ...readTool, name: 'title', label: 'title', targetAgent: 'main' }
        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        const basePrepared = preparedRun()
        host.configure({
            prepared: {
                ...basePrepared,
                systemPromptEnhancement: {
                    enabled: true,
                    alwaysEnhance: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: 'builder-model',
                    appliedModelIds: [targetModel.id],
                },
            },
            codingTools: [readTool],
            allTools: [readTool, spawnTool, sendTool, titleTool],
            models: [targetModel],
            subagentsSettings: {
                enabled: true,
                concurrency: 5,
                maxPerSession: 5,
                maxDepth: 2,
                roles: [
                    {
                        id: 'role-reviewer',
                        name: 'Reviewer',
                        description: 'CURRENT_ROLE_SECRET_INSTRUCTIONS',
                        modelId: targetModel.id,
                        reasoningEffort: 'medium',
                    },
                    {
                        id: 'role-coder',
                        name: 'Coder',
                        description: 'OTHER_ROLE_DELEGATION_GUIDANCE',
                        modelId: targetModel.id,
                        reasoningEffort: 'high',
                    },
                ],
            },
            resolveSubAgentEnhancedPrompt: async (req: any) => {
                const ctx = await req.buildPromptContext()
                capturedCtx = {
                    mutableCoreSystemPrompt: ctx.mutableCoreSystemPrompt,
                    requiredToolNames: ctx.requiredToolNames,
                }
                return `ENHANCED_${req.childSessionId}`
            },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const res = await host.spawn('Audit diff', { name: 'RevNested', role: 'role-reviewer' })
        expect(res.isError).toBeFalsy()
        expect(capturedCtx).toBeDefined()
        // Main-only title tool must NOT enter requiredToolNames, mutableCore, or runtime tools
        expect(capturedCtx!.requiredToolNames).not.toContain('title')
        expect(capturedCtx!.requiredToolNames).toContain('spawn_agent')
        expect(capturedCtx!.mutableCoreSystemPrompt).not.toContain('- title:')
        expect(requests[0]?.tools.map((t) => t.name)).not.toContain('title')
        // Current role description must NOT leak into mutableCore while keeping role metadata and other role descriptions
        expect(capturedCtx!.mutableCoreSystemPrompt).not.toContain('CURRENT_ROLE_SECRET_INSTRUCTIONS')
        expect(capturedCtx!.mutableCoreSystemPrompt).toContain('<id>role-reviewer</id>')
        expect(capturedCtx!.mutableCoreSystemPrompt).toContain('<id>role-coder</id>')
        expect(capturedCtx!.mutableCoreSystemPrompt).toContain('OTHER_ROLE_DELEGATION_GUIDANCE')
        expect(requests[0]?.developerPrompt).toBe('[Reviewer]\nCURRENT_ROLE_SECRET_INSTRUCTIONS')
    })

    it('queues send_message arriving during SubagentStart hook behind the initial spawn turn so synthesis runs once with isNewSession=true', async () => {
        const executedPrompts: string[] = []
        const seenNewFlags: boolean[] = []
        let releaseHook!: () => void
        const hookStarted = new Promise<void>((resolve) => {
            // resolved when SubagentStart hook runs
            void resolve
        })
        let notifyHookStarted!: () => void
        const hookEntered = new Promise<void>((resolve) => {
            notifyHookStarted = resolve
        })
        const hookDeferred = new Promise<void>((resolve) => {
            releaseHook = resolve
        })
        void hookStarted

        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `race-sa-${++idSeq}`,
            now: () => 3000,
            run: async function* (req) {
                const txt = req.userEntry.content.find((b) => b.type === 'text')
                executedPrompts.push(txt && txt.type === 'text' ? txt.text : '')
                const reply = assistant(req.sessionId, `done:${executedPrompts.length}`)
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield {
                    type: 'assistant-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entry: reply,
                }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: [...req.entries, req.userEntry, reply],
                }
            },
        })

        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        const basePrepared = preparedRun()
        let synthCalls = 0
        host.configure({
            prepared: {
                ...basePrepared,
                generationSnapshot: {
                    hooks: [
                        {
                            event: 'SubagentStart',
                            async execute() {
                                notifyHookStarted()
                                await hookDeferred
                                return {}
                            },
                        },
                    ],
                },
                systemPromptEnhancement: {
                    enabled: true,
                    alwaysEnhance: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: 'builder-model',
                    appliedModelIds: [targetModel.id],
                },
            },
            codingTools: [readTool],
            models: [targetModel],
            subagentsSettings: { enabled: true, concurrency: 5, maxPerSession: 5, maxDepth: 1 },
            resolveSubAgentEnhancedPrompt: async (req: any) => {
                seenNewFlags.push(req.isNewSession)
                if (req.isNewSession) {
                    synthCalls += 1
                    return 'RACE_CHILD_ENHANCED_PROMPT'
                }
                return synthCalls > 0 ? 'RACE_CHILD_ENHANCED_PROMPT' : undefined
            },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const spawnPromise = host.spawn('initial spawn task', { name: 'RaceWorker', modelId: targetModel.id })
        await hookEntered

        // Send a follow-up while SubagentStart hook is still in flight
        const sendPromise = host.sendMessage('RaceWorker', 'early follow-up')
        releaseHook()

        const [spawnRes, sendRes] = await Promise.all([spawnPromise, sendPromise])
        expect(spawnRes.isError).toBeFalsy()
        expect(sendRes.isError).toBeFalsy()
        expect(executedPrompts).toEqual(['initial spawn task', 'early follow-up'])
        expect(seenNewFlags).toEqual([true, false])
        expect(synthCalls).toBe(1)
    })

    it('preserves baseline depth-1 tool set including title when alwaysEnhance is omitted or false, and filters title only on the independent alwaysEnhance path', async () => {
        const spawnTool: AgentTool = { ...readTool, name: 'spawn_agent', label: 'spawn_agent', exposure: 'direct' }
        const sendTool: AgentTool = { ...readTool, name: 'send_message', label: 'send_message', exposure: 'direct' }
        const titleTool: AgentTool = { ...readTool, name: 'title', label: 'title', targetAgent: 'main' }
        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        const basePrepared = preparedRun()

        const runCase = async (alwaysEnhance: boolean | undefined) => {
            const requests: SubAgentRunRequest[] = []
            let capturedRequiredTools: readonly string[] | undefined
            let idSeq = 0
            const host = new SubAgentHost({
                generateId: () => `parity-${String(alwaysEnhance)}-${++idSeq}`,
                now: () => 2500,
                run: async function* (req) {
                    requests.push(req)
                    yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                    yield {
                        type: 'assistant-end',
                        runId: req.runId,
                        sessionId: req.sessionId,
                        entry: assistant(req.sessionId, 'ok'),
                    }
                    yield { type: 'agent-end', runId: req.runId, sessionId: req.sessionId }
                },
            })

            const enhancementConfig: NonNullable<PreparedAgentRun['systemPromptEnhancement']> = {
                enabled: true,
                ...(alwaysEnhance !== undefined ? { alwaysEnhance } : {}),
                multilingualEnabled: false,
                allowedLanguages: ['en'],
                modelId: 'builder-model',
                appliedModelIds: [targetModel.id],
            }

            host.configure({
                prepared: {
                    ...basePrepared,
                    systemPromptEnhancement: enhancementConfig,
                },
                codingTools: [readTool],
                allTools: [readTool, spawnTool, sendTool, titleTool],
                models: [targetModel],
                subagentsSettings: {
                    enabled: true,
                    concurrency: 5,
                    maxPerSession: 5,
                    maxDepth: 2,
                },
                resolveEnhancedSystemPrompt: async () => 'PARENT_ENHANCED_PROMPT',
                resolveSubAgentEnhancedPrompt: async (req: any) => {
                    const ctx = await req.buildPromptContext()
                    capturedRequiredTools = ctx.requiredToolNames
                    return 'CHILD_ENHANCED_PROMPT'
                },
            } as any, 'session-main')
            host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

            const res = await host.spawn('inspect repo', { name: 'Depth1Worker', modelId: targetModel.id })
            expect(res.isError).toBeFalsy()
            expect(requests).toHaveLength(1)
            return {
                requestToolNames: requests[0]!.tools.map((t) => t.name),
                capturedRequiredTools,
            }
        }

        const omitted = await runCase(undefined)
        expect(omitted.requestToolNames).toContain('title')

        const disabled = await runCase(false)
        expect(disabled.requestToolNames).toContain('title')

        const enabled = await runCase(true)
        expect(enabled.requestToolNames).not.toContain('title')
        expect(enabled.capturedRequiredTools).toBeDefined()
        expect(enabled.capturedRequiredTools).not.toContain('title')
    })

    it('reuses pending initial spawn for same toolCallId replay and explicit resumeSubAgent during SubagentStart hook', async () => {
        const executedPrompts: string[] = []
        const seenNewFlags: boolean[] = []
        let synthCalls = 0
        let notifyHookEntered!: () => void
        const hookEntered = new Promise<void>((resolve) => {
            notifyHookEntered = resolve
        })
        let releaseHook!: () => void
        const hookDeferred = new Promise<void>((resolve) => {
            releaseHook = resolve
        })

        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `replay-sa-${++idSeq}`,
            now: () => 4000,
            run: async function* (req) {
                const txt = req.userEntry.content.find((b) => b.type === 'text')
                executedPrompts.push(txt && txt.type === 'text' ? txt.text : '')
                const reply = assistant(req.sessionId, `completed:${executedPrompts.length}`)
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield {
                    type: 'assistant-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entry: reply,
                }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: [...req.entries, req.userEntry, reply],
                }
            },
        })

        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        const basePrepared = preparedRun()
        host.configure({
            prepared: {
                ...basePrepared,
                generationSnapshot: {
                    hooks: [
                        {
                            event: 'SubagentStart',
                            async execute() {
                                notifyHookEntered()
                                await hookDeferred
                                return {}
                            },
                        },
                    ],
                },
                systemPromptEnhancement: {
                    enabled: true,
                    alwaysEnhance: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: 'builder-model',
                    appliedModelIds: [targetModel.id],
                },
            },
            codingTools: [readTool],
            models: [targetModel],
            subagentsSettings: { enabled: true, concurrency: 5, maxPerSession: 5, maxDepth: 1 },
            resolveSubAgentEnhancedPrompt: async (req: any) => {
                seenNewFlags.push(req.isNewSession)
                if (req.isNewSession) {
                    synthCalls += 1
                    return 'REPLAY_CHILD_ENHANCED_PROMPT'
                }
                return synthCalls > 0 ? 'REPLAY_CHILD_ENHANCED_PROMPT' : undefined
            },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const initialSpawn = host.spawn('single execution task', {
            name: 'ReplayWorker',
            modelId: targetModel.id,
            toolCallId: 'tc-replay-start-1',
        })
        await hookEntered

        const replaySpawn = host.spawn('single execution task', {
            name: 'ReplayWorker',
            modelId: targetModel.id,
            toolCallId: 'tc-replay-start-1',
        })
        const explicitResume = host.resumeSubAgent('replay-sa-1', {
            initialPrompt: 'single execution task',
        })

        releaseHook()

        const [initialRes, replayRes, resumeRes] = await Promise.all([
            initialSpawn,
            replaySpawn,
            explicitResume,
        ])
        expect(initialRes.isError).toBeFalsy()
        expect(replayRes).toEqual(initialRes)
        expect(resumeRes).toEqual(initialRes)
        expect(executedPrompts).toEqual(['single execution task'])
        expect(seenNewFlags).toEqual([true])
        expect(synthCalls).toBe(1)
    })

    it('marks sub-agent aborted and drains queued sub-agent when spawn AbortSignal aborts during SubagentStart hook', async () => {
        const executedAgents: string[] = []
        let notifyHookEntered!: () => void
        const hookEntered = new Promise<void>((resolve) => {
            notifyHookEntered = resolve
        })
        let releaseFirstHook!: () => void
        const firstHookDeferred = new Promise<void>((resolve) => {
            releaseFirstHook = resolve
        })
        let hookCalls = 0

        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `abort-slot-sa-${++idSeq}`,
            now: () => 5000,
            run: async function* (req) {
                executedAgents.push(req.agentId)
                const reply = assistant(req.sessionId, `ran:${req.agentId}`)
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield {
                    type: 'assistant-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entry: reply,
                }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: [...req.entries, req.userEntry, reply],
                }
            },
        })

        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        const basePrepared = preparedRun()
        host.configure({
            prepared: {
                ...basePrepared,
                generationSnapshot: {
                    hooks: [
                        {
                            event: 'SubagentStart',
                            async execute() {
                                hookCalls += 1
                                if (hookCalls === 1) {
                                    notifyHookEntered()
                                    await firstHookDeferred
                                }
                                return {}
                            },
                        },
                    ],
                },
            },
            codingTools: [readTool],
            models: [targetModel],
            subagentsSettings: { enabled: true, concurrency: 1, maxPerSession: 1, maxDepth: 1 },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const ac1 = new AbortController()
        const firstSpawn = host.spawn('first task', {
            name: 'FirstWorker',
            modelId: targetModel.id,
            toolCallId: 'tc-abort-hook-1',
            signal: ac1.signal,
        })
        await hookEntered

        // Replay waiting on firstSpawn while hook is hung
        const firstReplay = host.spawn('first task', {
            name: 'FirstWorker',
            modelId: targetModel.id,
            toolCallId: 'tc-abort-hook-1',
        })

        const secondSpawn = host.spawn('second task', {
            name: 'SecondWorker',
            modelId: targetModel.id,
        })
        expect(host.resolveAgent('SecondWorker')?.status).toBe('queued')

        // Abort ONLY via spawn signal while SubagentStart hook is STILL hung (do NOT release hook yet!)
        ac1.abort()

        const [firstRes, replayRes] = await Promise.race([
            Promise.all([firstSpawn, firstReplay]),
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error('Aborted spawn/replay hung waiting for unresponsive SubagentStart hook')), 500),
            ),
        ])
        expect(firstRes.isError).toBe(true)
        expect(replayRes).toEqual(firstRes)
        const firstRecord = host.resolveAgent('FirstWorker')
        expect(firstRecord?.status).toBe('aborted')
        expect(firstRecord?.completedAt).toBe(5000)

        // Queued second sub-agent MUST drain and complete even while first SubagentStart hook never returned
        const secondRes = await Promise.race([
            secondSpawn,
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error('Second queued sub-agent stayed stuck in queue')), 500),
            ),
        ])
        expect(secondRes.isError).toBeFalsy()
        expect(executedAgents).toEqual([host.resolveAgent('SecondWorker')!.id])

        // Releasing the stale first hook later must NOT start FirstWorker
        releaseFirstHook()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(executedAgents).toEqual([host.resolveAgent('SecondWorker')!.id])
    })

    it('prevents stale SubagentStart hook from re-running or queueing task after stop() and immediate same-toolCallId replay', async () => {
        const executedPrompts: string[] = []
        let notifyHookEntered!: () => void
        const hookEntered = new Promise<void>((resolve) => {
            notifyHookEntered = resolve
        })
        let releaseStaleHook!: () => void
        const staleHookDeferred = new Promise<void>((resolve) => {
            releaseStaleHook = resolve
        })
        let notifyReplayTurnStarted!: () => void
        const replayTurnStarted = new Promise<void>((resolve) => {
            notifyReplayTurnStarted = resolve
        })
        let releaseReplayTurn!: () => void
        const replayTurnHold = new Promise<void>((resolve) => {
            releaseReplayTurn = resolve
        })

        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `stop-replay-sa-${++idSeq}`,
            now: () => 6000,
            run: async function* (req) {
                const txt = req.userEntry.content.find((b) => b.type === 'text')
                executedPrompts.push(txt && txt.type === 'text' ? txt.text : '')
                if (executedPrompts.length === 1) {
                    notifyReplayTurnStarted()
                    await replayTurnHold
                }
                const reply = assistant(req.sessionId, `done:${executedPrompts.length}`)
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield {
                    type: 'assistant-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entry: reply,
                }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: [...req.entries, req.userEntry, reply],
                }
            },
        })

        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        const basePrepared = preparedRun()
        let startHookCalls = 0
        host.configure({
            prepared: {
                ...basePrepared,
                generationSnapshot: {
                    hooks: [
                        {
                            event: 'SubagentStart',
                            async execute() {
                                startHookCalls += 1
                                if (startHookCalls === 1) {
                                    notifyHookEntered()
                                    await staleHookDeferred
                                }
                                return {}
                            },
                        },
                    ],
                },
            },
            codingTools: [readTool],
            models: [targetModel],
            subagentsSettings: { enabled: true, concurrency: 5, maxPerSession: 5, maxDepth: 1 },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        // 1. Start spawn #1 and suspend in SubagentStart hook
        const originalSpawn = host.spawn('original task', {
            name: 'StopReplayWorker',
            modelId: targetModel.id,
            toolCallId: 'tc-stop-replay-1',
        })
        await hookEntered
        const agentId = host.resolveAgent('StopReplayWorker')!.id

        // 2. Stop agent while hook #1 is still suspended
        host.stop(agentId)
        expect(host.resolveAgent(agentId)?.status).toBe('aborted')

        // 3. Immediately replay with the same toolCallId -> resumes and enters active running turn
        const replaySpawn = host.spawn('original task', {
            name: 'StopReplayWorker',
            modelId: targetModel.id,
            toolCallId: 'tc-stop-replay-1',
        })
        await replayTurnStarted
        expect(host.resolveAgent(agentId)?.status).toBe('running')

        // 4. Release stale hook #1 while replay is still running -> must NOT enqueue or re-run original task
        releaseStaleHook()
        await new Promise((resolve) => setTimeout(resolve, 20))

        releaseReplayTurn()
        const [origRes, replayRes] = await Promise.all([originalSpawn, replaySpawn])
        expect(origRes.isError).toBe(true)
        expect(replayRes.isError).toBeFalsy()
        expect(executedPrompts).toEqual(['original task'])
    })

    it('queues send_message synchronously into pending start before any async getEntries await so aborting spawn cannot resurrect the sub-agent', async () => {
        let executedTurns = 0
        let getEntriesCalls = 0
        let releaseGetEntries!: () => void
        const getEntriesDeferred = new Promise<any[]>((resolve) => {
            releaseGetEntries = () => resolve([])
        })
        let notifyHookEntered!: () => void
        const hookEntered = new Promise<void>((resolve) => {
            notifyHookEntered = resolve
        })
        let releaseHook!: () => void
        const hookDeferred = new Promise<void>((resolve) => {
            releaseHook = resolve
        })

        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `send-abort-sa-${++idSeq}`,
            now: () => 7000,
            run: async function* (req) {
                executedTurns += 1
                const reply = assistant(req.sessionId, `ran:${executedTurns}`)
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield {
                    type: 'assistant-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entry: reply,
                }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: [...req.entries, req.userEntry, reply],
                }
            },
        })

        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        const basePrepared = preparedRun()
        host.configure({
            prepared: {
                ...basePrepared,
                generationSnapshot: {
                    hooks: [
                        {
                            event: 'SubagentStart',
                            async execute() {
                                notifyHookEntered()
                                await hookDeferred
                                return {}
                            },
                        },
                    ],
                },
            },
            codingTools: [readTool],
            models: [targetModel],
            getEntries: async () => {
                getEntriesCalls += 1
                return getEntriesDeferred
            },
            subagentsSettings: { enabled: true, concurrency: 5, maxPerSession: 5, maxDepth: 1 },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const ac = new AbortController()
        const spawnPromise = host.spawn('initial task', {
            name: 'AbortSendWorker',
            modelId: targetModel.id,
            signal: ac.signal,
        })
        await hookEntered
        const agentId = host.resolveAgent('AbortSendWorker')!.id

        // Send a follow-up while SubagentStart hook is pending (with slow getEntries configured)
        const sendPromise = host.sendMessage(agentId, 'follow-up before abort')

        // Abort initial spawn BEFORE releasing getEntries or hook
        ac.abort()
        const spawnRes = await spawnPromise
        expect(spawnRes.isError).toBe(true)
        expect(host.resolveAgent(agentId)?.status).toBe('aborted')

        // Release deferred getEntries & stale hook — sub-agent MUST remain aborted and never execute
        releaseGetEntries()
        releaseHook()
        const sendRes = await sendPromise
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(sendRes.isError).toBeFalsy()
        expect(getEntriesCalls).toBe(0)
        expect(executedTurns).toBe(0)
        expect(host.resolveAgent(agentId)?.status).toBe('aborted')
    })

    it('preserves original queued task prompt on same-toolCallId replay after send_message while queued and stop()', async () => {
        const storedEntries = new Map<string, any[]>()
        const executedByAgent: Array<{ agentId: string; prompt: string; entryPrompts: string[] }> = []
        let releaseSlotA!: () => void
        const holdSlotA = new Promise<void>((resolve) => {
            releaseSlotA = resolve
        })
        let notifyAStarted!: () => void
        const aStarted = new Promise<void>((resolve) => {
            notifyAStarted = resolve
        })

        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `queued-replay-${++idSeq}`,
            now: () => 8000,
            run: async function* (req) {
                const txt = req.userEntry.content.find((b) => b.type === 'text')
                const prompt = txt && txt.type === 'text' ? txt.text : ''
                const entryPrompts = req.entries
                    .filter((e) => e.kind === 'user')
                    .map((e) => {
                        const b = e.content.find((block) => block.type === 'text')
                        return b && b.type === 'text' ? b.text : ''
                    })
                executedByAgent.push({ agentId: req.agentId, prompt, entryPrompts })
                if (req.agentId === 'queued-replay-1') {
                    notifyAStarted()
                    await holdSlotA
                }
                const reply = assistant(req.sessionId, `done:${prompt}`)
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield {
                    type: 'assistant-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entry: reply,
                }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: [...req.entries, req.userEntry, reply],
                }
            },
        })
        host.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: (entry) => {
                const list = storedEntries.get(entry.sessionId) ?? []
                if (!list.some((item) => item.id === entry.id)) {
                    list.push(entry)
                    storedEntries.set(entry.sessionId, list)
                }
            },
        })

        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [targetModel],
            getEntries: async (sid: string) => storedEntries.get(sid) ?? [],
            subagentsSettings: { enabled: true, concurrency: 1, maxPerSession: 1, maxDepth: 1 },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        // 1. Occupy the single slot with A
        const spawnA = host.spawn('task A', { name: 'WorkerA', modelId: targetModel.id })
        await aStarted

        // 2. Spawn B while slot is full -> B is queued
        const spawnB = host.spawn('original task B', {
            name: 'WorkerB',
            modelId: targetModel.id,
            toolCallId: 'tc-queued-B',
        })
        const bId = host.resolveAgent('WorkerB')!.id
        expect(host.resolveAgent(bId)?.status).toBe('queued')

        // 3. Send follow-up to B while queued, then stop B
        await host.sendMessage(bId, 'follow-up note while queued')
        host.stop(bId)
        const bStopped = await spawnB
        expect(bStopped.isError).toBe(true)

        // 4. Release slot A and replay B with same toolCallId
        releaseSlotA()
        await spawnA

        const replayB = await host.spawn('original task B', {
            name: 'WorkerB',
            modelId: targetModel.id,
            toolCallId: 'tc-queued-B',
        })
        expect(replayB.isError).toBeFalsy()
        const bExecutions = executedByAgent.filter((e) => e.agentId === bId)
        expect(bExecutions).toHaveLength(1)
        expect(bExecutions[0]?.prompt).toBe('original task B')
        expect(bExecutions[0]?.entryPrompts).toEqual(['original task B'])
    })

    it('includes current userEntry once in buildPromptContext.entries even when runtime.entries is empty', async () => {
        let capturedEntryIds: string[] = []
        let capturedPromptTexts: string[] = []
        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `probe-entry-${++idSeq}`,
            now: () => 8500,
            run: async function* (req) {
                const reply = assistant(req.sessionId, 'ok')
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield { type: 'assistant-end', runId: req.runId, sessionId: req.sessionId, entry: reply }
                yield { type: 'agent-end', runId: req.runId, sessionId: req.sessionId, entries: [...req.entries, req.userEntry, reply] }
            },
        })
        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        host.configure({
            prepared: {
                ...preparedRun(),
                systemPromptEnhancement: {
                    enabled: true,
                    alwaysEnhance: true,
                    multilingualEnabled: false,
                    allowedLanguages: ['en'],
                    modelId: 'builder-model',
                    appliedModelIds: [targetModel.id],
                },
            },
            codingTools: [readTool],
            models: [targetModel],
            resolveSubAgentEnhancedPrompt: async (req: any) => {
                const ctx = await req.buildPromptContext()
                capturedEntryIds = ctx.entries.map((e: any) => e.id)
                capturedPromptTexts = ctx.entries
                    .filter((e: any) => e.kind === 'user')
                    .map((e: any) => e.content.find((b: any) => b.type === 'text')?.text ?? '')
                return 'ENHANCED_WITH_USER_ENTRY'
            },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const res = await host.spawn('Task containing TRIGGER_TAG', { name: 'ProbeWorker', modelId: targetModel.id })
        expect(res.isError).toBeFalsy()
        expect(capturedPromptTexts).toEqual(['Task containing TRIGGER_TAG'])
        expect(new Set(capturedEntryIds).size).toBe(capturedEntryIds.length)
    })

    it('never executes subsequent unstarted SubagentStart hooks after stop() cancels the initial spawn', async () => {
        let notifyHook1Entered!: () => void
        const hook1Entered = new Promise<void>((resolve) => {
            notifyHook1Entered = resolve
        })
        let releaseHook1!: () => void
        const hook1Deferred = new Promise<void>((resolve) => {
            releaseHook1 = resolve
        })
        let hook1Calls = 0
        let secondHookExecutions = 0

        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `hook-chain-${++idSeq}`,
            now: () => 9000,
            run: async function* (req) {
                const reply = assistant(req.sessionId, 'ok')
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield { type: 'assistant-end', runId: req.runId, sessionId: req.sessionId, entry: reply }
                yield { type: 'agent-end', runId: req.runId, sessionId: req.sessionId, entries: [...req.entries, req.userEntry, reply] }
            },
        })
        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        host.configure({
            prepared: {
                ...preparedRun(),
                generationSnapshot: {
                    hooks: [
                        {
                            id: 'hook-1',
                            event: 'SubagentStart',
                            order: 10,
                            async execute() {
                                hook1Calls += 1
                                if (hook1Calls === 1) {
                                    notifyHook1Entered()
                                    await hook1Deferred
                                }
                                return { continue: true }
                            },
                        },
                        {
                            id: 'hook-2',
                            event: 'SubagentStart',
                            order: 20,
                            async execute() {
                                secondHookExecutions += 1
                                return { continue: true }
                            },
                        },
                    ],
                },
            },
            codingTools: [readTool],
            models: [targetModel],
            subagentsSettings: { enabled: true, concurrency: 5, maxPerSession: 5, maxDepth: 1 },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const spawn1 = host.spawn('chained task', {
            name: 'ChainWorker',
            modelId: targetModel.id,
            toolCallId: 'tc-two-hooks',
        })
        await hook1Entered
        const agentId = host.resolveAgent('ChainWorker')!.id

        host.stop(agentId)
        const replay = host.spawn('chained task', {
            name: 'ChainWorker',
            modelId: targetModel.id,
            toolCallId: 'tc-two-hooks',
        })

        // Wait for the valid un-aborted replay to finish its own SubagentStart chain (1 execution of hook-2)
        const replayRes = await replay
        const countAfterReplay = secondHookExecutions
        expect(countAfterReplay).toBe(1)

        // Release cancelled spawn1's hook-1 AFTER stop() — spawn1 MUST NOT proceed to hook-2
        releaseHook1()
        const origRes = await spawn1
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(origRes.isError).toBe(true)
        expect(replayRes.isError).toBeFalsy()
        expect(secondHookExecutions).toBe(countAfterReplay)
    })

    it('invokes SubagentStop hook exactly once with reason aborted when running sub-agent is aborted via external AbortSignal (alwaysEnhance off)', async () => {
        let notifyRunEntered!: () => void
        const runEntered = new Promise<void>((resolve) => {
            notifyRunEntered = resolve
        })
        const stopReasons: string[] = []

        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `stop-hook-${++idSeq}`,
            now: () => 9500,
            run: async function* (req) {
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                notifyRunEntered()
                await new Promise<void>((resolve) => {
                    if (req.signal.aborted) {
                        resolve()
                        return
                    }
                    req.signal.addEventListener('abort', () => resolve(), { once: true })
                })
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    aborted: true,
                }
            },
        })
        const targetModel: ModelCatalogEntry = { ...model, id: 'target-model' }
        host.configure({
            prepared: {
                ...preparedRun(),
                generationSnapshot: {
                    hooks: [
                        {
                            id: 'stop-recorder',
                            event: 'SubagentStop',
                            order: 10,
                            failureMode: 'open',
                            async execute(input: any) {
                                stopReasons.push(String(input.payload?.reason ?? ''))
                                return { continue: true }
                            },
                        },
                    ],
                },
            },
            codingTools: [readTool],
            models: [targetModel],
            subagentsSettings: { enabled: true, concurrency: 5, maxPerSession: 5, maxDepth: 1 },
        } as any, 'session-main')
        host.setParentContext({ sessionId: 'session-main', runId: 'run-main' })

        const ac = new AbortController()
        const spawnPromise = host.spawn('long running task', {
            name: 'AbortStopHookWorker',
            modelId: targetModel.id,
            signal: ac.signal,
        })
        await runEntered
        ac.abort()
        await spawnPromise

        expect(stopReasons).toEqual(['aborted'])
    })

    it('deduplicates interrupted duplicate sendMessage replay and trims dangling unfinished assistant entries', async () => {
        const requests: SubAgentRunRequest[] = []
        const emittedUsers: UserEntry[] = []
        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `dedup-${++idSeq}`,
            now: () => 5000,
            run: async function* (req) {
                requests.push(req)
                const doneReply: AssistantEntry = {
                    id: `a-resumed-${requests.length}`,
                    sessionId: req.sessionId,
                    createdAt: 5001,
                    completedAt: 5050,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Recovered reply' }],
                    status: 'done',
                    stopReason: 'stop',
                }
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield { type: 'assistant-end', runId: req.runId, sessionId: req.sessionId, entry: doneReply }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: [...req.entries, doneReply],
                }
            },
        })

        const existingUser: UserEntry = {
            id: 'u-interrupted',
            sessionId: 'ag-interrupted',
            createdAt: 1000,
            kind: 'user',
            content: [{ type: 'text', text: 'Fix the failing build' }],
        }
        const danglingAssistant: AssistantEntry = {
            id: 'a-dangling-aborted',
            sessionId: 'ag-interrupted',
            createdAt: 1100,
            kind: 'assistant',
            content: [
                {
                    type: 'toolCall',
                    id: 'call_partial',
                    name: 'read',
                    arguments: { path: 'src/app.ts' },
                },
            ],
            status: 'aborted',
            stopReason: 'aborted',
        }

        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
            getEntries: async () => [existingUser, danglingAssistant],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.hydrate([
            {
                id: 'ag-interrupted',
                name: 'Worker',
                color: '#9b7dff',
                icon: 'sparkle',
                parentSessionId: 'parent',
                sessionId: 'ag-interrupted',
                modelId: model.id,
                status: 'aborted',
                createdAt: 900,
                updatedAt: 1200,
                completedAt: 1200,
            },
        ])
        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => {
                emittedUsers.push(entry)
            },
        })

        const result = await host.sendMessage('ag-interrupted', 'Fix the failing build')
        expect(result.isError).toBe(false)
        expect(emittedUsers).toHaveLength(0)
        expect(requests).toHaveLength(1)
        expect(requests[0]!.userEntry.id).toBe('u-interrupted')
        // Dangling aborted assistant with unfulfilled tool call must be trimmed cleanly.
        expect(requests[0]!.entries.map((e) => e.id)).toEqual(['u-interrupted'])
    })

    it('deduplicates interrupted replay when trailing assistant is done/stop without usage and has dangling tool calls, or when no assistant exists yet', async () => {
        const requests: SubAgentRunRequest[] = []
        const emittedUsers: UserEntry[] = []
        let idSeq = 0
        let persistedEntries: any[] = []

        const host = new SubAgentHost({
            generateId: () => `dedup-case-${++idSeq}`,
            now: () => 8000,
            run: async function* (req) {
                requests.push(req)
                const doneReply: AssistantEntry = {
                    id: `a-ok-${requests.length}`,
                    sessionId: req.sessionId,
                    createdAt: 8001,
                    completedAt: 8020,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Completed cleanly' }],
                    status: 'done',
                    stopReason: 'stop',
                }
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield { type: 'assistant-end', runId: req.runId, sessionId: req.sessionId, entry: doneReply }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: [...req.entries, doneReply],
                }
            },
        })

        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
            getEntries: async () => [...persistedEntries],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => emittedUsers.push(entry),
        })

        // Case A: finalized done/stop assistant with usage === undefined and dangling toolCall
        persistedEntries = [
            {
                id: 'u-dangling-stop',
                sessionId: 'ag-stop-dangling',
                createdAt: 1000,
                kind: 'user',
                content: [{ type: 'text', text: 'Inspect files' }],
            },
            {
                id: 'a-stop-dangling',
                sessionId: 'ag-stop-dangling',
                createdAt: 1100,
                kind: 'assistant',
                content: [
                    { type: 'toolCall', id: 'call_dangling', name: 'read', arguments: {} },
                ],
                status: 'done',
                stopReason: 'stop',
            },
        ]
        host.hydrate([
            {
                id: 'ag-stop-dangling',
                name: 'Inspector',
                color: '#9b7dff',
                icon: 'sparkle',
                parentSessionId: 'parent',
                sessionId: 'ag-stop-dangling',
                modelId: model.id,
                status: 'completed',
                createdAt: 900,
                updatedAt: 1200,
                completedAt: 1200,
            },
            {
                id: 'ag-empty-after-user',
                name: 'Starter',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'ag-empty-after-user',
                modelId: model.id,
                status: 'aborted',
                createdAt: 900,
                updatedAt: 1200,
                completedAt: 1200,
            },
            {
                id: 'ag-pending-tooluse',
                name: 'ToolRunner',
                color: '#f778ba',
                icon: 'flower',
                parentSessionId: 'parent',
                sessionId: 'ag-pending-tooluse',
                modelId: model.id,
                status: 'aborted',
                createdAt: 900,
                updatedAt: 1200,
                completedAt: 1200,
            },
        ])

        await host.sendMessage('ag-stop-dangling', 'Inspect files')
        expect(emittedUsers).toHaveLength(0)
        expect(requests[0]!.userEntry.id).toBe('u-dangling-stop')
        expect(requests[0]!.entries.map((e) => e.id)).toEqual(['u-dangling-stop'])

        // Case B: empty after matching trailing user entry
        persistedEntries = [
            {
                id: 'u-only',
                sessionId: 'ag-empty-after-user',
                createdAt: 2000,
                kind: 'user',
                content: [{ type: 'text', text: 'Run checks' }],
            },
        ]
        await host.sendMessage('ag-empty-after-user', 'Run checks')
        expect(emittedUsers).toHaveLength(0)
        expect(requests[1]!.userEntry.id).toBe('u-only')
        expect(requests[1]!.entries.map((e) => e.id)).toEqual(['u-only'])

        // Case C: valid completed done/toolUse assistant awaiting pending tool execution is preserved
        persistedEntries = [
            {
                id: 'u-tooluse',
                sessionId: 'ag-pending-tooluse',
                createdAt: 3000,
                kind: 'user',
                content: [{ type: 'text', text: 'Read README' }],
            },
            {
                id: 'a-tooluse',
                sessionId: 'ag-pending-tooluse',
                createdAt: 3100,
                completedAt: 3200,
                kind: 'assistant',
                content: [
                    { type: 'toolCall', id: 'call_readme', name: 'read', arguments: { path: 'README.md' } },
                ],
                status: 'done',
                stopReason: 'toolUse',
            },
        ]
        await host.sendMessage('ag-pending-tooluse', 'Read README')
        expect(emittedUsers).toHaveLength(0)
        expect(requests[2]!.userEntry.id).toBe('u-tooluse')
        expect(requests[2]!.entries.map((e) => e.id)).toEqual(['u-tooluse', 'a-tooluse'])
    })

    it('appends a brand-new user entry when re-sending the exact same text after a cleanly completed turn', async () => {
        const requests: SubAgentRunRequest[] = []
        const emittedUsers: UserEntry[] = []
        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `repeat-${++idSeq}`,
            now: () => 2000 + idSeq * 10,
            run: async function* (req) {
                requests.push(req)
                const reply: AssistantEntry = {
                    id: `a-${requests.length}`,
                    sessionId: req.sessionId,
                    createdAt: 2000 + requests.length * 100,
                    completedAt: 2050 + requests.length * 100,
                    kind: 'assistant',
                    content: [{ type: 'text', text: `Reply ${requests.length}` }],
                    status: 'done',
                    stopReason: 'stop',
                }
                const nextEntries = req.entries.some((e) => e.id === req.userEntry.id)
                    ? [...req.entries, reply]
                    : [...req.entries, req.userEntry, reply]
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield { type: 'assistant-end', runId: req.runId, sessionId: req.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: nextEntries,
                }
            },
        })

        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => emittedUsers.push(entry),
        })

        await host.spawn('start work', { name: 'Stepper' })
        const agentId = host.list('parent')[0]!.id

        await host.sendMessage(agentId, 'continue')
        await host.sendMessage(agentId, 'continue')

        // 1 spawn prompt + 2 legitimate repeated "continue" follow-ups = 3 distinct user entries.
        expect(emittedUsers).toHaveLength(3)
        expect(new Set(emittedUsers.map((u) => u.id)).size).toBe(3)
        expect(requests).toHaveLength(3)
        expect(requests[1]!.userEntry.id).not.toBe(requests[2]!.userEntry.id)
        const runtime = (host as any).runtimes.get(agentId)
        const userEntries = runtime.entries.filter((e: any) => e.kind === 'user')
        expect(userEntries).toHaveLength(3)
    })

    it('locks distinct per-step completedAt on each assistant entry in a multi-step turn without overwriting in finalizeRuntimeEntries', async () => {
        let clock = 10_000
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `multi-step-${++n}`
            })(),
            now: () => clock,
            run: async function* (request) {
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }

                // Step 1 finishes at t=12_000 without pre-set completedAt (SubAgentHost stamps it)
                clock = 12_000
                const step1: AssistantEntry = {
                    id: 'a-step-1',
                    sessionId: request.sessionId,
                    createdAt: 10_000,
                    kind: 'assistant',
                    content: [
                        { type: 'toolCall', id: 'call_1', name: 'read', arguments: {} },
                    ],
                    status: 'done',
                    stopReason: 'toolUse',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: step1 }

                // Tool executes until t=25_000, Step 2 finishes at t=30_000 with explicit completedAt
                clock = 30_000
                const step2: AssistantEntry = {
                    id: 'a-step-2',
                    sessionId: request.sessionId,
                    createdAt: 25_000,
                    completedAt: 30_000,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Final multi-step answer' }],
                    status: 'done',
                    stopReason: 'stop',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: step2 }

                // Turn ends later at t=50_000; agent-end carries step1 (without completedAt) and step2
                clock = 50_000
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [
                        request.userEntry,
                        step1,
                        {
                            id: 'tr-1',
                            sessionId: request.sessionId,
                            createdAt: 25_000,
                            kind: 'toolResult',
                            toolCallId: 'call_1',
                            toolName: 'read',
                            content: [{ type: 'text', text: 'file contents' }],
                            isError: false,
                            durationMs: 13_000,
                        },
                        step2,
                    ],
                }
                // Advance clock further before finalizeRuntimeEntries runs at turn completion
                clock = 90_000
            },
        })

        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })

        await host.spawn('Do multi-step work', { name: 'MultiStepper' })
        const agentId = host.list('parent')[0]!.id
        const runtime = (host as any).runtimes.get(agentId)
        const assistants = runtime.entries.filter(
            (entry: any): entry is AssistantEntry => entry.kind === 'assistant',
        )

        expect(assistants).toHaveLength(2)
        expect(assistants[0]!.id).toBe('a-step-1')
        expect(assistants[0]!.completedAt).toBe(12_000)
        expect(assistants[1]!.id).toBe('a-step-2')
        expect(assistants[1]!.completedAt).toBe(30_000)
        // Neither completed assistant was overwritten with the turn-end timestamp (90_000).
        expect(host.get(agentId)?.completedAt).toBe(90_000)
    })

    it('resumes only missing tool calls from a partially completed parallel batch when replaying an interrupted subagent', async () => {
        const executed: string[] = []
        const toolA: AgentTool = {
            name: 'tool_a',
            label: 'tool_a',
            description: 'Tool A',
            parameters: { type: 'object', properties: {} },
            validate: (input) => (input ?? {}) as Record<string, unknown>,
            execute: async () => {
                executed.push('tool_a')
                return { content: [{ type: 'text', text: 'fresh A' }] }
            },
        }
        const toolB: AgentTool = {
            name: 'tool_b',
            label: 'tool_b',
            description: 'Tool B',
            parameters: { type: 'object', properties: {} },
            validate: (input) => (input ?? {}) as Record<string, unknown>,
            execute: async () => {
                executed.push('tool_b')
                return { content: [{ type: 'text', text: 'fresh B' }] }
            },
        }

        const providerCallEntries: ConversationEntry[][] = []
        const fakeClient: ProtocolClient = {
            stream: (input) => ({
                async *[Symbol.asyncIterator]() {
                    providerCallEntries.push(input.entries.slice())
                    const finalEntry: AssistantEntry = {
                        id: `a-next-${providerCallEntries.length}`,
                        sessionId: input.entries[0]?.sessionId ?? 'ag-partial',
                        createdAt: 5_000,
                        completedAt: 5_100,
                        kind: 'assistant',
                        model: input.model.id,
                        content: [{ type: 'text', text: 'Resumed and completed' }],
                        status: 'done',
                        stopReason: 'stop',
                    }
                    yield { type: 'done', reason: 'stop', message: finalEntry }
                },
            }),
        }

        let persistedEntries: ConversationEntry[] = []
        const emittedUsers: UserEntry[] = []
        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `partial-resume-${++n}`
            })(),
            now: () => 5_000,
            run: (req) => {
                const loop = new AgentLoop({ client: fakeClient, now: () => 5_000 })
                return loop.run({
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: req.entries,
                    userEntry: req.userEntry,
                    model: req.model,
                    systemPrompt: req.systemPrompt,
                    tools: req.tools,
                    signal: req.signal,
                })
            },
        })

        host.configure({
            prepared: preparedRun(),
            codingTools: [toolA, toolB],
            models: [model],
            getEntries: async () => [...persistedEntries],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => emittedUsers.push(entry),
        })

        host.hydrate([
            {
                id: 'ag-partial',
                name: 'PartialRunner',
                color: '#9b7dff',
                icon: 'sparkle',
                parentSessionId: 'parent',
                sessionId: 'ag-partial',
                modelId: model.id,
                status: 'aborted',
                createdAt: 900,
                updatedAt: 2_000,
                completedAt: 2_000,
            },
            {
                id: 'ag-fulfilled',
                name: 'FulfilledRunner',
                color: '#3dd68c',
                icon: 'atom',
                parentSessionId: 'parent',
                sessionId: 'ag-fulfilled',
                modelId: model.id,
                status: 'aborted',
                createdAt: 900,
                updatedAt: 2_000,
                completedAt: 2_000,
            },
        ])

        // Partial batch: user -> assistant(A, B) -> toolResult(A)
        persistedEntries = [
            {
                id: 'u-partial',
                sessionId: 'ag-partial',
                createdAt: 1_000,
                kind: 'user',
                content: [{ type: 'text', text: 'Run A and B' }],
            },
            {
                id: 'a-partial',
                sessionId: 'ag-partial',
                createdAt: 1_100,
                completedAt: 1_200,
                kind: 'assistant',
                content: [
                    { type: 'toolCall', id: 'call_a', name: 'tool_a', arguments: {} },
                    { type: 'toolCall', id: 'call_b', name: 'tool_b', arguments: {} },
                ],
                status: 'done',
                stopReason: 'toolUse',
            },
            {
                id: 'tr-a',
                sessionId: 'ag-partial',
                createdAt: 1_500,
                kind: 'toolResult',
                toolCallId: 'call_a',
                toolName: 'tool_a',
                content: [{ type: 'text', text: 'saved A' }],
                isError: false,
            },
        ]

        await host.sendMessage('ag-partial', 'Run A and B')
        expect(emittedUsers).toHaveLength(0)
        expect(executed).toEqual(['tool_b'])
        expect(providerCallEntries).toHaveLength(1)
        expect(providerCallEntries[0]!.map((e) => e.kind)).toEqual([
            'user',
            'assistant',
            'toolResult',
            'toolResult',
        ])

        // Fully fulfilled batch: user -> assistant(A, B) -> toolResult(A), toolResult(B)
        executed.length = 0
        persistedEntries = [
            ...persistedEntries.map((e) => ({ ...e, sessionId: 'ag-fulfilled' })),
            {
                id: 'tr-b',
                sessionId: 'ag-fulfilled',
                createdAt: 1_600,
                kind: 'toolResult',
                toolCallId: 'call_b',
                toolName: 'tool_b',
                content: [{ type: 'text', text: 'saved B' }],
                isError: false,
            },
        ]

        await host.sendMessage('ag-fulfilled', 'Run A and B')
        expect(emittedUsers).toHaveLength(0)
        expect(executed).toEqual([])
        expect(providerCallEntries).toHaveLength(2)
        expect(providerCallEntries[1]!.map((e) => e.kind)).toEqual([
            'user',
            'assistant',
            'toolResult',
            'toolResult',
        ])
    })

    it('deduplicates an interrupted user entry augmented with UserPromptSubmit hook context while still appending genuinely different prompts', async () => {
        const hookAugmentedUser: UserEntry = {
            id: 'u-hooked',
            sessionId: 'ag-hooked',
            createdAt: 1_000,
            kind: 'user',
            content: [
                { type: 'text', text: 'Audit auth middleware' },
                {
                    type: 'text',
                    text: `${USER_PROMPT_HOOK_CONTEXT_PREFIX}Project uses strict TypeScript and pnpm`,
                },
            ],
        }
        const interruptedEntries: ConversationEntry[] = [
            hookAugmentedUser,
            {
                id: 'a-aborted',
                sessionId: 'ag-hooked',
                createdAt: 1_100,
                kind: 'assistant',
                content: [],
                status: 'aborted',
                stopReason: 'aborted',
            },
        ]

        // Direct replay helper checks: exact original prompt matches; different prompt does not.
        const matched = resolveInterruptedUserReplay(
            interruptedEntries,
            'Audit auth middleware',
        )
        expect(matched).not.toBeNull()
        expect(matched?.userEntry.id).toBe('u-hooked')
        expect(matched?.cleanedEntries.map((e) => e.id)).toEqual(['u-hooked'])

        expect(
            resolveInterruptedUserReplay(interruptedEntries, 'Audit billing service'),
        ).toBeNull()

        // End-to-end via SubAgentHost.sendMessage:
        const requests: SubAgentRunRequest[] = []
        const emittedUsers: UserEntry[] = []
        let idSeq = 0
        const host = new SubAgentHost({
            generateId: () => `hook-replay-${++idSeq}`,
            now: () => 4_000 + idSeq * 10,
            run: async function* (req) {
                requests.push(req)
                const reply: AssistantEntry = {
                    id: `a-done-${requests.length}`,
                    sessionId: req.sessionId,
                    createdAt: 4_100,
                    completedAt: 4_200,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Audit finished' }],
                    status: 'done',
                    stopReason: 'stop',
                }
                const nextEntries = req.entries.some((e) => e.id === req.userEntry.id)
                    ? [...req.entries, reply]
                    : [...req.entries, req.userEntry, reply]
                yield { type: 'agent-start', runId: req.runId, sessionId: req.sessionId }
                yield { type: 'assistant-end', runId: req.runId, sessionId: req.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: req.runId,
                    sessionId: req.sessionId,
                    entries: nextEntries,
                }
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
            getEntries: async () => [...interruptedEntries],
        })
        host.setParentContext({ sessionId: 'parent', runId: 'run-1' })
        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => emittedUsers.push(entry),
        })
        host.hydrate([
            {
                id: 'ag-hooked',
                name: 'HookedAgent',
                color: '#9b7dff',
                icon: 'sparkle',
                parentSessionId: 'parent',
                sessionId: 'ag-hooked',
                modelId: model.id,
                status: 'aborted',
                createdAt: 900,
                updatedAt: 1_200,
                completedAt: 1_200,
            },
            {
                id: 'ag-hooked-diff',
                name: 'HookedDiffAgent',
                color: '#f778ba',
                icon: 'flower',
                parentSessionId: 'parent',
                sessionId: 'ag-hooked-diff',
                modelId: model.id,
                status: 'aborted',
                createdAt: 900,
                updatedAt: 1_200,
                completedAt: 1_200,
            },
        ])

        // Re-sending the exact original prompt deduplicates and does not emit a duplicate user entry.
        await host.sendMessage('ag-hooked', 'Audit auth middleware')
        expect(emittedUsers).toHaveLength(0)
        expect(requests[0]!.userEntry.id).toBe('u-hooked')
        expect(requests[0]!.entries.map((e) => e.id)).toEqual(['u-hooked'])

        // Sending a genuinely different prompt does not deduplicate and emits a new user entry.
        await host.sendMessage('ag-hooked-diff', 'Audit billing service')
        expect(emittedUsers).toHaveLength(1)
        expect(requests[1]!.userEntry.id).not.toBe('u-hooked')
    })

    it('runs async subagents in background, survives parent turn completion, retains snapshots, promotes origin on user follow-up, and emits settled callbacks', async () => {
        const settledEvents: Array<{
            agentId: string
            parentSessionId: string
            status: string
            triggerOrigin: string
            resultText: string
            contextMetrics: { contextTokens: number | null; maxContextTokens: number | null }
        }> = []
        let resolveFirstRun!: () => void
        let resolveSecondRun!: () => void
        const firstRunGate = new Promise<void>((resolve) => {
            resolveFirstRun = resolve
        })
        const secondRunGate = new Promise<void>((resolve) => {
            resolveSecondRun = resolve
        })
        let runCall = 0
        const retainSnapshot = vi.fn()
        const releaseSnapshot = vi.fn()
        const fakeSnapshot = { id: 'snap-1' } as any

        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => `async-id-${++n}`
            })(),
            now: () => 500,
            run: async function* (request) {
                runCall += 1
                const currentCall = runCall
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                await (currentCall === 1 ? firstRunGate : secondRunGate)
                const reply: AssistantEntry = {
                    id: `a-async-${currentCall}`,
                    sessionId: request.sessionId,
                    createdAt: 501 + currentCall,
                    kind: 'assistant',
                    content: [{ type: 'text', text: currentCall === 1 ? 'background check done' : 'user follow-up done' }],
                    stopReason: 'stop',
                    status: 'done',
                    usage: {
                        input: 10_000,
                        output: 2_000,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 12_000,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })

        host.configure({
            prepared: { ...preparedRun(), generationSnapshot: fakeSnapshot },
            codingTools: [readTool],
            models: [model],
            executionMode: 'async',
            retainSnapshot,
            releaseSnapshot,
        })
        host.subscribe({
            onStateChange: () => {},
            onAsyncAgentSettled: (event) => {
                settledEvents.push({
                    agentId: event.agentId,
                    parentSessionId: event.parentSessionId,
                    status: event.status,
                    triggerOrigin: event.triggerOrigin,
                    resultText: event.resultText,
                    contextMetrics: {
                        contextTokens: event.contextMetrics.contextTokens,
                        maxContextTokens: event.contextMetrics.maxContextTokens,
                    },
                })
            },
        })

        // 1. Spawn during an internal (background wakeup) parent turn -> returns immediately without blocking!
        host.setParentContext({ sessionId: 'bot-parent', runId: 'run-bg-1', turnVisibility: 'internal' })
        const spawnRes = await host.spawn('check staging alerts', { name: 'Watcher', modelId: model.id })
        expect(spawnRes.isError).toBeFalsy()
        expect(spawnRes.content[0]).toEqual({
            type: 'text',
            text: expect.stringContaining('status=running'),
        })
        expect(host.isLive('async-id-1')).toBe(true)
        expect(host.hasLiveForParent('bot-parent')).toBe(true)
        expect(host.list().find((a) => a.id === 'async-id-1')?.executionMode).toBe('async')
        expect(host.list().find((a) => a.id === 'async-id-1')?.triggerOrigin).toBe('internal')
        expect(retainSnapshot).toHaveBeenCalledTimes(1)

        // Parent turn ends immediately while background subagent continues running
        host.clearParentContext('bot-parent')
        expect(host.isLive('async-id-1')).toBe(true)

        // Finish background subagent -> emits settled event with triggerOrigin='internal' and releases snapshot
        resolveFirstRun()
        await new Promise((r) => setTimeout(r, 20))
        expect(host.isLive('async-id-1')).toBe(false)
        expect(releaseSnapshot).toHaveBeenCalledTimes(1)
        expect(settledEvents).toHaveLength(1)
        expect(settledEvents[0]).toMatchObject({
            agentId: 'async-id-1',
            parentSessionId: 'bot-parent',
            status: 'completed',
            triggerOrigin: 'internal',
            resultText: 'background check done',
            contextMetrics: {
                contextTokens: 12_000,
                maxContextTokens: model.contextWindow,
            },
        })

        // 2. Follow-up sendMessage from a visible user turn promotes triggerOrigin 'internal' -> 'user' and returns immediately
        host.setParentContext({ sessionId: 'bot-parent', runId: 'run-user-2', turnVisibility: 'visible' })
        const followUpRes = await host.sendMessage('async-id-1', 'also summarize error trends')
        expect(followUpRes.isError).toBeFalsy()
        expect(followUpRes.content[0]).toEqual({
            type: 'text',
            text: expect.stringContaining('status=running'),
        })
        expect(host.isLive('async-id-1')).toBe(true)
        expect(host.list().find((a) => a.id === 'async-id-1')?.triggerOrigin).toBe('user')

        resolveSecondRun()
        await new Promise((r) => setTimeout(r, 20))
        expect(settledEvents).toHaveLength(2)
        expect(settledEvents[1]).toMatchObject({
            agentId: 'async-id-1',
            status: 'completed',
            triggerOrigin: 'user',
            resultText: 'user follow-up done',
        })
    })

    it('aborts live async subagents via abortAllForParent without emitting settled callback', async () => {
        const onSettled = vi.fn()
        const host = new SubAgentHost({
            generateId: () => 'async-abort-1',
            now: () => 600,
            run: async function* (request) {
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                await new Promise<void>((_, reject) => {
                    request.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
                })
            },
        })
        host.configure({
            prepared: preparedRun(),
            codingTools: [readTool],
            models: [model],
            executionMode: 'async',
        })
        host.subscribe({
            onStateChange: () => {},
            onAsyncAgentSettled: onSettled,
        })
        host.setParentContext({ sessionId: 'bot-abort-parent', runId: 'r-1', turnVisibility: 'visible' })

        await host.spawn('long job', { name: 'LongJob', modelId: model.id })
        expect(host.isLive('async-abort-1')).toBe(true)

        host.abortAllForParent('bot-abort-parent')
        await new Promise((r) => setTimeout(r, 20))
        expect(host.isLive('async-abort-1')).toBe(false)
        expect(host.list().find((a) => a.id === 'async-abort-1')?.status).toBe('aborted')
        expect(onSettled).not.toHaveBeenCalled()
    })

    it('fails closed when another session overwrote global config, and honors explicit config override on resumeSubAgent', async () => {
        const receivedCwds: Array<string | null> = []
        const host = new SubAgentHost({
            generateId: () => 'iso-id-1',
            now: () => 700,
            run: async function* (request) {
                receivedCwds.push(request.prepared.projectCwd ?? null)
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const reply: AssistantEntry = {
                    id: 'a-iso-1',
                    sessionId: request.sessionId,
                    createdAt: 701,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'isolated ok' }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })

        host.hydrate([
            {
                id: 'ag-session-a',
                name: 'WorkerA',
                color: '#58a6ff',
                icon: 'flower',
                parentSessionId: 'session-A',
                sessionId: 'ag-session-a',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                createdAt: 100,
                updatedAt: 100,
            },
        ])

        // Session B configures the host — session A has NOT been configured
        host.configure(
            {
                prepared: { ...preparedRun(), projectCwd: '/workspace/session-B' },
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
            },
            'session-B',
        )

        const blockedResume = await host.resumeSubAgent('ag-session-a', {
            entries: [
                {
                    id: 'u-a',
                    sessionId: 'ag-session-a',
                    createdAt: 101,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Work in session A' }],
                },
            ],
            background: true,
        })
        expect(blockedResume.isError).toBe(true)
        expect(receivedCwds).toHaveLength(0)

        // Passing explicit session-A config succeeds and runs in session-A's working directory
        const okResume = await host.resumeSubAgent('ag-session-a', {
            entries: [
                {
                    id: 'u-a',
                    sessionId: 'ag-session-a',
                    createdAt: 101,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Work in session A' }],
                },
            ],
            background: true,
            config: {
                prepared: { ...preparedRun(), projectCwd: '/workspace/session-A' },
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
            },
        })
        expect(okResume.isError).toBeFalsy()
        await new Promise((r) => setTimeout(r, 25))
        expect(receivedCwds).toEqual(['/workspace/session-A'])
    })

    it('isolates per-run snapshot pins across overlapping turns and reports error text without stale prior lastMessage', async () => {
        let activeLeases = 0
        const settledEvents: Array<{ status: string; resultText: string }> = []
        let turnNum = 0
        let releaseStopHook!: () => void
        const stopHookGate = new Promise<void>((resolve) => {
            releaseStopHook = resolve
        })
        let stopHookReached!: () => void
        const stopHookReachedPromise = new Promise<void>((resolve) => {
            stopHookReached = resolve
        })

        const host = new SubAgentHost({
            generateId: () => 'overlap-1',
            now: () => 800,
            run: async function* (request) {
                turnNum += 1
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                if (turnNum === 1) {
                    const reply: AssistantEntry = {
                        id: 'a-ov-1',
                        sessionId: request.sessionId,
                        createdAt: 801,
                        kind: 'assistant',
                        content: [{ type: 'text', text: 'turn 1 succeeded' }],
                        stopReason: 'stop',
                        status: 'done',
                    }
                    yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                    yield {
                        type: 'agent-end',
                        runId: request.runId,
                        sessionId: request.sessionId,
                        entries: [...request.entries, request.userEntry, reply],
                    }
                    return
                }
                throw new Error('Upstream rate limited on turn 2')
            },
        })

        host.configure(
            {
                prepared: {
                    ...preparedRun(),
                    generationSnapshot: {
                        hooks: [
                            {
                                id: 'slow-subagent-stop',
                                event: 'SubagentStop',
                                order: 1,
                                execute: async () => {
                                    stopHookReached()
                                    await stopHookGate
                                    return { continue: true }
                                },
                            },
                        ],
                    } as any,
                },
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                retainSnapshot: () => {
                    activeLeases += 1
                },
                releaseSnapshot: () => {
                    activeLeases -= 1
                },
            },
            'parent-ov',
        )
        host.subscribe({
            onStateChange: () => {},
            onAsyncAgentSettled: (ev) => {
                settledEvents.push({ status: ev.status, resultText: ev.resultText })
            },
        })
        host.setParentContext({ sessionId: 'parent-ov', runId: 'r-ov', turnVisibility: 'visible' })

        await host.spawn('first task', { name: 'OverlapWorker', modelId: model.id })
        // Wait until turn 1 has finished runUntilIdle and is blocked inside SubagentStop hook
        await stopHookReachedPromise
        expect(activeLeases).toBe(1)

        // Start turn 2 while turn 1 is still awaiting SubagentStop
        await host.sendMessage('overlap-1', 'second task that errors')
        // Turn 2 fails quickly, then release turn 1's SubagentStop hook
        await new Promise((r) => setTimeout(r, 25))
        releaseStopHook()
        await new Promise((r) => setTimeout(r, 25))

        // Both runs must have released their own snapshot leases cleanly back to 0
        expect(activeLeases).toBe(0)
        // Both settled callbacks emitted: turn 2 reported its actual error (not turn 1's stale lastMessage!)
        expect(settledEvents).toHaveLength(2)
        const errorEvent = settledEvents.find((e) => e.status === 'error')
        const completedEvent = settledEvents.find((e) => e.status === 'completed')
        expect(completedEvent?.resultText).toBe('turn 1 succeeded')
        expect(errorEvent?.resultText).toContain('Upstream rate limited on turn 2')
        expect(errorEvent?.resultText).not.toContain('turn 1 succeeded')
    })

    it('enforces concurrency slots and pre-getEntries abort cancellation on idle sendMessage and resumeSubAgent', async () => {
        let resolveGetEntries!: (entries: any[]) => void
        const getEntriesPromise = new Promise<any[]>((resolve) => {
            resolveGetEntries = resolve
        })
        const runSpy = vi.fn()
        let releaseBlocker!: () => void
        const blockerGate = new Promise<void>((resolve) => {
            releaseBlocker = resolve
        })

        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'slot-id-' + String(++n)
            })(),
            now: () => 900,
            run: async function* (request) {
                runSpy(request.sessionId)
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const promptText = request.userEntry.content
                    .map((b) => (b.type === 'text' ? b.text : ''))
                    .join('')
                if (promptText === 'occupy slot') {
                    await blockerGate
                }
                const reply: AssistantEntry = {
                    id: 'a-' + request.sessionId,
                    sessionId: request.sessionId,
                    createdAt: 901,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'done' }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })

        host.hydrate([
            {
                id: 'ag-cancel-during-load',
                name: 'CancelMe',
                color: '#58a6ff',
                icon: 'flower',
                parentSessionId: 'parent-slot',
                sessionId: 'ag-cancel-during-load',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                createdAt: 100,
                updatedAt: 100,
            },
            {
                id: 'ag-queued-resume',
                name: 'QueuedWorker',
                color: '#58a6ff',
                icon: 'flower',
                parentSessionId: 'parent-slot',
                sessionId: 'ag-queued-resume',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                createdAt: 101,
                updatedAt: 101,
            },
        ])

        host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 1, concurrency: 1, maxDepth: 1 },
                getEntries: async (sid) => {
                    if (sid === 'ag-cancel-during-load') {
                        return getEntriesPromise
                    }
                    return [
                        {
                            id: 'u-' + sid,
                            sessionId: sid,
                            createdAt: 102,
                            kind: 'user',
                            content: [{ type: 'text', text: 'resume prompt' }],
                        },
                    ]
                },
            },
            'parent-slot',
        )

        // 1. Abort while idle sendMessage is awaiting getEntries -> child never runs
        host.setParentContext({ sessionId: 'parent-slot', runId: 'r-slot', turnVisibility: 'visible' })
        await host.sendMessage('ag-cancel-during-load', 'follow up while loading')
        host.stop('ag-cancel-during-load')
        resolveGetEntries([])
        await new Promise((r) => setTimeout(r, 20))
        expect(runSpy).not.toHaveBeenCalledWith('ag-cancel-during-load')
        expect(host.list().find((a) => a.id === 'ag-cancel-during-load')?.status).toBe('aborted')

        // 2. Occupy the single concurrency slot with slot-id-1, then resume ag-queued-resume -> must queue until slot frees
        await host.spawn('occupy slot', { name: 'Blocker', modelId: model.id })
        const resumeQueuedRes = await host.resumeSubAgent('ag-queued-resume', { background: true })
        expect(resumeQueuedRes.content[0]).toEqual({
            type: 'text',
            text: expect.stringContaining('status=queued'),
        })
        await new Promise((r) => setTimeout(r, 20))
        expect(runSpy).not.toHaveBeenCalledWith('ag-queued-resume')

        releaseBlocker()
        await new Promise((r) => setTimeout(r, 30))
        expect(runSpy).toHaveBeenCalledWith('ag-queued-resume')
    })

    it('never loses slot wakeup when active holder finishes during queued sendMessage getEntries, and honors sync config when reusing historical async agent', async () => {
        let releaseBlocker!: () => void
        const blockerGate = new Promise<void>((resolve) => {
            releaseBlocker = resolve
        })
        let resolveSlowGetEntries!: (entries: any[]) => void
        const slowGetEntries = new Promise<any[]>((resolve) => {
            resolveSlowGetEntries = resolve
        })
        const executedPrompts: Array<{ sessionId: string; text: string }> = []
        const emittedUserEntries: UserEntry[] = []

        const host = new SubAgentHost({
            generateId: () => 'slot-holder-1',
            now: () => 1000,
            run: async function* (request) {
                const promptText = request.userEntry.content
                    .map((b) => (b.type === 'text' ? b.text : ''))
                    .join('')
                executedPrompts.push({ sessionId: request.sessionId, text: promptText })
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                if (request.sessionId === 'slot-holder-1') {
                    await blockerGate
                }
                const reply: AssistantEntry = {
                    id: 'a-' + request.sessionId + '-' + String(executedPrompts.length),
                    sessionId: request.sessionId,
                    createdAt: 1001,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'reply:' + promptText }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })

        host.hydrate([
            {
                id: 'ag-prev-async',
                name: 'PrevAsync',
                color: '#58a6ff',
                icon: 'flower',
                parentSessionId: 'parent-wake',
                sessionId: 'ag-prev-async',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                createdAt: 100,
                updatedAt: 100,
                completedAt: 150,
            },
        ])
        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => emittedUserEntries.push(entry),
        })

        host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 1, concurrency: 1, maxDepth: 1 },
                getEntries: async (sid) => {
                    if (sid === 'ag-prev-async') return slowGetEntries
                    return []
                },
            },
            'parent-wake',
        )

        host.setParentContext({ sessionId: 'parent-wake', runId: 'r-w', turnVisibility: 'visible' })
        // 1. Occupy the single slot
        await host.spawn('hold slot', { name: 'Holder', modelId: model.id })
        // 2. Dispatch idle async sendMessage while slot is occupied -> queues & persists pending UserEntry immediately
        const queuedRes = await host.sendMessage('ag-prev-async', 'run after holder')
        expect(queuedRes.content[0]).toEqual({
            type: 'text',
            text: expect.stringContaining('status=queued'),
        })
        expect(emittedUserEntries.some((e) => e.sessionId === 'ag-prev-async' && e.pendingStatus === 'queue')).toBe(true)

        // 3. Slot holder finishes BEFORE slowGetEntries resolves!
        releaseBlocker()
        await new Promise((r) => setTimeout(r, 20))
        // Now slowGetEntries resolves -> ag-prev-async MUST NOT deadlock and must execute promptly
        resolveSlowGetEntries([])
        await new Promise((r) => setTimeout(r, 30))
        expect(executedPrompts).toContainEqual({
            sessionId: 'ag-prev-async',
            text: 'run after holder',
        })
        expect(host.list().find((a) => a.id === 'ag-prev-async')?.status).toBe('completed')

        // 4. Now reconfigure session with sync mode (e.g., manually paused Bot) and reuse ag-prev-async -> must block and return answer synchronously!
        host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'sync',
            },
            'parent-wake',
        )
        const syncReuseRes = await host.sendMessage('ag-prev-async', 'sync question on paused bot')
        expect(syncReuseRes.isError).toBeFalsy()
        expect(syncReuseRes.content[0]).toEqual({
            type: 'text',
            text: expect.stringContaining('reply:sync question on paused bot'),
        })
    })

    it('isolates sendMessage and stop by parentSessionId, persists/cleans queued pendingStart inbox, cleans empty-prompt waiters, and reads live sync config during slow SubagentStop', async () => {
        let releaseBlocker!: () => void
        const blockerGate = new Promise<void>((resolve) => {
            releaseBlocker = resolve
        })
        let releaseStopHook!: () => void
        const stopHookGate = new Promise<void>((resolve) => {
            releaseStopHook = resolve
        })
        const emittedEntries: UserEntry[] = []
        const removedEntryIds: string[] = []
        let idCounter = 0

        const host = new SubAgentHost({
            generateId: () => 'iso-id-' + String(++idCounter),
            now: () => 2000,
            run: async function* (request) {
                const promptText = request.userEntry.content
                    .map((b) => (b.type === 'text' ? b.text : ''))
                    .join('')
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                if (promptText === 'hold-slot-iso') {
                    await blockerGate
                }
                const reply: AssistantEntry = {
                    id: 'a-' + request.runId,
                    sessionId: request.sessionId,
                    createdAt: 2001,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'ans:' + promptText }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })

        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => emittedEntries.push(entry),
            onUserEntryRemoved: (_sid, id) => removedEntryIds.push(id),
        })

        // 1. Cross-session isolation for sendMessage & stop (same agent name "Worker" in two sessions)
        host.hydrate([
            {
                id: 'worker-a',
                name: 'Worker',
                color: '#58a6ff',
                icon: 'flower',
                parentSessionId: 'sess-A',
                sessionId: 'worker-a',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                createdAt: 10,
                updatedAt: 10,
            },
            {
                id: 'worker-b',
                name: 'Worker',
                color: '#58a6ff',
                icon: 'flower',
                parentSessionId: 'sess-B',
                sessionId: 'worker-b',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                createdAt: 11,
                updatedAt: 11,
            },
            {
                id: 'empty-resume-agent',
                name: 'EmptyResume',
                color: '#58a6ff',
                icon: 'flower',
                parentSessionId: 'sess-A',
                sessionId: 'empty-resume-agent',
                modelId: model.id,
                status: 'queued',
                executionMode: 'async',
                createdAt: 12,
                updatedAt: 12,
            },
        ])

        const stopCrossRes = host.stop('worker-b', { parentSessionId: 'sess-A' })
        expect(stopCrossRes.isError).toBe(true)
        expect(host.list().find((a) => a.id === 'worker-b')?.status).toBe('running')

        const sendCrossRes = await host.sendMessage('worker-b', 'hijack', undefined, { parentSessionId: 'sess-A' })
        expect(sendCrossRes.isError).toBe(true)

        // 2. PendingStart inbox persistence + cleanup on stop, and empty-prompt waiter removal
        host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 1, concurrency: 1, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-A',
        )
        host.setParentContext({ sessionId: 'sess-A', runId: 'r-a', turnVisibility: 'visible' })
        await host.spawn('hold-slot-iso', { name: 'BlockerA', modelId: model.id, parentSessionId: 'sess-A' })

        // Spawn queued child, send follow-up while still in pendingStart -> persisted with pendingStatus='queue'
        const queuedSpawn = await host.spawn('queued task', { name: 'QueuedChild', modelId: model.id, parentSessionId: 'sess-A' })
        const queuedId = (queuedSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        await host.sendMessage(queuedId, 'queued follow up', undefined, { parentSessionId: 'sess-A' })
        const pendingInboxEntry = emittedEntries.find(
            (e) => e.sessionId === queuedId && e.pendingStatus === 'queue',
        )
        expect(pendingInboxEntry).toBeDefined()

        // Stopping queued child removes its pending inbox entry cleanly
        host.stop(queuedId, { parentSessionId: 'sess-A' })
        expect(removedEntryIds).toContain(pendingInboxEntry!.id)

        // Empty-prompt resume while slot is busy MUST exit as completed and remove its waiter
        await host.resumeSubAgent('empty-resume-agent', { background: true })
        await new Promise((r) => setTimeout(r, 20))
        expect(host.list().find((a) => a.id === 'empty-resume-agent')?.status).toBe('completed')

        // Releasing the slot must NOT flip empty-resume-agent back to running!
        releaseBlocker()
        await new Promise((r) => setTimeout(r, 30))
        expect(host.list().find((a) => a.id === 'empty-resume-agent')?.status).toBe('completed')

        // 3. Idle subagent whose previous turn is still awaiting a slow SubagentStop hook MUST use
        //    the current parent session's new sync config rather than the stale pinned async config.
        const slowStopHook = {
            id: 'test-slow-subagent-stop',
            event: 'SubagentStop' as const,
            order: 10,
            failureMode: 'open' as const,
            execute: async () => {
                await stopHookGate
                return { continue: true }
            },
        }
        const preparedWithHook: PreparedAgentRun = {
            ...preparedRun(),
            generationSnapshot: {
                generation: 1,
                hooks: [slowStopHook as any],
            } as any,
        }
        host.configure(
            {
                prepared: preparedWithHook,
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 3, concurrency: 3, maxDepth: 1 },
            },
            'sess-hook',
        )
        host.setParentContext({ sessionId: 'sess-hook', runId: 'r-h1', turnVisibility: 'visible' })
        const hookSpawn = await host.spawn('first async task', {
            name: 'HookWorker',
            modelId: model.id,
            parentSessionId: 'sess-hook',
        })
        const hookAgentId = (hookSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        // Wait until the subagent finishes its turn (status='completed'), while SubagentStop hook is still blocked!
        await new Promise((r) => setTimeout(r, 25))
        expect(host.list().find((a) => a.id === hookAgentId)?.status).toBe('completed')

        // Parent switches to sync mode (e.g., manually paused Bot) BEFORE SubagentStop finishes
        host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'sync',
                subagentsSettings: { enabled: true, maxPerSession: 3, concurrency: 3, maxDepth: 1 },
            },
            'sess-hook',
        )
        const syncAfterHook = await host.sendMessage(hookAgentId, 'paused bot sync follow-up', undefined, {
            parentSessionId: 'sess-hook',
        })
        expect(syncAfterHook.isError).toBeFalsy()
        expect((syncAfterHook.content[0] as { text: string }).text).toContain('ans:paused bot sync follow-up')

        releaseStopHook()
        await new Promise((r) => setTimeout(r, 15))
    })

    it('isolates slot waiters per start token on immediate same-agentId retry, records durable callback BEFORE SubagentStop hook, and cleans pending inbox on SubagentStart rejection', async () => {
        let releaseBlocker!: () => void
        const blockerGate = new Promise<void>((resolve) => {
            releaseBlocker = resolve
        })
        let resolveFirstGetEntries!: (entries: any[]) => void
        const firstGetEntries = new Promise<any[]>((resolve) => {
            resolveFirstGetEntries = resolve
        })
        let releaseStartHook!: () => void
        const startHookGate = new Promise<void>((resolve) => {
            releaseStartHook = resolve
        })
        let releaseStopHook!: () => void
        const stopHookGate = new Promise<void>((resolve) => {
            releaseStopHook = resolve
        })

        let getEntriesCalls = 0
        const executedPrompts: string[] = []
        const hookEvents: string[] = []
        const emittedEntries: UserEntry[] = []
        const removedEntryIds: string[] = []

        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'tok-id-' + String(++n)
            })(),
            now: () => 3000,
            run: async function* (request) {
                const promptText = request.userEntry.content
                    .map((b) => (b.type === 'text' ? b.text : ''))
                    .join('')
                executedPrompts.push(promptText)
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                if (promptText === 'hold-slot-token') {
                    await blockerGate
                }
                const reply: AssistantEntry = {
                    id: 'a-' + request.runId,
                    sessionId: request.sessionId,
                    createdAt: 3001,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'done:' + promptText }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })

        host.subscribe({
            onStateChange: () => {},
            onUserEntry: (e) => emittedEntries.push(e),
            onUserEntryRemoved: (_sid, id) => removedEntryIds.push(id),
            onAsyncAgentDurableRecord: (ev) => {
                hookEvents.push('durable:' + ev.agentName + ':' + Boolean(ev.deliveryId))
            },
            onAsyncAgentSettled: (ev) => hookEvents.push('settled:' + ev.agentName),
        })

        host.hydrate([
            {
                id: 'ag-retry-slot',
                name: 'RetryWorker',
                color: '#58a6ff',
                icon: 'flower',
                parentSessionId: 'sess-tok',
                sessionId: 'ag-retry-slot',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                createdAt: 100,
                updatedAt: 100,
            },
        ])

        host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 1, concurrency: 1, maxDepth: 1 },
                getEntries: async (sid) => {
                    if (sid === 'ag-retry-slot') {
                        getEntriesCalls += 1
                        if (getEntriesCalls === 1) return firstGetEntries
                    }
                    return []
                },
            },
            'sess-tok',
        )
        host.setParentContext({ sessionId: 'sess-tok', runId: 'r-tok', turnVisibility: 'visible' })

        // 1. Occupy slot, start attempt #1 (slow getEntries), stop it, IMMEDIATELY retry attempt #2 on same agentId
        await host.spawn('hold-slot-token', { name: 'SlotOwner', modelId: model.id, parentSessionId: 'sess-tok' })
        await host.sendMessage('ag-retry-slot', 'cancelled attempt 1', undefined, { parentSessionId: 'sess-tok' })
        host.stop('ag-retry-slot', { parentSessionId: 'sess-tok' })
        await host.sendMessage('ag-retry-slot', 'valid attempt 2', undefined, { parentSessionId: 'sess-tok' })

        // Now stale attempt #1's getEntries resolves -> MUST NOT delete attempt #2's slotWaiter!
        resolveFirstGetEntries([])
        await new Promise((r) => setTimeout(r, 20))

        // Release slot -> attempt #2 MUST wake up and run!
        releaseBlocker()
        await new Promise((r) => setTimeout(r, 40))
        expect(executedPrompts).toContain('valid attempt 2')
        expect(executedPrompts).not.toContain('cancelled attempt 1')

        // 2. SubagentStart rejection cleans pending inbox entries; SubagentStop fires durable record BEFORE hook
        const hooksPrepared: PreparedAgentRun = {
            ...preparedRun(),
            generationSnapshot: {
                generation: 1,
                hooks: [
                    {
                        id: 'block-start-hook',
                        event: 'SubagentStart',
                        order: 10,
                        failureMode: 'open',
                        execute: async (input: any) => {
                            if (input.payload?.name === 'BlockedByHook') {
                                await startHookGate
                                return { continue: false, stopReason: 'Blocked by policy' }
                            }
                            return { continue: true }
                        },
                    },
                    {
                        id: 'slow-stop-hook',
                        event: 'SubagentStop',
                        order: 10,
                        failureMode: 'open',
                        execute: async (input: any) => {
                            if (input.payload?.name === 'DurableCheck') {
                                hookEvents.push('stop-hook-entered')
                                await stopHookGate
                                hookEvents.push('stop-hook-exited')
                            }
                            return { continue: true }
                        },
                    },
                ],
            } as any,
        }
        host.configure(
            {
                prepared: hooksPrepared,
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 3, concurrency: 3, maxDepth: 1 },
            },
            'sess-hooks-2',
        )
        host.setParentContext({ sessionId: 'sess-hooks-2', runId: 'r-h2', turnVisibility: 'visible' })

        const blockedSpawn = await host.spawn('start blocked task', {
            name: 'BlockedByHook',
            modelId: model.id,
            parentSessionId: 'sess-hooks-2',
        })
        const blockedId = (blockedSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        await host.sendMessage(blockedId, 'queued during start hook', undefined, { parentSessionId: 'sess-hooks-2' })
        const pendingDuringHook = emittedEntries.find(
            (e) => e.sessionId === blockedId && e.pendingStatus === 'queue',
        )
        expect(pendingDuringHook).toBeDefined()
        releaseStartHook()
        await new Promise((r) => setTimeout(r, 30))
        expect(removedEntryIds).toContain(pendingDuringHook!.id)

        // Verify durable record fires BEFORE SubagentStop hook finishes
        await host.spawn('durable check task', {
            name: 'DurableCheck',
            modelId: model.id,
            parentSessionId: 'sess-hooks-2',
        })
        await new Promise((r) => setTimeout(r, 30))
        expect(hookEvents).toContain('durable:DurableCheck:true')
        expect(hookEvents).toContain('stop-hook-entered')
        expect(hookEvents).not.toContain('settled:DurableCheck')

        releaseStopHook()
        await new Promise((r) => setTimeout(r, 30))
        expect(hookEvents.indexOf('durable:DurableCheck:true')).toBeLessThan(
            hookEvents.indexOf('stop-hook-entered'),
        )
        expect(hookEvents.indexOf('stop-hook-exited')).toBeLessThan(
            hookEvents.indexOf('settled:DurableCheck'),
        )
    })

    it('awaits async onAsyncAgentDurableRecord BEFORE publishing terminal completed status to onStateChange, and cleans pending inbox on abortAll during SubagentStart hook', async () => {
        let releaseDurablePersist!: () => void
        const durablePersistGate = new Promise<void>((resolve) => {
            releaseDurablePersist = resolve
        })
        let releaseStartHook!: () => void
        const startHookGate = new Promise<void>((resolve) => {
            releaseStartHook = resolve
        })

        const orderLog: string[] = []
        const emittedEntries: UserEntry[] = []
        const removedEntryIds: string[] = []
        let completedObserved = false

        const host = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'dur-id-' + String(++n)
            })(),
            now: () => 4000,
            run: async function* (request) {
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const reply: AssistantEntry = {
                    id: 'a-' + request.runId,
                    sessionId: request.sessionId,
                    createdAt: 4001,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'durable output' }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })

        host.subscribe({
            onStateChange: (agents) => {
                const dur = agents.find((a) => a.name === 'DurableFirst')
                if (dur?.status === 'completed' && !completedObserved) {
                    completedObserved = true
                    orderLog.push('state:completed')
                }
            },
            onUserEntry: (e) => emittedEntries.push(e),
            onUserEntryRemoved: (_sid, id) => removedEntryIds.push(id),
            onAsyncAgentDurableRecord: async (ev) => {
                orderLog.push('durable:start:' + ev.agentName)
                await durablePersistGate
                orderLog.push('durable:saved:' + ev.agentName)
            },
            onAsyncAgentSettled: (ev) => {
                orderLog.push('settled:' + ev.agentName)
            },
        })

        const preparedWithSlowStart: PreparedAgentRun = {
            ...preparedRun(),
            generationSnapshot: {
                generation: 1,
                hooks: [
                    {
                        id: 'slow-start-abortall',
                        event: 'SubagentStart',
                        order: 10,
                        failureMode: 'open',
                        execute: async (input: any) => {
                            if (input.payload?.name === 'AbortAllPending') {
                                await startHookGate
                            }
                            return { continue: true }
                        },
                    },
                ],
            } as any,
        }

        host.configure(
            {
                prepared: preparedWithSlowStart,
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
            },
            'sess-dur',
        )
        host.setParentContext({ sessionId: 'sess-dur', runId: 'r-dur', turnVisibility: 'visible' })

        // 1. Durable persistence MUST complete BEFORE onStateChange publishes status === 'completed'
        await host.spawn('finish cleanly', { name: 'DurableFirst', modelId: model.id, parentSessionId: 'sess-dur' })
        await new Promise((r) => setTimeout(r, 25))
        expect(orderLog).toEqual(['durable:start:DurableFirst'])
        expect(completedObserved).toBe(false)

        releaseDurablePersist()
        await new Promise((r) => setTimeout(r, 25))
        expect(orderLog).toEqual([
            'durable:start:DurableFirst',
            'durable:saved:DurableFirst',
            'state:completed',
            'settled:DurableFirst',
        ])

        // 2. abortAll() while SubagentStart hook is blocked MUST clean pending inbox entries
        const slowSpawn = await host.spawn('slow start task', {
            name: 'AbortAllPending',
            modelId: model.id,
            parentSessionId: 'sess-dur',
        })
        const slowId = (slowSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        await host.sendMessage(slowId, 'queued during blocked start', undefined, { parentSessionId: 'sess-dur' })
        const pendingEntry = emittedEntries.find(
            (e) => e.sessionId === slowId && e.pendingStatus === 'queue',
        )
        expect(pendingEntry).toBeDefined()

        host.abortAll()
        releaseStartHook()
        await new Promise((r) => setTimeout(r, 25))
        expect(removedEntryIds).toContain(pendingEntry!.id)
    })

    it('keeps non-terminal status when durable persist rejects, executes sendMessage received during durable persist in a next turn, and preserves aborted status when stop() interrupts SubagentStart rejection persist', async () => {
        // Case 1: Durable persistence rejects -> MUST NOT publish completed status or dispatch settled callback
        const settledAfterFail: any[] = []
        const statusesObserved: string[] = []
        const failHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'fail-id-' + String(++n)
            })(),
            now: () => 5000,
            run: async function* (request) {
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const reply: AssistantEntry = {
                    id: 'a-' + request.runId,
                    sessionId: request.sessionId,
                    createdAt: 5001,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'finished llm' }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        failHost.subscribe({
            onStateChange: (agents) => {
                const rec = agents.find((a) => a.name === 'PersistFail')
                if (rec) statusesObserved.push(rec.status)
            },
            onAsyncAgentDurableRecord: async () => {
                throw new Error('KVStore write rejected')
            },
            onAsyncAgentSettled: (ev) => settledAfterFail.push(ev),
        })
        failHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
            },
            'sess-fail',
        )
        failHost.setParentContext({ sessionId: 'sess-fail', runId: 'r-fail', turnVisibility: 'visible' })
        await failHost.spawn('will fail persist', { name: 'PersistFail', modelId: model.id, parentSessionId: 'sess-fail' })
        await new Promise((r) => setTimeout(r, 30))
        expect(statusesObserved).not.toContain('completed')
        expect(statusesObserved).not.toContain('error')
        expect(settledAfterFail).toHaveLength(0)

        // Case 2: sendMessage received while Turn 1 is awaiting durable persistence MUST execute as Turn 2
        let releaseTurn1Persist!: () => void
        const turn1PersistGate = new Promise<void>((resolve) => {
            releaseTurn1Persist = resolve
        })
        let durableCount = 0
        const executedTurnPrompts: string[] = []
        const turn2Settled: any[] = []
        const followHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'foll-id-' + String(++n)
            })(),
            now: () => 6000,
            run: async function* (request) {
                const promptText = request.userEntry.content
                    .map((b) => (b.type === 'text' ? b.text : ''))
                    .join('')
                executedTurnPrompts.push(promptText)
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const reply: AssistantEntry = {
                    id: 'a-' + request.runId,
                    sessionId: request.sessionId,
                    createdAt: 6001,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'reply:' + promptText }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        followHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentDurableRecord: async () => {
                durableCount += 1
                if (durableCount === 1) {
                    await turn1PersistGate
                }
            },
            onAsyncAgentSettled: (ev) => turn2Settled.push(ev),
        })
        followHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
            },
            'sess-foll',
        )
        followHost.setParentContext({ sessionId: 'sess-foll', runId: 'r-foll', turnVisibility: 'visible' })
        const firstSpawn = await followHost.spawn('turn-1-prompt', {
            name: 'PersistFollow',
            modelId: model.id,
            parentSessionId: 'sess-foll',
        })
        const followId = (firstSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        // Wait until Turn 1 is paused inside onAsyncAgentDurableRecord
        await new Promise((r) => setTimeout(r, 25))
        expect(durableCount).toBe(1)

        // Send Turn 2 while Turn 1 is still awaiting durable persistence
        const sendRes = await followHost.sendMessage(followId, 'turn-2-during-persist', undefined, {
            parentSessionId: 'sess-foll',
        })
        expect(sendRes.isError).not.toBe(true)

        // Unblock Turn 1 persistence -> Turn 2 MUST execute cleanly!
        releaseTurn1Persist()
        await new Promise((r) => setTimeout(r, 50))
        expect(executedTurnPrompts).toEqual(['turn-1-prompt', 'turn-2-during-persist'])
        expect(turn2Settled.map((e) => e.resultText)).toEqual([
            'reply:turn-1-prompt',
            'reply:turn-2-during-persist',
        ])

        // Case 3: SubagentStart rejection + stop() during durable persistence preserves aborted status and revokes callback
        let releaseRejectPersist!: () => void
        const rejectPersistGate = new Promise<void>((resolve) => {
            releaseRejectPersist = resolve
        })
        const cancelledDurableEvents: any[] = []
        const rejectSettledEvents: any[] = []
        const rejectHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'rej-id-' + String(++n)
            })(),
            now: () => 7000,
            run: async function* () {},
        })
        rejectHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentDurableRecord: async () => {
                await rejectPersistGate
            },
            onAsyncAgentDurableCancel: (ev) => cancelledDurableEvents.push(ev),
            onAsyncAgentSettled: (ev) => rejectSettledEvents.push(ev),
        })
        rejectHost.configure(
            {
                prepared: {
                    ...preparedRun(),
                    generationSnapshot: {
                        generation: 1,
                        hooks: [
                            {
                                id: 'reject-start',
                                event: 'SubagentStart',
                                order: 10,
                                failureMode: 'open',
                                execute: async () => ({ continue: false, stopReason: 'Policy denied' }),
                            },
                        ],
                    } as any,
                },
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
            },
            'sess-rej',
        )
        rejectHost.setParentContext({ sessionId: 'sess-rej', runId: 'r-rej', turnVisibility: 'visible' })
        const rejSpawn = await rejectHost.spawn('will be rejected', {
            name: 'RejectThenStop',
            modelId: model.id,
            parentSessionId: 'sess-rej',
        })
        const rejId = (rejSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        await new Promise((r) => setTimeout(r, 20))

        // Explicitly stop while rejected-error callback is awaiting durable persistence
        rejectHost.stop(rejId, { parentSessionId: 'sess-rej' })
        expect(rejectHost.list().find((a) => a.id === rejId)?.status).toBe('aborted')

        releaseRejectPersist()
        await new Promise((r) => setTimeout(r, 25))
        expect(rejectHost.list().find((a) => a.id === rejId)?.status).toBe('aborted')
        expect(cancelledDurableEvents).toHaveLength(1)
        expect(rejectSettledEvents).toHaveLength(0)
    })

    it('wakes queued subagent B after A fails durable persist, blocks sendMessage & transitions to error on SubagentStart rejection persist failure, and preserves Turn 1 error callback when Turn 2 replaces pendingStarts', async () => {
        // 1. Concurrency=1: A fails durable persist -> queued B MUST still wake and finish!
        let failFirstDurable = true
        const executedOrder: string[] = []
        const slotHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'sl-id-' + String(++n)
            })(),
            now: () => 8000,
            run: async function* (request) {
                const text = request.userEntry.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
                executedOrder.push(text)
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const reply: AssistantEntry = {
                    id: 'a-' + request.runId,
                    sessionId: request.sessionId,
                    createdAt: 8001,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'done:' + text }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        slotHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentDurableRecord: async () => {
                if (failFirstDurable) {
                    failFirstDurable = false
                    throw new Error('Disk full for A')
                }
            },
        })
        slotHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 1, maxDepth: 1 },
            },
            'sess-slot-fail',
        )
        slotHost.setParentContext({ sessionId: 'sess-slot-fail', runId: 'r-sf', turnVisibility: 'visible' })

        await slotHost.spawn('task-A', { name: 'WorkerA', modelId: model.id, parentSessionId: 'sess-slot-fail' })
        await slotHost.spawn('task-B', { name: 'WorkerB', modelId: model.id, parentSessionId: 'sess-slot-fail' })
        await new Promise((r) => setTimeout(r, 60))
        expect(executedOrder).toEqual(['task-A', 'task-B'])
        expect(slotHost.list().find((a) => a.name === 'WorkerB')?.status).toBe('completed')

        // 2. SubagentStart rejection with durable persist failure -> rejects sendMessage during & after window,
        //    force-removes initial prompt, emits terminal error assistant entry (so restart NEVER executes),
        //    and keeps non-terminal status so restart recovery persists & delivers the error callback!
        let releaseHookPersistFail!: () => void
        const hookPersistFailGate = new Promise<void>((resolve) => {
            releaseHookPersistFail = resolve
        })
        const removedOnReject: Array<{ id: string; force?: boolean }> = []
        const emittedEventsOnReject: any[] = []
        let recordedRejectedDeliveryId: string | undefined
        const hookFailHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'hf-id-' + String(++n)
            })(),
            now: () => 8500,
            run: async function* () {},
        })
        hookFailHost.subscribe({
            onStateChange: () => {},
            onEvent: (event) => emittedEventsOnReject.push(event),
            onUserEntryRemoved: (_sid, id, options) => removedOnReject.push({ id, force: options?.force }),
            onAsyncAgentDurableRecord: async (event) => {
                recordedRejectedDeliveryId = event.deliveryId
                await hookPersistFailGate
                throw new Error('Disk write failed on hook reject')
            },
        })
        hookFailHost.configure(
            {
                prepared: {
                    ...preparedRun(),
                    generationSnapshot: {
                        generation: 1,
                        hooks: [
                            {
                                id: 'block-start-2',
                                event: 'SubagentStart',
                                order: 10,
                                failureMode: 'open',
                                execute: async () => ({ continue: false, stopReason: 'Forbidden' }),
                            },
                        ],
                    } as any,
                },
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
            },
            'sess-hf',
        )
        hookFailHost.setParentContext({ sessionId: 'sess-hf', runId: 'r-hf', turnVisibility: 'visible' })
        const blockedRes = await hookFailHost.spawn('forbidden task', {
            name: 'BlockedFailPersist',
            modelId: model.id,
            parentSessionId: 'sess-hf',
        })
        const blockedId = (blockedRes.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        await new Promise((r) => setTimeout(r, 20))

        // sendMessage during rejection persist window MUST fail closed!
        const msgDuringReject = await hookFailHost.sendMessage(blockedId, 'extra msg', undefined, {
            parentSessionId: 'sess-hf',
        })
        expect(msgDuringReject.isError).toBe(true)

        releaseHookPersistFail()
        await new Promise((r) => setTimeout(r, 25))
        // Non-terminal status preserved so restart recovery picks up the undelivered error callback
        expect(hookFailHost.list().find((a) => a.id === blockedId)?.status).toBe('running')
        // Initial prompt forcefully removed
        expect(removedOnReject.some((r) => r.force === true)).toBe(true)
        // Terminal error assistant entry emitted with matching deterministic turn deliveryId
        const blockedEndEvent = emittedEventsOnReject.find((e) => e.type === 'assistant-end')
        expect(blockedEndEvent?.entry?.status).toBe('error')
        expect(blockedEndEvent?.entry?.errorMessage).toBe('Forbidden')
        expect(recordedRejectedDeliveryId).toBe(`sa-turn:${blockedId}:${blockedEndEvent.entry.id}`)
        // sendMessage AFTER failed persist MUST STILL fail closed (never bypass SubagentStart!)
        const msgAfterReject = await hookFailHost.sendMessage(blockedId, 'late msg', undefined, {
            parentSessionId: 'sess-hf',
        })
        expect(msgAfterReject.isError).toBe(true)

        // 3. Async sendMessage Turn 1 errors; while persisting Turn 1's error callback, Turn 2 arrives and
        //    replaces pendingStarts -> Turn 1's error callback MUST NOT be revoked!
        let releaseErrPersist!: () => void
        const errPersistGate = new Promise<void>((resolve) => {
            releaseErrPersist = resolve
        })
        let turnNum = 0
        const errCancelled: any[] = []
        const errSettled: any[] = []
        const errHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'err-id-' + String(++n)
            })(),
            now: () => 9000,
            run: async function* (request) {
                turnNum += 1
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                if (turnNum === 1) {
                    throw new Error('Turn 1 boom')
                }
                const reply: AssistantEntry = {
                    id: 'a-' + request.runId,
                    sessionId: request.sessionId,
                    createdAt: 9001,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Turn 2 ok' }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        let errDurableCalls = 0
        errHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentDurableRecord: async () => {
                errDurableCalls += 1
                if (errDurableCalls === 1) {
                    await errPersistGate
                }
            },
            onAsyncAgentDurableCancel: (ev) => errCancelled.push(ev),
            onAsyncAgentSettled: (ev) => errSettled.push(ev),
        })
        errHost.hydrate([
            {
                id: 'ag-err-turn',
                name: 'ErrWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-err',
                sessionId: 'ag-err-turn',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        errHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
            },
            'sess-err',
        )
        errHost.setParentContext({ sessionId: 'sess-err', runId: 'r-err', turnVisibility: 'visible' })

        await errHost.sendMessage('ag-err-turn', 'will fail turn 1', undefined, { parentSessionId: 'sess-err' })
        await new Promise((r) => setTimeout(r, 25))
        expect(errDurableCalls).toBe(1)

        // Turn 2 arrives while Turn 1 error callback is awaiting durable persistence
        await errHost.sendMessage('ag-err-turn', 'turn 2 follow up', undefined, { parentSessionId: 'sess-err' })
        releaseErrPersist()
        await new Promise((r) => setTimeout(r, 60))

        expect(errCancelled).toHaveLength(0)
        expect(errSettled.map((e) => e.status)).toEqual(['error', 'completed'])

        // 4. Turn 1 succeeds (assistant entry a-t1), Turn 2 fails BEFORE producing any assistant entry ->
        //    Turn 2 error callback MUST NOT reuse Turn 1's deliveryId!
        const twoTurnSettled: any[] = []
        let twoTurnIdx = 0
        const twoTurnHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'tt-id-' + String(++n)
            })(),
            now: () => 9500,
            run: async function* (request) {
                twoTurnIdx += 1
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                if (twoTurnIdx === 1) {
                    const reply: AssistantEntry = {
                        id: 'a-t1',
                        sessionId: request.sessionId,
                        createdAt: 9501,
                        kind: 'assistant',
                        content: [{ type: 'text', text: 'Turn 1 ok' }],
                        stopReason: 'stop',
                        status: 'done',
                    }
                    yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                    yield {
                        type: 'agent-end',
                        runId: request.runId,
                        sessionId: request.sessionId,
                        entries: [...request.entries, request.userEntry, reply],
                    }
                    return
                }
                throw new Error('Turn 2 failed before assistant output')
            },
        })
        twoTurnHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentSettled: (ev) => twoTurnSettled.push(ev),
        })
        twoTurnHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
            },
            'sess-tt',
        )
        twoTurnHost.setParentContext({ sessionId: 'sess-tt', runId: 'r-tt', turnVisibility: 'visible' })
        const ttSpawn = await twoTurnHost.spawn('turn 1', {
            name: 'TwoTurnWorker',
            modelId: model.id,
            parentSessionId: 'sess-tt',
        })
        const ttId = (ttSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        await new Promise((r) => setTimeout(r, 35))
        await twoTurnHost.sendMessage(ttId, 'turn 2', undefined, { parentSessionId: 'sess-tt' })
        await new Promise((r) => setTimeout(r, 35))
        expect(twoTurnSettled).toHaveLength(2)
        expect(twoTurnSettled[0].deliveryId).toBe(`sa-turn:${ttId}:a-t1`)
        expect(twoTurnSettled[1].status).toBe('error')
        expect(twoTurnSettled[1].deliveryId).not.toBe(twoTurnSettled[0].deliveryId)

        // 5. Replaying a hook-rejected subagent via spawn(parentToolCallId) OR fresh-host resumeSubAgent
        //    with [blockedErrorEntry] + initialPrompt MUST NEVER execute runChild (never bypass SubagentStart)!
        let replayExecuted = false
        const replayBlockedHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'rb-id-' + String(++n)
            })(),
            now: () => 9800,
            run: async function* () {
                replayExecuted = true
            },
        })
        replayBlockedHost.hydrate([
            {
                id: 'sa-replay-blocked',
                name: 'ReplayBlocked',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-rb',
                parentToolCallId: 'tc-replay-blocked',
                sessionId: 'sa-replay-blocked',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                createdAt: 9700,
                updatedAt: 9700,
            },
        ])
        replayBlockedHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [
                    {
                        id: 'blocked-err-1',
                        sessionId: 'sa-replay-blocked',
                        createdAt: 9701,
                        completedAt: 9701,
                        kind: 'assistant',
                        status: 'error',
                        stopReason: 'error',
                        errorMessage: 'Blocked by policy',
                        content: [],
                    },
                ],
            },
            'sess-rb',
        )
        await replayBlockedHost.spawn('forbidden task', {
            name: 'ReplayBlocked',
            modelId: model.id,
            parentSessionId: 'sess-rb',
            toolCallId: 'tc-replay-blocked',
        })
        await new Promise((r) => setTimeout(r, 30))
        expect(replayExecuted).toBe(false)
        const syncReplayRes = await replayBlockedHost.resumeSubAgent('sa-replay-blocked', {
            initialPrompt: 'forbidden task',
        })
        expect(replayExecuted).toBe(false)
        expect(syncReplayRes.isError).toBe(true)
        expect((syncReplayRes.content[0] as { text: string }).text).toContain('Blocked by policy')

        // 6. resumeSubAgent fails closed when getEntries throws (never treats unreadable history as empty)
        let unreadableExecuted = false
        const unreadableHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'ur-id-' + String(++n)
            })(),
            now: () => 9900,
            run: async function* () {
                unreadableExecuted = true
            },
        })
        unreadableHost.hydrate([
            {
                id: 'sa-unreadable',
                name: 'UnreadableWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-ur',
                sessionId: 'sa-unreadable',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                createdAt: 9850,
                updatedAt: 9850,
            },
        ])
        unreadableHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    throw new Error('SQLite busy')
                },
            },
            'sess-ur',
        )
        const urRes = await unreadableHost.resumeSubAgent('sa-unreadable', {
            initialPrompt: 'must not execute',
        })
        expect(unreadableExecuted).toBe(false)
        expect(urRes.isError).toBe(true)

        // 7. Queued inbox turn 2 failing during prompt enhancement (before streaming starts)
        //    MUST NOT reuse Turn 1's deliveryId!
        const inboxFailSettled: any[] = []
        let enhanceCalls = 0
        let releaseInboxTurn1!: () => void
        const inboxTurn1Gate = new Promise<void>((resolve) => {
            releaseInboxTurn1 = resolve
        })
        const inboxFailHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'if-id-' + String(++n)
            })(),
            now: () => 9950,
            run: async function* (request) {
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                await inboxTurn1Gate
                const reply: AssistantEntry = {
                    id: 'turn-one-asst',
                    sessionId: request.sessionId,
                    createdAt: 9951,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Turn 1 complete' }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        inboxFailHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentSettled: (ev) => inboxFailSettled.push(ev),
        })
        inboxFailHost.configure(
            {
                prepared: {
                    ...preparedRun(),
                    systemPromptEnhancement: { enabled: true, alwaysEnhance: true } as any,
                },
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                resolveSubAgentEnhancedPrompt: async () => {
                    enhanceCalls += 1
                    if (enhanceCalls === 2) {
                        throw new Error('Enhancement unavailable on inbox turn 2')
                    }
                    return 'ENHANCED_SUBAGENT_PROMPT'
                },
            },
            'sess-if',
        )
        inboxFailHost.setParentContext({ sessionId: 'sess-if', runId: 'r-if', turnVisibility: 'visible' })
        const ifSpawn = await inboxFailHost.spawn('inbox turn 1', {
            name: 'InboxFailWorker',
            modelId: model.id,
            parentSessionId: 'sess-if',
        })
        const ifId = (ifSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        await new Promise((r) => setTimeout(r, 20))
        // Queue turn 2 into the running runtime's inbox while turn 1 is still streaming!
        await inboxFailHost.sendMessage(ifId, 'inbox turn 2', undefined, { parentSessionId: 'sess-if' })
        releaseInboxTurn1()
        await new Promise((r) => setTimeout(r, 50))
        expect(inboxFailSettled).toHaveLength(1)
        expect(inboxFailSettled[0].status).toBe('error')
        expect(inboxFailSettled[0].deliveryId).not.toBe(`sa-turn:${ifId}:turn-one-asst`)

        // 8. Persisted startHookState='pending' MUST re-run SubagentStart on resumeSubAgent,
        //    and persisted startHookState='rejected' MUST block spawn replay, resumeSubAgent,
        //    AND sendMessage on a fresh host after restart!
        let pendingRunCount = 0
        const pendingHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'ph-id-' + String(++n)
            })(),
            now: () => 10100,
            run: async function* () {
                pendingRunCount += 1
            },
        })
        pendingHost.hydrate([
            {
                id: 'sa-pending-hook',
                name: 'PendingHookWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-ph',
                parentToolCallId: 'tc-ph-1',
                sessionId: 'sa-pending-hook',
                modelId: model.id,
                status: 'queued',
                executionMode: 'async',
                startHookState: 'pending',
                createdAt: 10050,
                updatedAt: 10050,
            },
        ])
        let hookCalls = 0
        const rejectingPrepared = {
            ...preparedRun(),
            generationSnapshot: {
                hooks: [
                    {
                        id: 'block-pending-resume',
                        event: 'SubagentStart',
                        priority: 1,
                        execute: async () => {
                            hookCalls += 1
                            return { continue: false, stopReason: 'Denied on resume' }
                        },
                    },
                ],
            } as any,
        }
        pendingHost.configure(
            {
                prepared: rejectingPrepared,
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [
                    {
                        id: 'u-ph-1',
                        sessionId: 'sa-pending-hook',
                        createdAt: 10050,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Do restricted work' }],
                    },
                ],
            },
            'sess-ph',
        )
        const pendingResumeRes = await pendingHost.resumeSubAgent('sa-pending-hook')
        expect(hookCalls).toBe(1)
        expect(pendingRunCount).toBe(0)
        expect(pendingResumeRes.isError).toBe(true)
        expect(pendingHost.get('sa-pending-hook')?.startHookState).toBe('rejected')

        // Simulate app restart with a brand-new host hydrated from persisted startHookState='rejected'
        const restartedRejectedHost = new SubAgentHost({
            generateId: () => 'rr-id',
            now: () => 10200,
            run: async function* () {
                pendingRunCount += 1
            },
        })
        restartedRejectedHost.hydrate([pendingHost.get('sa-pending-hook')!])
        restartedRejectedHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-ph',
        )
        restartedRejectedHost.setParentContext({ sessionId: 'sess-ph', runId: 'r-rr', turnVisibility: 'visible' })
        const rSpawn = await restartedRejectedHost.spawn('Do restricted work', {
            name: 'PendingHookWorker',
            modelId: model.id,
            parentSessionId: 'sess-ph',
            toolCallId: 'tc-ph-1',
        })
        const rResume = await restartedRejectedHost.resumeSubAgent('sa-pending-hook')
        const rSend = await restartedRejectedHost.sendMessage('sa-pending-hook', 'Try bypass', undefined, {
            parentSessionId: 'sess-ph',
        })
        expect(rSpawn.isError).toBe(true)
        expect(rResume.isError).toBe(true)
        expect(rSend.isError).toBe(true)
        expect(pendingRunCount).toBe(0)

        // 9. send_message toolCallId replay idempotency across cold restart AND textless Turn 2
        //    must NEVER leak Turn 1's assistant text!
        const replaySettled: any[] = []
        let replayTurnCount = 0
        const childStoredEntries: ConversationEntry[] = []
        const idempHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'idem-id-' + String(++n)
            })(),
            now: () => 10300,
            run: async function* (request) {
                replayTurnCount += 1
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const reply: AssistantEntry =
                    replayTurnCount === 1
                        ? {
                              id: 'idem-asst-1',
                              sessionId: request.sessionId,
                              createdAt: 10301,
                              kind: 'assistant',
                              content: [{ type: 'text', text: 'Turn 1 secret answer' }],
                              stopReason: 'stop',
                              status: 'done',
                          }
                        : {
                              id: 'idem-asst-2',
                              sessionId: request.sessionId,
                              createdAt: 10311,
                              kind: 'assistant',
                              // Textless completion on Turn 2
                              content: [],
                              stopReason: 'stop',
                              status: 'done',
                          }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                const nextEntries = [...request.entries, request.userEntry, reply]
                childStoredEntries.splice(0, childStoredEntries.length, ...nextEntries)
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: nextEntries,
                }
            },
        })
        idempHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentSettled: (ev) => replaySettled.push(ev),
        })
        idempHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [...childStoredEntries],
            },
            'sess-idem',
        )
        idempHost.setParentContext({ sessionId: 'sess-idem', runId: 'r-idem', turnVisibility: 'visible' })
        const idemSpawn = await idempHost.spawn('Turn 1 prompt', {
            name: 'IdemWorker',
            modelId: model.id,
            parentSessionId: 'sess-idem',
        })
        const idemId = (idemSpawn.content[0] as { text: string }).text.match(/id=([^ \]]+)/)?.[1]!
        await new Promise((r) => setTimeout(r, 40))
        expect(replaySettled).toHaveLength(1)
        expect(replaySettled[0].resultText).toBe('Turn 1 secret answer')

        // Send Turn 2 with explicit toolCallId='tc-send-dup' -> completes without text
        await idempHost.sendMessage(idemId, 'Same follow-up', undefined, {
            parentSessionId: 'sess-idem',
            toolCallId: 'tc-send-dup',
        })
        await new Promise((r) => setTimeout(r, 40))
        expect(replayTurnCount).toBe(2)
        expect(replaySettled).toHaveLength(2)
        // Textless Turn 2 MUST NOT leak Turn 1's text!
        expect(replaySettled[1].resultText).not.toContain('Turn 1 secret answer')
        expect(replaySettled[1].resultText).toContain('finished without a text reply')

        // Cold restart: new host hydrated with saved agent & childStoredEntries (which carries parentToolCallId='tc-send-dup')
        let coldRunCount = 0
        const coldHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'cold-id-' + String(++n)
            })(),
            now: () => 10400,
            run: async function* (request) {
                coldRunCount += 1
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const reply: AssistantEntry = {
                    id: 'cold-asst-' + String(coldRunCount),
                    sessionId: request.sessionId,
                    createdAt: 10401,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Fresh turn 3' }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        coldHost.hydrate([idempHost.get(idemId)!])
        coldHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [...childStoredEntries],
            },
            'sess-idem',
        )
        coldHost.setParentContext({ sessionId: 'sess-idem', runId: 'r-cold', turnVisibility: 'visible' })

        // Replaying the SAME toolCallId MUST return receipt without re-running!
        const dupRes = await coldHost.sendMessage(idemId, 'Same follow-up', undefined, {
            parentSessionId: 'sess-idem',
            toolCallId: 'tc-send-dup',
        })
        await new Promise((r) => setTimeout(r, 30))
        expect(dupRes.isError).toBeFalsy()
        expect(coldRunCount).toBe(0)

        // Sending the SAME text under a BRAND-NEW toolCallId MUST execute!
        const freshRes = await coldHost.sendMessage(idemId, 'Same follow-up', undefined, {
            parentSessionId: 'sess-idem',
            toolCallId: 'tc-send-new',
        })
        await new Promise((r) => setTimeout(r, 40))
        expect(freshRes.isError).toBeFalsy()
        expect(coldRunCount).toBe(1)

        // 10. Parent abortAllForParent() while cold send_message (with toolCallId) is awaiting
        //     getEntries() MUST cancel and NEVER launch the subagent!
        let abortLoadRunCount = 0
        let releaseAbortLoad!: (entries: ConversationEntry[]) => void
        const abortLoadGate = new Promise<ConversationEntry[]>((resolve) => {
            releaseAbortLoad = resolve
        })
        const abortLoadHost = new SubAgentHost({
            generateId: () => 'al-id',
            now: () => 10500,
            run: async function* () {
                abortLoadRunCount += 1
            },
        })
        abortLoadHost.hydrate([
            {
                id: 'sa-abort-load',
                name: 'AbortLoadWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-al',
                sessionId: 'sa-abort-load',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                createdAt: 10450,
                updatedAt: 10460,
            },
        ])
        abortLoadHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => abortLoadGate,
            },
            'sess-al',
        )
        abortLoadHost.setParentContext({ sessionId: 'sess-al', runId: 'r-al', turnVisibility: 'visible' })
        const abortLoadSend = abortLoadHost.sendMessage('sa-abort-load', 'Follow-up', undefined, {
            parentSessionId: 'sess-al',
            toolCallId: 'tc-al-1',
        })
        abortLoadHost.abortAllForParent('sess-al')
        releaseAbortLoad([])
        const abortLoadRes = await abortLoadSend
        await new Promise((r) => setTimeout(r, 30))
        expect(abortLoadRes.isError).toBe(true)
        expect(abortLoadRunCount).toBe(0)

        // 11. Replaying the same send_message toolCallId while resumeSubAgent is waiting for a
        //     full concurrency slot MUST execute exactly once (never twice)!
        let slotReplayCount = 0
        let releaseSlotHolder!: () => void
        const slotHolderGate = new Promise<void>((resolve) => {
            releaseSlotHolder = resolve
        })
        let notifySlotHolderStarted!: () => void
        const slotHolderStarted = new Promise<void>((resolve) => {
            notifySlotHolderStarted = resolve
        })
        const slotReplayHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'sr-id-' + String(++n)
            })(),
            now: () => 10600,
            run: async function* (request) {
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                if (request.agentId !== 'sa-slot-resume') {
                    notifySlotHolderStarted()
                    await slotHolderGate
                } else {
                    slotReplayCount += 1
                }
                const reply: AssistantEntry = {
                    id: 'sr-asst-' + request.agentId + '-' + String(slotReplayCount),
                    sessionId: request.sessionId,
                    createdAt: 10601,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Done' }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        slotReplayHost.hydrate([
            {
                id: 'sa-slot-resume',
                name: 'SlotResumeWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-sr',
                sessionId: 'sa-slot-resume',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                startHookState: 'accepted',
                createdAt: 10550,
                updatedAt: 10560,
            },
        ])
        const resumeEntriesWithTc: ConversationEntry[] = [
            {
                id: 'u-sr-existing',
                sessionId: 'sa-slot-resume',
                createdAt: 10555,
                kind: 'user',
                parentToolCallId: 'tc-sr-dup',
                pendingStatus: 'queue',
                content: [{ type: 'text', text: 'Queued work' }],
            },
        ]
        slotReplayHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 1, concurrency: 1, maxDepth: 1 },
                getEntries: async () => [...resumeEntriesWithTc],
            },
            'sess-sr',
        )
        slotReplayHost.setParentContext({ sessionId: 'sess-sr', runId: 'r-sr', turnVisibility: 'visible' })
        // Occupy the single concurrency slot with another worker
        await slotReplayHost.spawn('Hold slot', {
            name: 'Holder',
            modelId: model.id,
            parentSessionId: 'sess-sr',
        })
        await slotHolderStarted
        // Start cold resume while slot is occupied
        await slotReplayHost.resumeSubAgent('sa-slot-resume', {
            background: true,
            entries: resumeEntriesWithTc,
        })
        // Replay the exact same send_message toolCallId while queued for slot
        await slotReplayHost.sendMessage('sa-slot-resume', 'Queued work', undefined, {
            parentSessionId: 'sess-sr',
            toolCallId: 'tc-sr-dup',
        })
        releaseSlotHolder()
        await new Promise((r) => setTimeout(r, 60))
        expect(slotReplayCount).toBe(1)

        // 12. Crash after persisting status='running' + startHookState='rejected' BEFORE terminal
        //     error entry or callback persisted -> resumeSubAgent idempotently settles to 'error'
        //     and emits deterministic error callback without executing the subagent!
        let rejectedSettleRunCount = 0
        const rejectedSettledCallbacks: any[] = []
        const unsettledRejectedHost = new SubAgentHost({
            generateId: () => 'urj-id',
            now: () => 10700,
            run: async function* () {
                rejectedSettleRunCount += 1
            },
        })
        unsettledRejectedHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentSettled: (ev) => rejectedSettledCallbacks.push(ev),
        })
        unsettledRejectedHost.hydrate([
            {
                id: 'sa-unsettled-rej',
                name: 'UnsettledRejWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-urj',
                sessionId: 'sa-unsettled-rej',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                startHookState: 'rejected',
                errorMessage: 'Blocked by policy',
                createdAt: 10650,
                updatedAt: 10660,
            },
        ])
        unsettledRejectedHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [
                    {
                        id: 'u-urj-1',
                        sessionId: 'sa-unsettled-rej',
                        createdAt: 10651,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Forbidden work' }],
                    },
                ],
            },
            'sess-urj',
        )
        const settleRes = await unsettledRejectedHost.resumeSubAgent('sa-unsettled-rej', {
            background: true,
        })
        expect(settleRes.isError).toBe(true)
        expect(rejectedSettleRunCount).toBe(0)
        expect(unsettledRejectedHost.get('sa-unsettled-rej')?.status).toBe('error')
        expect(rejectedSettledCallbacks).toHaveLength(1)
        expect(rejectedSettledCallbacks[0].status).toBe('error')
        expect(rejectedSettledCallbacks[0].deliveryId).toBe(
            'sa-turn:sa-unsettled-rej:hook-rejected-sa-unsettled-rej',
        )

        // 13. Cold resume preserves queued follow-up turn boundaries [A, B(queue), C(queue)] -> 3 turns
        const turnOrderPrompts: string[] = []
        const emittedActivations: UserEntry[] = []
        const queueBoundHost = new SubAgentHost({
            generateId: (() => {
                let n = 0
                return () => 'qb-id-' + String(++n)
            })(),
            now: () => 10800,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                turnOrderPrompts.push(txt && txt.type === 'text' ? txt.text : '')
                yield { type: 'agent-start', runId: request.runId, sessionId: request.sessionId }
                const reply: AssistantEntry = {
                    id: 'qb-asst-' + String(turnOrderPrompts.length),
                    sessionId: request.sessionId,
                    createdAt: 10800 + turnOrderPrompts.length,
                    kind: 'assistant',
                    content: [{ type: 'text', text: 'Done ' + String(turnOrderPrompts.length) }],
                    stopReason: 'stop',
                    status: 'done',
                }
                yield { type: 'assistant-end', runId: request.runId, sessionId: request.sessionId, entry: reply }
                yield {
                    type: 'agent-end',
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        queueBoundHost.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => emittedActivations.push(entry),
        })
        queueBoundHost.hydrate([
            {
                id: 'sa-qbound',
                name: 'QueueBoundWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-qb',
                sessionId: 'sa-qbound',
                modelId: model.id,
                status: 'queued',
                executionMode: 'async',
                startHookState: 'accepted',
                createdAt: 10750,
                updatedAt: 10760,
            },
        ])
        queueBoundHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [
                    {
                        id: 'u-qb-a',
                        sessionId: 'sa-qbound',
                        createdAt: 10751,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Task A' }],
                    },
                    {
                        id: 'u-qb-b',
                        sessionId: 'sa-qbound',
                        createdAt: 10752,
                        kind: 'user',
                        pendingStatus: 'queue',
                        content: [{ type: 'text', text: 'Task B' }],
                    },
                    {
                        id: 'u-qb-c',
                        sessionId: 'sa-qbound',
                        createdAt: 10753,
                        kind: 'user',
                        pendingStatus: 'queue',
                        content: [{ type: 'text', text: 'Task C' }],
                    },
                ],
            },
            'sess-qb',
        )
        await queueBoundHost.resumeSubAgent('sa-qbound', { background: false })
        expect(turnOrderPrompts).toEqual(['Task A', 'Task B', 'Task C'])
        expect(emittedActivations.map((e) => e.id)).toEqual(['u-qb-b', 'u-qb-c'])

        // 14. Completed textless subagent on spawn_agent replay returns terminal receipt without re-running
        let completedReplayRuns = 0
        const completedTextlessHost = new SubAgentHost({
            generateId: () => 'ct-id',
            now: () => 10900,
            run: async function* () {
                completedReplayRuns += 1
            },
        })
        completedTextlessHost.hydrate([
            {
                id: 'sa-comp-notext',
                name: 'NoTextWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-ct',
                parentToolCallId: 'tc-ct-1',
                sessionId: 'sa-comp-notext',
                modelId: model.id,
                status: 'completed',
                executionMode: 'sync',
                createdAt: 10850,
                updatedAt: 10860,
            },
        ])
        completedTextlessHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'sync',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-ct',
        )
        completedTextlessHost.setParentContext({ sessionId: 'sess-ct', runId: 'r-ct', turnVisibility: 'visible' })
        const ctReplay = await completedTextlessHost.spawn('Side effect task', {
            name: 'NoTextWorker',
            modelId: model.id,
            parentSessionId: 'sess-ct',
            toolCallId: 'tc-ct-1',
        })
        expect(completedReplayRuns).toBe(0)
        expect(ctReplay.isError).toBeFalsy()
        expect((ctReplay.content[0] as { text: string }).text).toContain('finished without a text reply')

        // 15. stop() during rejected-record settlement getEntries preserves 'aborted' & emits 0 callbacks
        let releaseRejStopGet!: (entries: ConversationEntry[]) => void
        const rejStopGetGate = new Promise<ConversationEntry[]>((resolve) => {
            releaseRejStopGet = resolve
        })
        const rejStopCallbacks: any[] = []
        const rejStopHost = new SubAgentHost({
            generateId: () => 'rs-id',
            now: () => 11000,
            run: async function* () {},
        })
        rejStopHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentSettled: (ev) => rejStopCallbacks.push(ev),
        })
        rejStopHost.hydrate([
            {
                id: 'sa-rej-stop',
                name: 'RejStopWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-rs',
                sessionId: 'sa-rej-stop',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                startHookState: 'rejected',
                errorMessage: 'Blocked',
                createdAt: 10950,
                updatedAt: 10960,
            },
        ])
        rejStopHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => rejStopGetGate,
            },
            'sess-rs',
        )
        const rejStopPromise = rejStopHost.resumeSubAgent('sa-rej-stop', { background: true })
        rejStopHost.stop('sa-rej-stop')
        releaseRejStopGet([])
        await rejStopPromise
        expect(rejStopHost.get('sa-rej-stop')?.status).toBe('aborted')
        expect(rejStopCallbacks).toHaveLength(0)

        // 16. abortAll() while cold sendMessage (with toolCallId) awaits getEntries cancels cleanly
        let abortAllRunCount = 0
        let releaseAbortAllGet!: (entries: ConversationEntry[]) => void
        const abortAllGetGate = new Promise<ConversationEntry[]>((resolve) => {
            releaseAbortAllGet = resolve
        })
        const abortAllHost = new SubAgentHost({
            generateId: () => 'aa-id',
            now: () => 11100,
            run: async function* () {
                abortAllRunCount += 1
            },
        })
        abortAllHost.hydrate([
            {
                id: 'sa-abort-all',
                name: 'AbortAllWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-aa',
                sessionId: 'sa-abort-all',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                createdAt: 11050,
                updatedAt: 11060,
            },
        ])
        abortAllHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => abortAllGetGate,
            },
            'sess-aa',
        )
        abortAllHost.setParentContext({ sessionId: 'sess-aa', runId: 'r-aa', turnVisibility: 'visible' })
        const aaSend = abortAllHost.sendMessage('sa-abort-all', 'Follow-up', undefined, {
            parentSessionId: 'sess-aa',
            toolCallId: 'tc-aa-1',
        })
        abortAllHost.abortAll()
        releaseAbortAllGet([])
        const aaRes = await aaSend
        await new Promise((r) => setTimeout(r, 20))
        expect(aaRes.isError).toBe(true)
        expect(abortAllRunCount).toBe(0)

        // 17. spawn_agent replay during in-flight SubagentStart rejection KV persist returns blocked error
        let releaseRejKv!: () => void
        const rejKvGate = new Promise<void>((resolve) => {
            releaseRejKv = resolve
        })
        let notifyRejKvEntered!: () => void
        const rejKvEntered = new Promise<void>((resolve) => {
            notifyRejKvEntered = resolve
        })
        const rejReplayHost = new SubAgentHost({
            generateId: () => 'rrj-id-1',
            now: () => 11200,
            run: async function* () {},
        })
        rejReplayHost.subscribe({
            onStateChange: () => {},
            onAsyncAgentDurableRecord: async () => {
                notifyRejKvEntered()
                await rejKvGate
            },
        })
        rejReplayHost.configure(
            {
                prepared: {
                    ...preparedRun(),
                    generationSnapshot: {
                        hooks: [
                            {
                                id: 'deny-all',
                                event: 'SubagentStart',
                                priority: 1,
                                execute: async () => ({ continue: false, stopReason: 'Policy blocked' }),
                            },
                        ],
                    } as any,
                },
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
            },
            'sess-rrj',
        )
        rejReplayHost.setParentContext({ sessionId: 'sess-rrj', runId: 'r-rrj', turnVisibility: 'visible' })
        await rejReplayHost.spawn('Blocked task', {
            name: 'RejReplayWorker',
            modelId: model.id,
            parentSessionId: 'sess-rrj',
            toolCallId: 'tc-rrj-1',
        })
        await rejKvEntered
        // Replay SAME toolCallId while pendingStart is STILL awaiting KV persist!
        const replayDuringPersist = await rejReplayHost.spawn('Blocked task', {
            name: 'RejReplayWorker',
            modelId: model.id,
            parentSessionId: 'sess-rrj',
            toolCallId: 'tc-rrj-1',
        })
        expect(replayDuringPersist.isError).toBe(true)
        expect((replayDuringPersist.content[0] as { text: string }).text).toContain('Policy blocked')
        releaseRejKv()
    })

    it('marks live async inbox messages pendingStatus=queue, preserves queued entries across agent-end, deduplicates same-id getEntries overlap, and retries rejected settlement on spawn/sendMessage', async () => {
        const emittedUserEntries: UserEntry[] = []
        const agentEndSnapshots: ConversationEntry[][] = []
        const promptsRun: string[] = []
        let releaseTurnA!: () => void
        const turnAGate = new Promise<void>((r) => {
            releaseTurnA = r
        })
        let resolveTurnAStarted!: () => void
        const turnAStarted = new Promise<void>((r) => {
            resolveTurnAStarted = r
        })

        // Part A + B: Live async sendMessage stamps pendingStatus='queue' and agent-end keeps queued inbox entries
        let liveIdSeq = 0
        const liveHost = new SubAgentHost({
            generateId: () => `lq-id-${++liveIdSeq}`,
            now: () => 20000 + liveIdSeq,
            run: async function* (request) {
                const txtBlock = request.userEntry.content.find((b) => b.type === 'text')
                const prompt = txtBlock && txtBlock.type === 'text' ? txtBlock.text : ''
                promptsRun.push(prompt)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                if (prompt === 'Task A') {
                    resolveTurnAStarted()
                    await turnAGate
                }
                const aEntry: AssistantEntry = {
                    id: `a-${promptsRun.length}`,
                    sessionId: request.sessionId,
                    createdAt: 20100 + promptsRun.length,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${prompt}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: aEntry }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, aEntry],
                }
            },
        })
        liveHost.subscribe({
            onStateChange: () => {},
            onUserEntry: (entry) => emittedUserEntries.push({ ...entry }),
            onEvent: (ev) => {
                if (ev.type === 'agent-end' && ev.entries) {
                    agentEndSnapshots.push(ev.entries.map((e: ConversationEntry) => ({ ...e })))
                }
            },
        })
        liveHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-live-q',
        )
        await liveHost.spawn('Task A', {
            name: 'LiveQueueWorker',
            modelId: model.id,
            parentSessionId: 'sess-live-q',
            toolCallId: 'tc-lq-1',
        })
        await turnAStarted
        const agentId = liveHost.list('sess-live-q')[0]!.id
        await liveHost.sendMessage(agentId, 'Task B', undefined, { toolCallId: 'tc-lq-b' })
        await liveHost.sendMessage(agentId, 'Task C', undefined, { toolCallId: 'tc-lq-c' })

        const queuedEmits = emittedUserEntries.filter(
            (e) =>
                e.sessionId === agentId &&
                e.pendingStatus === 'queue' &&
                e.content.some((c) => c.type === 'text' && (c.text === 'Task B' || c.text === 'Task C')),
        )
        expect(queuedEmits).toHaveLength(2)

        releaseTurnA()
        await new Promise((r) => setTimeout(r, 40))

        expect(promptsRun).toEqual(['Task A', 'Task B', 'Task C'])
        // Turn A's emitted agent-end MUST retain both queued entries B and C so eventAdapter never drops C!
        const turnAEnd = agentEndSnapshots[0] ?? []
        expect(
            turnAEnd.some(
                (e) =>
                    e.kind === 'user' &&
                    e.pendingStatus === 'queue' &&
                    e.content.some((c) => c.type === 'text' && c.text === 'Task B'),
            ),
        ).toBe(true)
        expect(
            turnAEnd.some(
                (e) =>
                    e.kind === 'user' &&
                    e.pendingStatus === 'queue' &&
                    e.content.some((c) => c.type === 'text' && c.text === 'Task C'),
            ),
        ).toBe(true)

        // Part C: Message arriving while resumeSubAgent awaits getEntries (same entry id already in loaded history)
        // MUST NOT execute twice!
        const dedupPrompts: string[] = []
        const storeEntries: ConversationEntry[] = [
            {
                id: 'u-init-dedup',
                sessionId: 'sa-dedup-sameid',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Initial task' }],
            },
        ]
        let releaseGetEntries!: () => void
        const getEntriesGate = new Promise<void>((r) => {
            releaseGetEntries = r
        })
        let resolveGetEntriesStarted!: () => void
        const getEntriesStarted = new Promise<void>((r) => {
            resolveGetEntriesStarted = r
        })

        let dedupIdSeq = 0
        const dedupHost = new SubAgentHost({
            generateId: () => `dd-id-${++dedupIdSeq}`,
            now: () => 21000 + dedupIdSeq,
            run: async function* (request) {
                const txtBlock = request.userEntry.content.find((b) => b.type === 'text')
                const prompt = txtBlock && txtBlock.type === 'text' ? txtBlock.text : ''
                dedupPrompts.push(prompt)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const aEntry: AssistantEntry = {
                    id: `a-dedup-${dedupPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 21100 + dedupPrompts.length,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Reply ${prompt}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: aEntry }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, aEntry],
                }
            },
        })
        dedupHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: (entry) => {
                const idx = storeEntries.findIndex((e) => e.id === entry.id)
                if (idx >= 0) storeEntries[idx] = { ...entry }
                else storeEntries.push({ ...entry })
            },
        })
        dedupHost.hydrate([
            {
                id: 'sa-dedup-sameid',
                name: 'DedupWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-dedup-sameid',
                sessionId: 'sa-dedup-sameid',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                startHookState: 'accepted',
                createdAt: 100,
                updatedAt: 101,
            },
        ])
        dedupHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    resolveGetEntriesStarted()
                    await getEntriesGate
                    return storeEntries.map((e) => ({ ...e }))
                },
            },
            'sess-dedup-sameid',
        )

        const resumeP = dedupHost.resumeSubAgent('sa-dedup-sameid', { background: true })
        await getEntriesStarted
        // Send follow-up while getEntries is pending -> emitted into storeEntries AND pushed to resumePendingStart.inbox
        await dedupHost.sendMessage('sa-dedup-sameid', 'Follow-up once', undefined, { toolCallId: 'tc-dedup-fu' })
        releaseGetEntries()
        await resumeP
        await new Promise((r) => setTimeout(r, 40))

        expect(dedupPrompts).toEqual(['Initial task', 'Follow-up once'])

        // Part D: Rejected record stuck in 'running' retries durable settlement on spawn replay AND sendMessage
        const settledCallbacks: Array<{ agentId: string; status: string }> = []
        let failDurableOnce = true
        let settleIdSeq = 0
        const settleHost = new SubAgentHost({
            generateId: () => `st-id-${++settleIdSeq}`,
            now: () => 22000 + settleIdSeq,
            run: async function* () {
                throw new Error('Must never run rejected subagent')
            },
        })
        settleHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onAsyncAgentDurableRecord: async () => {
                if (failDurableOnce) {
                    failDurableOnce = false
                    throw new Error('Transient KV write failure')
                }
            },
            onAsyncAgentSettled: (ev) => settledCallbacks.push(ev),
        })
        settleHost.hydrate([
            {
                id: 'sa-rej-spawn',
                name: 'RejSpawn',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-rej-retry',
                parentToolCallId: 'tc-rej-spawn',
                sessionId: 'sa-rej-spawn',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                startHookState: 'rejected',
                errorMessage: 'Blocked by policy',
                createdAt: 100,
                updatedAt: 101,
            },
            {
                id: 'sa-rej-send',
                name: 'RejSend',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-rej-retry',
                sessionId: 'sa-rej-send',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                startHookState: 'rejected',
                errorMessage: 'Blocked by policy',
                createdAt: 100,
                updatedAt: 101,
            },
        ])
        settleHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-rej-retry',
        )
        // First spawn replay hits transient KV error -> stays running
        const firstReplay = await settleHost.spawn('Blocked', {
            name: 'RejSpawn',
            modelId: model.id,
            parentSessionId: 'sess-rej-retry',
            toolCallId: 'tc-rej-spawn',
        })
        expect(firstReplay.isError).toBe(true)
        expect(settleHost.list('sess-rej-retry').find((a) => a.id === 'sa-rej-spawn')?.status).toBe('running')
        // Second spawn replay succeeds -> settles to 'error' and dispatches callback!
        const secondReplay = await settleHost.spawn('Blocked', {
            name: 'RejSpawn',
            modelId: model.id,
            parentSessionId: 'sess-rej-retry',
            toolCallId: 'tc-rej-spawn',
        })
        expect(secondReplay.isError).toBe(true)
        expect(settleHost.list('sess-rej-retry').find((a) => a.id === 'sa-rej-spawn')?.status).toBe('error')
        expect(settledCallbacks.some((c) => c.agentId === 'sa-rej-spawn' && c.status === 'error')).toBe(true)
        // sendMessage on rejected-but-running record also retries settlement!
        const sendBlocked = await settleHost.sendMessage('sa-rej-send', 'Hello')
        expect(sendBlocked.isError).toBe(true)
        expect(settleHost.list('sess-rej-retry').find((a) => a.id === 'sa-rej-send')?.status).toBe('error')
        expect(settledCallbacks.some((c) => c.agentId === 'sa-rej-send' && c.status === 'error')).toBe(true)

        // Part E: Async sendMessage during hydratingInitialEntries awaits hydration & emits
        //         pendingStatus='queue' BEFORE returning success receipt!
        let hydIdSeq = 0
        let releaseHydration!: () => void
        const hydrationGate = new Promise<void>((r) => {
            releaseHydration = r
        })
        let resolveHydrationStarted!: () => void
        const hydrationStarted = new Promise<void>((r) => {
            resolveHydrationStarted = r
        })
        const hydEmitted: UserEntry[] = []
        const hydHost = new SubAgentHost({
            generateId: () => `hy-id-${++hydIdSeq}`,
            now: () => 23000 + hydIdSeq,
            run: async function* (request) {
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `hy-a-${hydIdSeq}`,
                    sessionId: request.sessionId,
                    createdAt: 23100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'Hydrated done' }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        hydHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: (entry) => hydEmitted.push({ ...entry }),
        })
        let hydGetCount = 0
        hydHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    hydGetCount += 1
                    if (hydGetCount === 1) {
                        resolveHydrationStarted()
                        await hydrationGate
                    }
                    return []
                },
            },
            'sess-hyd-window',
        )
        // Fresh async spawn enters startChildTurn with hydratingInitialEntries=true
        await hydHost.spawn('Turn 1', {
            name: 'HydWindowWorker',
            modelId: model.id,
            parentSessionId: 'sess-hyd-window',
            toolCallId: 'tc-hy-1',
        })
        await hydrationStarted
        const hydAgentId = hydHost.list('sess-hyd-window')[0]!.id
        // Send follow-up while hydratingInitialEntries is true
        let send2Resolved = false
        const send2P = hydHost
            .sendMessage(hydAgentId, 'Turn 2 during hydration', undefined, {
                toolCallId: 'tc-hy-2',
            })
            .then((res) => {
                send2Resolved = true
                return res
            })
        await new Promise((r) => setTimeout(r, 15))
        // MUST NOT acknowledge success before hydration finishes & entry is emitted!
        expect(send2Resolved).toBe(false)
        releaseHydration()
        const send2Res = await send2P
        expect(send2Res.isError).toBeFalsy()
        // Entry with pendingStatus='queue' MUST already have been emitted before send2P resolved!
        expect(
            hydEmitted.some(
                (e) =>
                    e.sessionId === hydAgentId &&
                    e.pendingStatus === 'queue' &&
                    e.content.some((c) => c.type === 'text' && c.text === 'Turn 2 during hydration'),
            ),
        ).toBe(true)

        // Part F: Strictly single-flight settleRejectedStartHookRecord across 3 concurrent callers
        //         when first attempt fails -> only ONE retry dispatches settlement!
        let sfIdSeq = 0
        let sfDurableAttempts = 0
        let sfSettledCount = 0
        let releaseSfFirst!: () => void
        const sfFirstGate = new Promise<void>((r) => {
            releaseSfFirst = r
        })
        let resolveSfFirstStarted!: () => void
        const sfFirstStarted = new Promise<void>((r) => {
            resolveSfFirstStarted = r
        })
        const sfHost = new SubAgentHost({
            generateId: () => `sf-id-${++sfIdSeq}`,
            now: () => 24000 + sfIdSeq,
            run: async function* () {
                throw new Error('Never run rejected')
            },
        })
        sfHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onAsyncAgentDurableRecord: async () => {
                sfDurableAttempts += 1
                if (sfDurableAttempts === 1) {
                    resolveSfFirstStarted()
                    await sfFirstGate
                    throw new Error('First durable attempt failed')
                }
                await new Promise((r) => setTimeout(r, 15))
            },
            onAsyncAgentSettled: () => {
                sfSettledCount += 1
            },
        })
        sfHost.hydrate([
            {
                id: 'sa-sf-rej',
                name: 'SfRejWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-sf-rej',
                parentToolCallId: 'tc-sf-rej',
                sessionId: 'sa-sf-rej',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                startHookState: 'rejected',
                errorMessage: 'Blocked',
                createdAt: 100,
                updatedAt: 101,
            },
        ])
        sfHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-sf-rej',
        )
        const c1 = sfHost.resumeSubAgent('sa-sf-rej', { background: true })
        await sfFirstStarted
        const c2 = sfHost.sendMessage('sa-sf-rej', 'Retry 2')
        const c3 = sfHost.spawn('Blocked', {
            name: 'SfRejWorker',
            modelId: model.id,
            parentSessionId: 'sess-sf-rej',
            toolCallId: 'tc-sf-rej',
        })
        await new Promise((r) => setTimeout(r, 10))
        releaseSfFirst()
        await Promise.all([c1, c2, c3])
        // Attempt 1 failed; c2 & c3 MUST serialize into a SINGLE retry (total 2 durable attempts, 1 dispatch)!
        expect(sfDurableAttempts).toBe(2)
        expect(sfSettledCount).toBe(1)

        // Part G: Async sendMessage awaits durable onUserEntry commit (fails & rolls back on persist error)
        //         AND unblocks immediately if stop() fires while getEntries is hung during initial hydration!
        let gIdSeq = 0
        const gRemovedIds: string[] = []
        let gRejectPersist = true
        const gPrompts: string[] = []
        let releaseGTurn!: () => void
        const gTurnGate = new Promise<void>((r) => {
            releaseGTurn = r
        })
        let resolveGTurnStarted!: () => void
        const gTurnStarted = new Promise<void>((r) => {
            resolveGTurnStarted = r
        })
        const gHost = new SubAgentHost({
            generateId: () => `g-id-${++gIdSeq}`,
            now: () => 25000 + gIdSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                gPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                if (p === 'Run G1') {
                    resolveGTurnStarted()
                    await gTurnGate
                }
                const reply: AssistantEntry = {
                    id: `g-a-${gPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 25100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        gHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue' && gRejectPersist) {
                    throw new Error('SQLite write failed')
                }
            },
            onUserEntryRemoved: (_sid, eid) => gRemovedIds.push(eid),
        })
        gHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-g-durable',
        )
        await gHost.spawn('Run G1', {
            name: 'GDurable',
            modelId: model.id,
            parentSessionId: 'sess-g-durable',
            toolCallId: 'tc-g-1',
        })
        await gTurnStarted
        const gAgentId = gHost.list('sess-g-durable')[0]!.id
        const failedSend = await gHost.sendMessage(gAgentId, 'Lost if unpersisted', undefined, {
            toolCallId: 'tc-g-fail',
        })
        expect(failedSend.isError).toBe(true)
        expect(gRemovedIds.length).toBeGreaterThanOrEqual(1)
        gRejectPersist = false
        releaseGTurn()
        await new Promise((r) => setTimeout(r, 30))
        // Unpersisted message MUST NOT have executed!
        expect(gPrompts).toEqual(['Run G1'])

        // Hung getEntries during initial hydration: stop() MUST immediately unblock sendMessage!
        let hIdSeq = 0
        let resolveHungStarted!: () => void
        const hungStarted = new Promise<void>((r) => {
            resolveHungStarted = r
        })
        const hungHost = new SubAgentHost({
            generateId: () => `h-id-${++hIdSeq}`,
            now: () => 26000 + hIdSeq,
            run: async function* () {
                // never reached while getEntries hangs
            },
        })
        hungHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: () => {
                    resolveHungStarted()
                    return new Promise<ConversationEntry[]>(() => {
                        // intentionally never resolves
                    })
                },
            },
            'sess-hung-hyd',
        )
        await hungHost.spawn('Hung task', {
            name: 'HungWorker',
            modelId: model.id,
            parentSessionId: 'sess-hung-hyd',
            toolCallId: 'tc-h-1',
        })
        await hungStarted
        const hungAgentId = hungHost.list('sess-hung-hyd')[0]!.id
        const hungSendP = hungHost.sendMessage(hungAgentId, 'Follow-up on hung')
        await new Promise((r) => setTimeout(r, 10))
        await hungHost.stop(hungAgentId)
        const hungRes = await hungSendP
        expect(hungRes.isError).toBe(true)
        expect((hungRes.content[0] as { text: string }).text).toContain('was stopped')

        // Part H1: New async follow-up turn MUST await durable onUserEntry commit and preserve full record metadata on error
        const beforeFailRecord = { ...gHost.list('sess-g-durable')[0]! }
        expect(typeof beforeFailRecord.completedAt).toBe('number')
        gRejectPersist = true
        const failedNewTurn = await gHost.sendMessage(gAgentId, 'New turn must persist', undefined, {
            toolCallId: 'tc-g-new-fail',
        })
        expect(failedNewTurn.isError).toBe(true)
        const afterFailRecord = gHost.list('sess-g-durable')[0]!
        expect(afterFailRecord.status).toBe(beforeFailRecord.status)
        expect(afterFailRecord.completedAt).toBe(beforeFailRecord.completedAt)
        expect(afterFailRecord.pausedMs).toBe(beforeFailRecord.pausedMs)
        expect(afterFailRecord.executionMode).toBe(beforeFailRecord.executionMode)
        expect(afterFailRecord.triggerOrigin).toBe(beforeFailRecord.triggerOrigin)
        expect(gPrompts).toEqual(['Run G1'])

        // Part H2: Cold resume reads queued UserEntry into persistedQueuedTail while sendMessage awaits
        //          emitUserEntryDurable -> MUST NOT duplicate execution in attached.inbox!
        let h2Seq = 0
        const h2Prompts: string[] = []
        const h2Store: ConversationEntry[] = [
            {
                id: 'h2-u0',
                sessionId: 'sa-h2',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Initial task' }],
            },
        ]
        let releaseH2GetEntries!: () => void
        const h2GetEntriesGate = new Promise<void>((r) => {
            releaseH2GetEntries = r
        })
        let resolveH2GetEntriesStarted!: () => void
        const h2GetEntriesStarted = new Promise<void>((r) => {
            resolveH2GetEntriesStarted = r
        })
        let releaseH2Flush!: () => void
        const h2FlushGate = new Promise<void>((r) => {
            releaseH2Flush = r
        })
        let resolveH2FlushStarted!: () => void
        const h2FlushStarted = new Promise<void>((r) => {
            resolveH2FlushStarted = r
        })
        let resolveH2RunDone!: () => void
        const h2RunDone = new Promise<void>((r) => {
            resolveH2RunDone = r
        })
        const h2Host = new SubAgentHost({
            generateId: () => `h2-id-${++h2Seq}`,
            now: () => 27000 + h2Seq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h2Prompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h2-a-${h2Prompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 27100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'Single follow-up') {
                    resolveH2RunDone()
                }
            },
        })
        h2Host.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue') {
                    // Entry is appended to message store immediately, then flush awaits disk
                    h2Store.push(entry)
                    resolveH2FlushStarted()
                    await h2FlushGate
                }
            },
        })
        h2Host.hydrate([
            {
                id: 'sa-h2',
                name: 'H2Worker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h2',
                sessionId: 'sa-h2',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h2Host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    resolveH2GetEntriesStarted()
                    await h2GetEntriesGate
                    return [...h2Store]
                },
            },
            'sess-h2',
        )
        const h2ResumeP = h2Host.resumeSubAgent('sa-h2', {
            background: true,
        })
        await h2GetEntriesStarted
        // Send follow-up while cold resume is awaiting getEntries
        const h2SendP = h2Host.sendMessage('sa-h2', 'Single follow-up', undefined, {
            toolCallId: 'tc-h2-once',
        })
        await h2FlushStarted
        // Now release getEntries BEFORE flush finishes -> cold resume reads the queued entry & attaches runtime!
        releaseH2GetEntries()
        await new Promise((r) => setTimeout(r, 20))
        // Now finish flush -> MUST NOT push duplicate into attached.inbox!
        releaseH2Flush()
        const h2SendRes = await h2SendP
        expect(h2SendRes.isError).not.toBe(true)
        await h2RunDone
        await h2ResumeP
        await new Promise((r) => setTimeout(r, 30))
        expect(h2Prompts).toEqual(['Initial task', 'Single follow-up'])

        // Part H3: Cold resume getEntries fails (settlePendingStart without cancelled) while sendMessage
        //          awaits durable flush -> sendMessage MUST NOT push into dead pendingStart.inbox!
        let h3Seq = 0
        const h3Prompts: string[] = []
        let h3GetCount = 0
        let releaseH3GetFail!: () => void
        const h3GetFailGate = new Promise<void>((r) => {
            releaseH3GetFail = r
        })
        let resolveH3GetStarted!: () => void
        const h3GetStarted = new Promise<void>((r) => {
            resolveH3GetStarted = r
        })
        let releaseH3Flush!: () => void
        const h3FlushGate = new Promise<void>((r) => {
            releaseH3Flush = r
        })
        let resolveH3FlushStarted!: () => void
        const h3FlushStarted = new Promise<void>((r) => {
            resolveH3FlushStarted = r
        })
        let resolveH3Executed!: () => void
        const h3Executed = new Promise<void>((r) => {
            resolveH3Executed = r
        })
        const h3Host = new SubAgentHost({
            generateId: () => `h3-id-${++h3Seq}`,
            now: () => 28000 + h3Seq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h3Prompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h3-a-${h3Prompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 28100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                resolveH3Executed()
            },
        })
        let h3FirstFlush = true
        h3Host.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue' && h3FirstFlush) {
                    h3FirstFlush = false
                    resolveH3FlushStarted()
                    await h3FlushGate
                }
            },
        })
        h3Host.hydrate([
            {
                id: 'sa-h3',
                name: 'H3Worker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h3',
                sessionId: 'sa-h3',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h3Host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    h3GetCount += 1
                    if (h3GetCount === 1) {
                        resolveH3GetStarted()
                        await h3GetFailGate
                        throw new Error('Cold resume history read failed')
                    }
                    return []
                },
            },
            'sess-h3',
        )
        const h3ResumeP = h3Host.resumeSubAgent('sa-h3', {
            background: true,
        })
        await h3GetStarted
        const h3SendP = h3Host.sendMessage('sa-h3', 'Must not be orphaned')
        await h3FlushStarted
        // Cold resume getEntries fails & calls settlePendingStart WITHOUT setting cancelled!
        releaseH3GetFail()
        await h3ResumeP
        // Now release first flush -> sendMessage detects pendingStart.settled and falls through to a real turn!
        releaseH3Flush()
        const h3Res = await h3SendP
        expect(h3Res.isError).not.toBe(true)
        await h3Executed
        expect(h3Prompts).toEqual(['Must not be orphaned'])

        // Part H4: Controlled-Promise verification of cold-resume handoff timings for follow-up B:
        //   (a) flush fails while A is actively running -> caller gets error, B NEVER executes!
        //   (b) flush fails after getEntries read snapshot containing B while waiting for concurrency slot
        //       -> caller gets error, slot releases, A runs, B NEVER executes, retry executes B ONCE!
        //   (c) stop() called while B flush is in-flight -> caller gets stopped error, B NEVER executes!
        //   (d) flush succeeds while A is actively running -> B executes ONCE and stays in final history!
        //   (e) flush succeeds after A completely finished (explicit aCompleted promise) -> B falls through
        //       to a fresh turn, executes ONCE and stays in final history!
        for (const mode of [
            'fail-while-a-running',
            'fail-during-slot-wait',
            'stop-while-flushing',
            'succeed-while-a-running',
            'succeed-after-a-finished',
        ] as const) {
            let seq = 0
            const prompts: string[] = []
            const history: ConversationEntry[] = [
                {
                    id: `${mode}-u0`,
                    sessionId: `sa-${mode}`,
                    createdAt: 100,
                    kind: 'user',
                    content: [{ type: 'text', text: 'Initial A' }],
                },
            ]
            let releaseGetEntries!: () => void
            const getEntriesGate = new Promise<void>((r) => {
                releaseGetEntries = r
            })
            let resolveGetEntriesStarted!: () => void
            const getEntriesStarted = new Promise<void>((r) => {
                resolveGetEntriesStarted = r
            })
            let resolveFlush!: () => void
            let rejectFlush!: (e: Error) => void
            const flushGate = new Promise<void>((res, rej) => {
                resolveFlush = res
                rejectFlush = rej
            })
            let resolveFlushStarted!: () => void
            const flushStarted = new Promise<void>((r) => {
                resolveFlushStarted = r
            })
            let resolveAStarted!: () => void
            const aStarted = new Promise<void>((r) => {
                resolveAStarted = r
            })
            let releaseAFinish!: () => void
            const aFinishGate = new Promise<void>((r) => {
                releaseAFinish = r
            })
            let resolveAFinished!: () => void
            const aFinished = new Promise<void>((r) => {
                resolveAFinished = r
            })
            let resolveBFinished!: () => void
            const bFinished = new Promise<void>((r) => {
                resolveBFinished = r
            })
            let releaseBlocker!: () => void
            const blockerGate = new Promise<void>((r) => {
                releaseBlocker = r
            })
            let resolveBlockerStarted!: () => void
            const blockerStarted = new Promise<void>((r) => {
                resolveBlockerStarted = r
            })
            let gatedFirstFlush = true
            const host = new SubAgentHost({
                generateId: () => `${mode}-id-${++seq}`,
                now: () => 29000 + seq,
                run: async function* (request) {
                    const txt = request.userEntry.content.find((b) => b.type === 'text')
                    const p = txt && txt.type === 'text' ? txt.text : ''
                    if (p === 'Blocker') {
                        yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                        resolveBlockerStarted()
                        await blockerGate
                        const br: AssistantEntry = {
                            id: `${mode}-blocker-a`,
                            sessionId: request.sessionId,
                            createdAt: 29050,
                            kind: 'assistant',
                            status: 'done',
                            stopReason: 'stop',
                            content: [{ type: 'text', text: 'Blocker done' }],
                        }
                        yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: br }
                        yield {
                            type: 'agent-end',
                            sessionId: request.sessionId,
                            runId: request.runId,
                            entries: [...request.entries, request.userEntry, br],
                        }
                        return
                    }
                    prompts.push(p)
                    yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                    if (p === 'Initial A') {
                        resolveAStarted()
                        if (mode !== 'succeed-after-a-finished') {
                            await aFinishGate
                        }
                    }
                    const reply: AssistantEntry = {
                        id: `${mode}-a-${prompts.length}`,
                        sessionId: request.sessionId,
                        createdAt: 29100,
                        kind: 'assistant',
                        status: 'done',
                        stopReason: 'stop',
                        content: [{ type: 'text', text: `Done ${p}` }],
                    }
                    yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                    const finalEntries = [...request.entries, request.userEntry, reply]
                    history.length = 0
                    history.push(...finalEntries)
                    yield {
                        type: 'agent-end',
                        sessionId: request.sessionId,
                        runId: request.runId,
                        entries: finalEntries,
                    }
                    if (p === 'Initial A') {
                        resolveAFinished()
                    }
                    if (p === 'Follow-up B' || p === 'Follow-up B retried') {
                        resolveBFinished()
                    }
                },
            })
            host.subscribe({
                onStateChange: () => {},
                onEvent: () => {},
                onUserEntry: async (entry) => {
                    if (entry.sessionId === `sa-${mode}` && entry.pendingStatus === 'queue') {
                        history.push(entry)
                        if (gatedFirstFlush) {
                            gatedFirstFlush = false
                            resolveFlushStarted()
                            await flushGate
                        }
                    }
                },
                onUserEntryRemoved: (sid, eid) => {
                    if (sid !== `sa-${mode}`) return
                    const idx = history.findIndex((e) => e.id === eid)
                    if (idx >= 0) history.splice(idx, 1)
                },
            })
            host.hydrate([
                {
                    id: `sa-${mode}`,
                    name: `Worker-${mode}`,
                    color: '#fff',
                    icon: 'sparkle',
                    parentSessionId: `sess-${mode}`,
                    sessionId: `sa-${mode}`,
                    modelId: model.id,
                    status: 'running',
                    executionMode: 'async',
                    triggerOrigin: 'user',
                    createdAt: 100,
                    updatedAt: 100,
                },
            ])
            host.configure(
                {
                    prepared: preparedRun(),
                    codingTools: [readTool],
                    models: [model],
                    executionMode: 'async',
                    subagentsSettings: {
                        enabled: true,
                        maxPerSession: 4,
                        concurrency: mode === 'fail-during-slot-wait' ? 1 : 4,
                        maxDepth: 1,
                    },
                    getEntries: async (sid) => {
                        if (sid !== `sa-${mode}`) return []
                        if (prompts.length === 0) {
                            resolveGetEntriesStarted()
                            await getEntriesGate
                        }
                        return [...history]
                    },
                },
                `sess-${mode}`,
            )

            if (mode === 'fail-during-slot-wait') {
                // Occupy the sole concurrency slot so cold resume reads getEntries then blocks on slot wait!
                await host.spawn('Blocker', {
                    name: 'SlotBlocker',
                    modelId: model.id,
                    parentSessionId: `sess-${mode}`,
                })
                await blockerStarted
            }

            await host.resumeSubAgent(`sa-${mode}`, { background: true })
            await getEntriesStarted
            const sendP = host.sendMessage(`sa-${mode}`, 'Follow-up B', undefined, {
                toolCallId: `tc-${mode}-b`,
            })
            await flushStarted
            // Cold resume now reads snapshot while B is in-flight flushing (history ALREADY has B!)
            releaseGetEntries()

            if (mode === 'fail-while-a-running') {
                await aStarted
                // A is actively running; B flush FAILS -> MUST return error and NEVER execute B!
                rejectFlush(new Error('Disk write failed while A running'))
                const sendRes = await sendP
                expect(sendRes.isError).toBe(true)
                releaseAFinish()
                await aFinished
                await new Promise((r) => setTimeout(r, 30))
                expect(prompts).toEqual(['Initial A'])
            } else if (mode === 'fail-during-slot-wait') {
                await new Promise((r) => setTimeout(r, 20))
                // Cold resume read snapshot & is blocked on slot wait; B flush FAILS!
                rejectFlush(new Error('Disk write failed during slot wait'))
                const sendRes = await sendP
                expect(sendRes.isError).toBe(true)
                // Release slot blocker -> A starts running; retry with the EXACT SAME toolCallId and DISTINCT text WHILE A IS STILL RUNNING!
                // Proves failed 'Follow-up B' did NOT execute AND stale acceptedSendToolCallIds did NOT swallow the retry!
                releaseBlocker()
                await aStarted
                const retryRes = await host.sendMessage(`sa-${mode}`, 'Follow-up B retried', undefined, {
                    toolCallId: `tc-${mode}-b`,
                })
                expect(retryRes.isError).not.toBe(true)
                releaseAFinish()
                await bFinished
                await new Promise((r) => setTimeout(r, 20))
                expect(prompts).toEqual(['Initial A', 'Follow-up B retried'])
            } else if (mode === 'stop-while-flushing') {
                await aStarted
                await host.stop(`sa-${mode}`)
                resolveFlush()
                const sendRes = await sendP
                expect(sendRes.isError).toBe(true)
                expect((sendRes.content[0] as { text: string }).text).toContain('was stopped')
                releaseAFinish()
                await new Promise((r) => setTimeout(r, 30))
                expect(prompts).toEqual(['Initial A'])
            } else if (mode === 'succeed-while-a-running') {
                await aStarted
                resolveFlush()
                const sendRes = await sendP
                expect(sendRes.isError).not.toBe(true)
                releaseAFinish()
                await bFinished
                await new Promise((r) => setTimeout(r, 20))
                expect(prompts).toEqual(['Initial A', 'Follow-up B'])
                const bInHistory = history.filter(
                    (e) =>
                        e.kind === 'user' &&
                        e.content.some((c) => c.type === 'text' && c.text === 'Follow-up B'),
                )
                expect(bInHistory).toHaveLength(1)
            } else {
                // Wait for A's turn AND runtime to finish completely BEFORE B's flush resolves!
                await aFinished
                await new Promise((r) => setTimeout(r, 30))
                resolveFlush()
                const sendRes = await sendP
                expect(sendRes.isError).not.toBe(true)
                await bFinished
                await new Promise((r) => setTimeout(r, 20))
                expect(prompts).toEqual(['Initial A', 'Follow-up B'])
                const bInHistory = history.filter(
                    (e) =>
                        e.kind === 'user' &&
                        e.content.some((c) => c.type === 'text' && c.text === 'Follow-up B'),
                )
                expect(bInHistory).toHaveLength(1)
            }
        }

        // Part H5: Replay of the EXACT SAME toolCallId for an already-committed B while cold resume
        //          is loading history -> MUST deduplicate by normalized parentToolCallId and execute B ONCE!
        let h5Seq = 0
        const h5Prompts: string[] = []
        const h5History: ConversationEntry[] = [
            {
                id: 'h5-u0',
                sessionId: 'sa-h5',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Initial A' }],
            },
            {
                id: 'h5-u1-committed',
                sessionId: 'sa-h5',
                createdAt: 105,
                kind: 'user',
                pendingStatus: 'queue',
                parentToolCallId: 'tc-h5-same',
                content: [{ type: 'text', text: 'Committed B' }],
            },
        ]
        let releaseH5GetEntries!: () => void
        const h5GetEntriesGate = new Promise<void>((r) => {
            releaseH5GetEntries = r
        })
        let resolveH5GetEntriesStarted!: () => void
        const h5GetEntriesStarted = new Promise<void>((r) => {
            resolveH5GetEntriesStarted = r
        })
        let releaseH5Flush!: () => void
        const h5FlushGate = new Promise<void>((r) => {
            releaseH5Flush = r
        })
        let resolveH5FlushStarted!: () => void
        const h5FlushStarted = new Promise<void>((r) => {
            resolveH5FlushStarted = r
        })
        let resolveH5AStarted!: () => void
        const h5AStarted = new Promise<void>((r) => {
            resolveH5AStarted = r
        })
        let releaseH5AFinish!: () => void
        const h5AFinishGate = new Promise<void>((r) => {
            releaseH5AFinish = r
        })
        let resolveH5BDone!: () => void
        const h5BDone = new Promise<void>((r) => {
            resolveH5BDone = r
        })
        const h5Host = new SubAgentHost({
            generateId: () => `h5-id-${++h5Seq}`,
            now: () => 30000 + h5Seq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h5Prompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                if (p === 'Initial A') {
                    resolveH5AStarted()
                    await h5AFinishGate
                }
                const reply: AssistantEntry = {
                    id: `h5-a-${h5Prompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 30100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                const finalEntries = [...request.entries, request.userEntry, reply]
                h5History.length = 0
                h5History.push(...finalEntries)
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: finalEntries,
                }
                if (p === 'Committed B') {
                    resolveH5BDone()
                }
            },
        })
        h5Host.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue') {
                    h5History.push(entry)
                    resolveH5FlushStarted()
                    await h5FlushGate
                }
            },
            onUserEntryRemoved: (_sid, eid) => {
                const idx = h5History.findIndex((e) => e.id === eid)
                if (idx >= 0) h5History.splice(idx, 1)
            },
        })
        h5Host.hydrate([
            {
                id: 'sa-h5',
                name: 'H5Worker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h5',
                sessionId: 'sa-h5',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h5Host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    resolveH5GetEntriesStarted()
                    await h5GetEntriesGate
                    return [...h5History]
                },
            },
            'sess-h5',
        )
        await h5Host.resumeSubAgent('sa-h5', { background: true })
        await h5GetEntriesStarted
        // Replay with the EXACT SAME toolCallId while cold resume is still awaiting getEntries!
        const h5ReplayP = h5Host.sendMessage('sa-h5', 'Committed B', undefined, {
            toolCallId: 'tc-h5-same',
        })
        await h5FlushStarted
        // Release getEntries -> cold resume filters out the in-flight replay, keeps h5-u1-committed, attaches runtime!
        releaseH5GetEntries()
        await h5AStarted
        // Now replay flush finishes while runtime is attached -> MUST deduplicate by normalized parentToolCallId!
        releaseH5Flush()
        const h5ReplayRes = await h5ReplayP
        expect(h5ReplayRes.isError).not.toBe(true)
        releaseH5AFinish()
        await h5BDone
        await new Promise((r) => setTimeout(r, 30))
        expect(h5Prompts).toEqual(['Initial A', 'Committed B'])
        const bEntries = h5History.filter(
            (e) => e.kind === 'user' && e.content.some((c) => c.type === 'text' && c.text === 'Committed B'),
        )
        expect(bEntries).toHaveLength(1)

        // Part H6a: Failed live durable send on an internal-origin running subagent MUST NOT mutate triggerOrigin to 'user'!
        let h6Seq = 0
        let releaseH6Turn!: () => void
        const h6TurnGate = new Promise<void>((r) => {
            releaseH6Turn = r
        })
        let resolveH6Started!: () => void
        const h6Started = new Promise<void>((r) => {
            resolveH6Started = r
        })
        const h6Host = new SubAgentHost({
            generateId: () => `h6-id-${++h6Seq}`,
            now: () => 31000 + h6Seq,
            run: async function* (request) {
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                resolveH6Started()
                await h6TurnGate
                const reply: AssistantEntry = {
                    id: 'h6-a-1',
                    sessionId: request.sessionId,
                    createdAt: 31100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'Internal done' }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
            },
        })
        h6Host.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue') {
                    throw new Error('Flush failed for user follow-up')
                }
            },
        })
        h6Host.setParentContext({
            sessionId: 'sess-h6-origin',
            runId: 'run-h6-1',
            turnVisibility: 'internal',
        })
        h6Host.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-h6-origin',
        )
        await h6Host.spawn('Internal task', {
            name: 'InternalWorker',
            modelId: model.id,
            parentSessionId: 'sess-h6-origin',
        })
        await h6Started
        const h6AgentId = h6Host.list('sess-h6-origin')[0]!.id
        expect(h6Host.list('sess-h6-origin')[0]?.triggerOrigin).toBe('internal')
        // Switch parent context to user-visible before sending the failing follow-up
        h6Host.setParentContext({
            sessionId: 'sess-h6-origin',
            runId: 'run-h6-2',
            turnVisibility: 'visible',
        })
        const h6FailRes = await h6Host.sendMessage(h6AgentId, 'User follow-up fails', undefined, {
            parentSessionId: 'sess-h6-origin',
        })
        expect(h6FailRes.isError).toBe(true)
        // triggerOrigin MUST remain 'internal' because the user follow-up failed persistence!
        expect(h6Host.list('sess-h6-origin')[0]?.triggerOrigin).toBe('internal')
        releaseH6Turn()

        // Part H6b: Committed async follow-up in pendingStart.inbox MUST NOT be deleted when cold resume getEntries() fails!
        let h6bSeq = 0
        const h6bRemoved: string[] = []
        const h6bHistory: ConversationEntry[] = []
        let releaseH6bGetFail!: () => void
        const h6bGetFailGate = new Promise<void>((r) => {
            releaseH6bGetFail = r
        })
        let resolveH6bGetStarted!: () => void
        const h6bGetStarted = new Promise<void>((r) => {
            resolveH6bGetStarted = r
        })
        const h6bHost = new SubAgentHost({
            generateId: () => `h6b-id-${++h6bSeq}`,
            now: () => 32000 + h6bSeq,
            run: async function* () {},
        })
        h6bHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                h6bHistory.push(entry)
            },
            onUserEntryRemoved: (_sid, eid) => {
                h6bRemoved.push(eid)
                const idx = h6bHistory.findIndex((e) => e.id === eid)
                if (idx >= 0) h6bHistory.splice(idx, 1)
            },
        })
        h6bHost.hydrate([
            {
                id: 'sa-h6b',
                name: 'H6bWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h6b',
                sessionId: 'sa-h6b',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h6bHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    resolveH6bGetStarted()
                    await h6bGetFailGate
                    throw new Error('Temporary read failure')
                },
            },
            'sess-h6b',
        )
        const h6bResumeP = h6bHost.resumeSubAgent('sa-h6b', { background: true })
        await h6bGetStarted
        // B commits durably into pendingStart.inbox and caller receives success BEFORE getEntries fails!
        const h6bSendRes = await h6bHost.sendMessage('sa-h6b', 'Committed before read fail', undefined, {
            toolCallId: 'tc-h6b-1',
        })
        expect(h6bSendRes.isError).not.toBe(true)
        expect(h6bHistory).toHaveLength(1)
        // Now getEntries fails -> MUST NOT delete the committed follow-up from h6bHistory!
        releaseH6bGetFail()
        await h6bResumeP
        await new Promise((r) => setTimeout(r, 20))
        expect(h6bRemoved).toEqual([])
        expect(h6bHistory).toHaveLength(1)

        // Part H6c: Disk already has committed Original B (parentToolCallId='tc-h6c-same');
        //           during resume #1 getEntries(), a replay with the same toolCallId commits durably,
        //           then resume #1 getEntries() fails -> both entries stay on disk;
        //           resume #2 MUST deduplicate committedPersistedQueuedTail by parentToolCallId
        //           and execute ONLY ['Initial A', 'Original B'] once!
        let h6cSeq = 0
        const h6cPrompts: string[] = []
        const h6cHistory: ConversationEntry[] = [
            {
                id: 'h6c-u0',
                sessionId: 'sa-h6c',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Initial A' }],
            },
            {
                id: 'h6c-u1-original',
                sessionId: 'sa-h6c',
                createdAt: 105,
                kind: 'user',
                pendingStatus: 'queue',
                parentToolCallId: 'tc-h6c-same',
                content: [{ type: 'text', text: 'Original B' }],
            },
        ]
        let h6cGetCount = 0
        let releaseH6cGet1!: () => void
        const h6cGet1Gate = new Promise<void>((r) => {
            releaseH6cGet1 = r
        })
        let resolveH6cGet1Started!: () => void
        const h6cGet1Started = new Promise<void>((r) => {
            resolveH6cGet1Started = r
        })
        let resolveH6cOrigBDone!: () => void
        const h6cOrigBDone = new Promise<void>((r) => {
            resolveH6cOrigBDone = r
        })
        const h6cHost = new SubAgentHost({
            generateId: () => `h6c-id-${++h6cSeq}`,
            now: () => 33000 + h6cSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h6cPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h6c-a-${h6cPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 33100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                const finalEntries = [...request.entries, request.userEntry, reply]
                h6cHistory.length = 0
                h6cHistory.push(...finalEntries)
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: finalEntries,
                }
                if (p === 'Original B') {
                    resolveH6cOrigBDone()
                }
            },
        })
        h6cHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue') {
                    h6cHistory.push(entry)
                }
            },
            onUserEntryRemoved: (_sid, eid) => {
                const idx = h6cHistory.findIndex((e) => e.id === eid)
                if (idx >= 0) h6cHistory.splice(idx, 1)
            },
        })
        h6cHost.hydrate([
            {
                id: 'sa-h6c',
                name: 'H6cWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h6c',
                sessionId: 'sa-h6c',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h6cHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    h6cGetCount += 1
                    if (h6cGetCount === 1) {
                        resolveH6cGet1Started()
                        await h6cGet1Gate
                        throw new Error('Resume #1 read failed')
                    }
                    return [...h6cHistory]
                },
            },
            'sess-h6c',
        )
        const h6cResume1 = h6cHost.resumeSubAgent('sa-h6c', { background: true })
        await h6cGet1Started
        // Replay with same toolCallId commits durably while resume #1 getEntries is blocked
        const h6cReplayRes = await h6cHost.sendMessage('sa-h6c', 'Replay B', undefined, {
            toolCallId: 'tc-h6c-same',
        })
        expect(h6cReplayRes.isError).not.toBe(true)
        // Resume #1 fails getEntries -> both entries remain on disk
        releaseH6cGet1()
        await h6cResume1
        await new Promise((r) => setTimeout(r, 20))
        expect(h6cHistory.filter((e) => e.kind === 'user' && e.pendingStatus === 'queue')).toHaveLength(2)
        // Resume #2 loads both entries from disk -> MUST deduplicate by parentToolCallId and run ONLY Original B!
        await h6cHost.resumeSubAgent('sa-h6c', { background: true })
        await h6cOrigBDone
        await new Promise((r) => setTimeout(r, 30))
        expect(h6cPrompts).toEqual(['Initial A', 'Original B'])

        // Part H7a: Head-of-queue duplicate replay after an already-completed Original B:
        //           History is [Original B (parentToolCallId='tc-h7a'), Done Assistant Reply, Replay B (pendingStatus='queue', parentToolCallId='tc-h7a')]
        //           resumeSubAgent MUST strip Replay B BEFORE shifting userEntry and terminate cleanly WITHOUT re-running Original B!
        const h7aPrompts: string[] = []
        const h7aRemoved: string[] = []
        const h7aSettled: Array<{ resultText: string }> = []
        let releaseH7aPersist!: () => void
        const h7aPersistGate = new Promise<void>((r) => {
            releaseH7aPersist = r
        })
        let resolveH7aPersistStarted!: () => void
        const h7aPersistStarted = new Promise<void>((r) => {
            resolveH7aPersistStarted = r
        })
        let resolveH7aCDone!: () => void
        const h7aCDone = new Promise<void>((r) => {
            resolveH7aCDone = r
        })
        const h7aHistory: ConversationEntry[] = [
            {
                id: 'h7a-u1',
                sessionId: 'sa-h7a',
                createdAt: 100,
                kind: 'user',
                parentToolCallId: 'tc-h7a',
                content: [{ type: 'text', text: 'Original B' }],
            },
            {
                id: 'h7a-a1',
                sessionId: 'sa-h7a',
                createdAt: 105,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                completedAt: 106,
                content: [{ type: 'text', text: 'Original B already done' }],
            },
            {
                id: 'h7a-u2-replay',
                sessionId: 'sa-h7a',
                createdAt: 110,
                kind: 'user',
                pendingStatus: 'queue',
                parentToolCallId: 'tc-h7a',
                content: [{ type: 'text', text: 'Replay B' }],
            },
        ]
        let h7aGen = 0
        const h7aHost = new SubAgentHost({
            generateId: () => `h7a-gen-${++h7aGen}`,
            now: () => 34000 + h7aGen,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h7aPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h7a-a-c-${h7aPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 34100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'Fresh message C') resolveH7aCDone()
            },
        })
        let h7aFirstDurable = true
        h7aHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntryRemoved: (_sid, eid) => {
                h7aRemoved.push(eid)
            },
            onAsyncAgentDurableRecord: async () => {
                if (h7aFirstDurable) {
                    h7aFirstDurable = false
                    resolveH7aPersistStarted()
                    await h7aPersistGate
                }
            },
            onAsyncAgentSettled: (ev) => {
                h7aSettled.push(ev)
            },
        })
        h7aHost.hydrate([
            {
                id: 'sa-h7a',
                name: 'H7aWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h7a',
                sessionId: 'sa-h7a',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h7aHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [...h7aHistory],
            },
            'sess-h7a',
        )
        await h7aHost.resumeSubAgent('sa-h7a', { background: true })
        await h7aPersistStarted
        // Second resumeSubAgent arriving while B's callback is still persisting MUST join and NOT re-run Original B!
        await h7aHost.resumeSubAgent('sa-h7a', { background: true })
        expect(h7aPrompts).toEqual([])
        // While terminal callback persistence is in-flight, sendMessage C arrives -> starts a real turn and COMPLETES BEFORE B's callback resolves!
        const h7aCRes = await h7aHost.sendMessage('sa-h7a', 'Fresh message C')
        expect(h7aCRes.isError).not.toBe(true)
        await h7aCDone
        await new Promise((r) => setTimeout(r, 20))
        const cRecordBeforeBFinishes = { ...h7aHost.list('sess-h7a')[0]! }
        expect(cRecordBeforeBFinishes.lastMessage).toBe('Done Fresh message C')
        // A second resumeSubAgent arriving AFTER C completed (while B's callback is STILL persisting)
        // with B's old snapshot MUST join activeFinalizingResumes and NEVER re-run Original B!
        await h7aHost.resumeSubAgent('sa-h7a', {
            background: true,
            entries: [h7aHistory[0]!, h7aHistory[1]!],
        })
        await new Promise((r) => setTimeout(r, 20))
        expect(h7aPrompts).toEqual(['Fresh message C'])
        // Now B's callback persistence finishes AFTER C already completed -> MUST NOT overwrite C's lastMessage/completedAt!
        releaseH7aPersist()
        await new Promise((r) => setTimeout(r, 30))
        expect(h7aPrompts).toEqual(['Fresh message C'])
        expect(h7aRemoved).toEqual(['h7a-u2-replay'])
        expect(h7aHost.list('sess-h7a')[0]?.lastMessage).toBe('Done Fresh message C')
        expect(h7aHost.list('sess-h7a')[0]?.completedAt).toBe(cRecordBeforeBFinishes.completedAt)
        // Turn 1's settled callback MUST carry the extracted assistant text 'Original B already done'!
        expect(h7aSettled.some((e) => e.resultText === 'Original B already done')).toBe(true)

        // Part H7a-1slot: Under concurrency=1, B's callback resolves WHILE C is flushing durable prompt ->
        //                 C MUST NOT deadlock in 'queued' by counting itself as the sole slot holder!
        let h7sSeq = 0
        const h7sPrompts: string[] = []
        let releaseH7sBPersist!: () => void
        const h7sBPersistGate = new Promise<void>((r) => {
            releaseH7sBPersist = r
        })
        let resolveH7sBPersistStarted!: () => void
        const h7sBPersistStarted = new Promise<void>((r) => {
            resolveH7sBPersistStarted = r
        })
        let releaseH7sCFlush!: () => void
        const h7sCFlushGate = new Promise<void>((r) => {
            releaseH7sCFlush = r
        })
        let resolveH7sCFlushStarted!: () => void
        const h7sCFlushStarted = new Promise<void>((r) => {
            resolveH7sCFlushStarted = r
        })
        let resolveH7sCDone!: () => void
        const h7sCDone = new Promise<void>((r) => {
            resolveH7sCDone = r
        })
        const h7sHost = new SubAgentHost({
            generateId: () => `h7s-gen-${++h7sSeq}`,
            now: () => 34200 + h7sSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h7sPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h7s-a-${h7sPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 34250,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'Single-slot C') resolveH7sCDone()
            },
        })
        let h7sFirstDurable = true
        let h7sFirstFlush = true
        h7sHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue' && h7sFirstFlush) {
                    h7sFirstFlush = false
                    resolveH7sCFlushStarted()
                    await h7sCFlushGate
                }
            },
            onAsyncAgentDurableRecord: async () => {
                if (h7sFirstDurable) {
                    h7sFirstDurable = false
                    resolveH7sBPersistStarted()
                    await h7sBPersistGate
                }
            },
        })
        h7sHost.hydrate([
            {
                id: 'sa-h7s',
                name: 'H7sWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h7s',
                sessionId: 'sa-h7s',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h7sHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 1, concurrency: 1, maxDepth: 1 },
                getEntries: async () => [
                    { ...h7aHistory[0]!, sessionId: 'sa-h7s' },
                    { ...h7aHistory[1]!, sessionId: 'sa-h7s' },
                    { ...h7aHistory[2]!, sessionId: 'sa-h7s' },
                ],
            },
            'sess-h7s',
        )
        await h7sHost.resumeSubAgent('sa-h7s', { background: true })
        await h7sBPersistStarted
        const h7sSendCP = h7sHost.sendMessage('sa-h7s', 'Single-slot C')
        await h7sCFlushStarted
        // B finishes callback persistence WHILE C is still flushing!
        releaseH7sBPersist()
        await new Promise((r) => setTimeout(r, 20))
        // Now C finishes flushing -> MUST run immediately (NOT deadlock in queued)!
        releaseH7sCFlush()
        const h7sCRes = await h7sSendCP
        expect(h7sCRes.isError).not.toBe(true)
        await h7sCDone
        expect(h7sPrompts).toEqual(['Single-slot C'])

        // Part H7a-concurrent-CD: Concurrent C & D both see existingClosingPending while B's callback persists ->
        //                         C commits first (still awaiting getEntries), then D commits -> D MUST queue into C's inbox
        //                         (NOT overwrite C's pendingStart), so BOTH C and D execute in FIFO order!
        let h7cdSeq = 0
        const h7cdPrompts: string[] = []
        const h7cdCapturedPriorEntries: ConversationEntry[][] = []
        const h7cdStoreEntries: ConversationEntry[] = []
        let releaseH7cdBPersist!: () => void
        const h7cdBPersistGate = new Promise<void>((r) => {
            releaseH7cdBPersist = r
        })
        let resolveH7cdBPersistStarted!: () => void
        const h7cdBPersistStarted = new Promise<void>((r) => {
            resolveH7cdBPersistStarted = r
        })
        let releaseH7cdCFlush!: () => void
        const h7cdCFlushGate = new Promise<void>((r) => {
            releaseH7cdCFlush = r
        })
        let resolveH7cdCFlushStarted!: () => void
        const h7cdCFlushStarted = new Promise<void>((r) => {
            resolveH7cdCFlushStarted = r
        })
        let releaseH7cdDFlush!: () => void
        const h7cdDFlushGate = new Promise<void>((r) => {
            releaseH7cdDFlush = r
        })
        let resolveH7cdDFlushStarted!: () => void
        const h7cdDFlushStarted = new Promise<void>((r) => {
            resolveH7cdDFlushStarted = r
        })
        let releaseH7cdCGetEntries!: () => void
        const h7cdCGetEntriesGate = new Promise<void>((r) => {
            releaseH7cdCGetEntries = r
        })
        let resolveH7cdCGetEntriesStarted!: () => void
        const h7cdCGetEntriesStarted = new Promise<void>((r) => {
            resolveH7cdCGetEntriesStarted = r
        })
        let resolveH7cdDDone!: () => void
        const h7cdDDone = new Promise<void>((r) => {
            resolveH7cdDDone = r
        })
        const h7cdHost = new SubAgentHost({
            generateId: () => `h7cd-gen-${++h7cdSeq}`,
            now: () => 34400 + h7cdSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h7cdPrompts.push(p)
                h7cdCapturedPriorEntries.push([...request.entries])
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h7cd-a-${h7cdPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 34450,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'Concurrent D') resolveH7cdDDone()
            },
        })
        let h7cdFirstDurable = true
        let h7cdGetCount = 0
        h7cdHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus !== 'queue') return
                h7cdStoreEntries.push(entry)
                const txt = entry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                if (p === 'Concurrent C') {
                    resolveH7cdCFlushStarted()
                    await h7cdCFlushGate
                } else if (p === 'Concurrent D') {
                    resolveH7cdDFlushStarted()
                    await h7cdDFlushGate
                }
            },
            onAsyncAgentDurableRecord: async () => {
                if (h7cdFirstDurable) {
                    h7cdFirstDurable = false
                    resolveH7cdBPersistStarted()
                    await h7cdBPersistGate
                }
            },
        })
        h7cdHost.hydrate([
            {
                id: 'sa-h7cd',
                name: 'H7cdWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h7cd',
                sessionId: 'sa-h7cd',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h7cdHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    h7cdGetCount += 1
                    if (h7cdGetCount === 1) {
                        return [
                            { ...h7aHistory[0]!, sessionId: 'sa-h7cd' },
                            { ...h7aHistory[1]!, sessionId: 'sa-h7cd' },
                            { ...h7aHistory[2]!, sessionId: 'sa-h7cd' },
                        ]
                    }
                    if (h7cdGetCount === 2) {
                        resolveH7cdCGetEntriesStarted()
                        await h7cdCGetEntriesGate
                        // Return in-memory store snapshot that ALREADY contains uncommitted D!
                        return [...h7cdStoreEntries]
                    }
                    return []
                },
            },
            'sess-h7cd',
        )
        await h7cdHost.resumeSubAgent('sa-h7cd', { background: true })
        await h7cdBPersistStarted
        // Both C and D start while B's existingClosingPending is active!
        const h7cdCP = h7cdHost.sendMessage('sa-h7cd', 'Concurrent C')
        const h7cdDP = h7cdHost.sendMessage('sa-h7cd', 'Concurrent D')
        await Promise.all([h7cdCFlushStarted, h7cdDFlushStarted])
        // C commits first and starts awaiting getEntries!
        releaseH7cdCFlush()
        expect((await h7cdCP).isError).not.toBe(true)
        await h7cdCGetEntriesStarted
        // Overwrite global config with an unrelated parent session BEFORE D hands off to C and calls releaseRunConfig()!
        // Proves stack-based activeAgentConfigs keeps C's pinned config intact when D releases its own pin!
        h7cdHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [],
            },
            'unrelated-other-session',
        )
        // Now D commits while C is awaiting getEntries -> D MUST queue into C's inbox (NOT overwrite C or drop C's config)!
        releaseH7cdDFlush()
        expect((await h7cdDP).isError).not.toBe(true)
        releaseH7cdCGetEntries()
        releaseH7cdBPersist()
        await h7cdDDone
        await new Promise((r) => setTimeout(r, 20))
        expect(h7cdPrompts).toEqual(['Concurrent C', 'Concurrent D'])
        // C's request.entries MUST NOT have leaked pending/uncommitted D!
        const cPriorHasD = (h7cdCapturedPriorEntries[0] ?? []).some(
            (e) => e.kind === 'user' && e.content.some((b) => b.type === 'text' && b.text === 'Concurrent D'),
        )
        expect(cPriorHasD).toBe(false)

        // Part H7a-deferred-1slot: Under concurrency=1, Turn 1 fails durable callback persist (leaving status='running')
        //                          while C chains behind prevRunChain -> delayed isSlotOverLimit MUST exclude resolvedId
        //                          so C runs immediately instead of deadlocking in 'queued'!
        let h7dSeq = 0
        const h7dPrompts: string[] = []
        let releaseH7dT1Fail!: () => void
        const h7dT1FailGate = new Promise<void>((r) => {
            releaseH7dT1Fail = r
        })
        let resolveH7dT1PersistStarted!: () => void
        const h7dT1PersistStarted = new Promise<void>((r) => {
            resolveH7dT1PersistStarted = r
        })
        let resolveH7dCDone!: () => void
        const h7dCDone = new Promise<void>((r) => {
            resolveH7dCDone = r
        })
        const h7dHost = new SubAgentHost({
            generateId: () => `h7d-gen-${++h7dSeq}`,
            now: () => 34600 + h7dSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h7dPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h7d-a-${h7dPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 34650,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'Deferred 1-slot C') resolveH7dCDone()
            },
        })
        let h7dFailFirstPersist = true
        h7dHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onAsyncAgentDurableRecord: async () => {
                if (h7dFailFirstPersist) {
                    h7dFailFirstPersist = false
                    resolveH7dT1PersistStarted()
                    await h7dT1FailGate
                    throw new Error('Turn 1 callback persist failed')
                }
            },
        })
        h7dHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 1, concurrency: 1, maxDepth: 1 },
                getEntries: async () => [],
            },
            'sess-h7d',
        )
        await h7dHost.spawn('Turn 1', {
            name: 'H7dWorker',
            modelId: model.id,
            parentSessionId: 'sess-h7d',
        })
        await h7dT1PersistStarted
        const h7dAgentId = h7dHost.list('sess-h7d')[0]!.id
        // Turn 1 closed acceptingInbox and is persisting callback -> C chains behind prevRunChain!
        const h7dCRes = await h7dHost.sendMessage(h7dAgentId, 'Deferred 1-slot C')
        expect(h7dCRes.isError).not.toBe(true)
        // Turn 1's durable persist FAILS (leaving status='running'!) -> C wakes up from prevRunChain
        // and MUST NOT block itself in delayed isSlotOverLimit under concurrency=1!
        releaseH7dT1Fail()
        await h7dCDone
        expect(h7dPrompts).toEqual(['Turn 1', 'Deferred 1-slot C'])

        // Part H7a-stop: stop() during onlyDuplicateReplaysRemained callback persistence MUST revoke the persisted callback!
        const h7aCancelled: unknown[] = []
        const h7aDispatchedAfterStop: unknown[] = []
        let releaseH7aStopPersist!: () => void
        const h7aStopPersistGate = new Promise<void>((r) => {
            releaseH7aStopPersist = r
        })
        let resolveH7aStopPersistStarted!: () => void
        const h7aStopPersistStarted = new Promise<void>((r) => {
            resolveH7aStopPersistStarted = r
        })
        const h7aStopHost = new SubAgentHost({
            generateId: () => 'h7a-stop-gen',
            now: () => 34500,
            run: async function* () {},
        })
        h7aStopHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onAsyncAgentDurableRecord: async () => {
                resolveH7aStopPersistStarted()
                await h7aStopPersistGate
            },
            onAsyncAgentDurableCancel: (ev) => {
                h7aCancelled.push(ev)
            },
            onAsyncAgentSettled: (ev) => {
                h7aDispatchedAfterStop.push(ev)
            },
        })
        h7aStopHost.hydrate([
            {
                id: 'sa-h7a-stop',
                name: 'H7aStopWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h7a-stop',
                sessionId: 'sa-h7a-stop',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h7aStopHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [
                    { ...h7aHistory[0]!, sessionId: 'sa-h7a-stop' },
                    { ...h7aHistory[1]!, sessionId: 'sa-h7a-stop' },
                    { ...h7aHistory[2]!, sessionId: 'sa-h7a-stop' },
                ],
            },
            'sess-h7a-stop',
        )
        await h7aStopHost.resumeSubAgent('sa-h7a-stop', { background: true })
        await h7aStopPersistStarted
        await h7aStopHost.stop('sa-h7a-stop')
        releaseH7aStopPersist()
        await new Promise((r) => setTimeout(r, 30))
        expect(h7aCancelled).toHaveLength(1)
        expect(h7aDispatchedAfterStop).toHaveLength(0)
        expect(h7aStopHost.list('sess-h7a-stop')[0]?.status).toBe('aborted')

        // Part H7a-stop-hung-resume: If onAsyncAgentDurableRecord hangs forever and user calls stop(),
        //                            activeFinalizingResumes MUST be cleared immediately so a fresh resumeSubAgent runs!
        const h7HungPrompts: string[] = []
        let resolveH7HungPersistStarted!: () => void
        const h7HungPersistStarted = new Promise<void>((r) => {
            resolveH7HungPersistStarted = r
        })
        let resolveH7HungResumed!: () => void
        const h7HungResumed = new Promise<void>((r) => {
            resolveH7HungResumed = r
        })
        const h7HungHost = new SubAgentHost({
            generateId: () => 'h7-hung-gen',
            now: () => 34700,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h7HungPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: 'h7-hung-a-1',
                    sessionId: request.sessionId,
                    createdAt: 34710,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'Resumed after stop' }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                resolveH7HungResumed()
            },
        })
        let h7HungFirstPersist = true
        h7HungHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onAsyncAgentDurableRecord: () => {
                if (h7HungFirstPersist) {
                    h7HungFirstPersist = false
                    resolveH7HungPersistStarted()
                    return new Promise<void>(() => {
                        // intentionally never resolves
                    })
                }
                return Promise.resolve()
            },
        })
        h7HungHost.hydrate([
            {
                id: 'sa-h7-hung',
                name: 'H7HungWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h7-hung',
                sessionId: 'sa-h7-hung',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        let h7HungGetCount = 0
        h7HungHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    h7HungGetCount += 1
                    if (h7HungGetCount === 1) {
                        return [
                            { ...h7aHistory[0]!, sessionId: 'sa-h7-hung' },
                            { ...h7aHistory[1]!, sessionId: 'sa-h7-hung' },
                            { ...h7aHistory[2]!, sessionId: 'sa-h7-hung' },
                        ]
                    }
                    return [
                        {
                            id: 'h7-hung-u-new',
                            sessionId: 'sa-h7-hung',
                            createdAt: 200,
                            kind: 'user',
                            content: [{ type: 'text', text: 'Fresh resumed work' }],
                        },
                    ]
                },
            },
            'sess-h7-hung',
        )
        await h7HungHost.resumeSubAgent('sa-h7-hung', { background: true })
        await h7HungPersistStarted
        await h7HungHost.stop('sa-h7-hung')
        // Switch parent session to a brand-new config AFTER stop() -> hung finalize's old config pin MUST have been released!
        h7HungHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [
                    {
                        id: 'h7-hung-u-new-cfg',
                        sessionId: 'sa-h7-hung',
                        createdAt: 250,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Fresh work from updated parent config' }],
                    },
                ],
            },
            'sess-h7-hung',
        )
        // Explicit resume AFTER stop() without explicit config MUST start immediately AND use the new parent config!
        await h7HungHost.resumeSubAgent('sa-h7-hung', { background: true })
        await h7HungResumed
        expect(h7HungPrompts).toEqual(['Fresh work from updated parent config'])

        // Part H7b: External caller pre-captures options.entries snapshot while B is flushing (activeResumeHistoryReads === 0),
        //           then B flush fails and rolls back, then caller passes stale options.entries to resumeSubAgent
        //           -> rolled-back B MUST be filtered out and NEVER executed!
        let h7bSeq = 0
        const h7bPrompts: string[] = []
        const h7bStore: ConversationEntry[] = [
            {
                id: 'h7b-u0',
                sessionId: 'sa-h7b',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Initial A' }],
            },
        ]
        let rejectH7bFlush!: (e: Error) => void
        const h7bFlushGate = new Promise<void>((_res, rej) => {
            rejectH7bFlush = rej
        })
        let resolveH7bFlushStarted!: () => void
        const h7bFlushStarted = new Promise<void>((r) => {
            resolveH7bFlushStarted = r
        })
        let resolveH7bADone!: () => void
        const h7bADone = new Promise<void>((r) => {
            resolveH7bADone = r
        })
        const h7bHost = new SubAgentHost({
            generateId: () => `h7b-id-${++h7bSeq}`,
            now: () => 35000 + h7bSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h7bPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h7b-a-${h7bPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 35100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'Initial A') resolveH7bADone()
            },
        })
        h7bHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue') {
                    h7bStore.push(entry)
                    resolveH7bFlushStarted()
                    await h7bFlushGate
                }
            },
            onUserEntryRemoved: (_sid, eid) => {
                const idx = h7bStore.findIndex((e) => e.id === eid)
                if (idx >= 0) h7bStore.splice(idx, 1)
            },
        })
        h7bHost.hydrate([
            {
                id: 'sa-h7b',
                name: 'H7bWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h7b',
                sessionId: 'sa-h7b',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
                completedAt: 100,
            },
        ])
        h7bHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [...h7bStore],
            },
            'sess-h7b',
        )
        const h7bSendP = h7bHost.sendMessage('sa-h7b', 'Rolled-back B', undefined, {
            toolCallId: 'tc-h7b-fail',
        })
        await h7bFlushStarted
        // External caller pre-captures snapshot containing uncommitted B while activeResumeHistoryReads === 0!
        const stalePreCapturedSnapshot = [...h7bStore]
        expect(stalePreCapturedSnapshot).toHaveLength(2)
        rejectH7bFlush(new Error('Flush failed'))
        const h7bSendRes = await h7bSendP
        expect(h7bSendRes.isError).toBe(true)
        // Caller now invokes resumeSubAgent with the stale pre-captured options.entries snapshot!
        await h7bHost.resumeSubAgent('sa-h7b', {
            background: true,
            entries: stalePreCapturedSnapshot,
        })
        await h7bADone
        await new Promise((r) => setTimeout(r, 30))
        expect(h7bPrompts).toEqual(['Initial A'])

        // Part H8a: C reads getEntries snapshot (including runUntilIdle fallback when first getEntries fails)
        //           WHILE D is still uncommitted/in-flight, THEN D flush FAILS -> C's request.entries MUST NOT contain D!
        let h8aSeq = 0
        const h8aCapturedEntries: ConversationEntry[][] = []
        const h8aStore: ConversationEntry[] = [
            {
                id: 'h8a-u0',
                sessionId: 'sa-h8a',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Prior turn' }],
            },
            {
                id: 'h8a-a0',
                sessionId: 'sa-h8a',
                createdAt: 105,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Prior reply' }],
            },
        ]
        let releaseH8aBPersist!: () => void
        const h8aBPersistGate = new Promise<void>((r) => {
            releaseH8aBPersist = r
        })
        let resolveH8aBPersistStarted!: () => void
        const h8aBPersistStarted = new Promise<void>((r) => {
            resolveH8aBPersistStarted = r
        })
        let rejectH8aDFlush!: (e: Error) => void
        const h8aDFlushGate = new Promise<void>((_res, rej) => {
            rejectH8aDFlush = rej
        })
        let resolveH8aDFlushStarted!: () => void
        const h8aDFlushStarted = new Promise<void>((r) => {
            resolveH8aDFlushStarted = r
        })
        let resolveH8aCDone!: () => void
        const h8aCDone = new Promise<void>((r) => {
            resolveH8aCDone = r
        })
        let h8aGetCalls = 0
        const h8aHost = new SubAgentHost({
            generateId: () => `h8a-id-${++h8aSeq}`,
            now: () => 36000 + h8aSeq,
            run: async function* (request) {
                h8aCapturedEntries.push([...request.entries])
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: 'h8a-a-c',
                    sessionId: request.sessionId,
                    createdAt: 36100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'C done' }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                resolveH8aCDone()
            },
        })
        let h8aFirstDurable = true
        h8aHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus !== 'queue') return
                h8aStore.push(entry)
                const txt = entry.content.find((b) => b.type === 'text')
                if (txt && txt.type === 'text' && txt.text === 'Uncommitted failing D') {
                    resolveH8aDFlushStarted()
                    await h8aDFlushGate
                }
            },
            onUserEntryRemoved: (_sid, eid) => {
                const idx = h8aStore.findIndex((e) => e.id === eid)
                if (idx >= 0) h8aStore.splice(idx, 1)
            },
            onAsyncAgentDurableRecord: async () => {
                if (h8aFirstDurable) {
                    h8aFirstDurable = false
                    resolveH8aBPersistStarted()
                    await h8aBPersistGate
                }
            },
        })
        h8aHost.hydrate([
            {
                id: 'sa-h8a',
                name: 'H8aWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h8a',
                sessionId: 'sa-h8a',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h8aHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    h8aGetCalls += 1
                    if (h8aGetCalls === 1) {
                        return [
                            { ...h7aHistory[0]!, sessionId: 'sa-h8a' },
                            { ...h7aHistory[1]!, sessionId: 'sa-h8a' },
                            { ...h7aHistory[2]!, sessionId: 'sa-h8a' },
                        ]
                    }
                    if (h8aGetCalls === 2) {
                        // Force sendMessageInternal's first getEntries to fail so runUntilIdle fallback hydration runs!
                        throw new Error('Transient getEntries error')
                    }
                    // Fallback hydration reads h8aStore WHILE D is STILL uncommitted/in-flight!
                    return [...h8aStore]
                },
            },
            'sess-h8a',
        )
        await h8aHost.resumeSubAgent('sa-h8a', { background: true })
        await h8aBPersistStarted
        // Start D first so D is actively in-flight in h8aStore while C runs!
        const h8aDP = h8aHost.sendMessage('sa-h8a', 'Uncommitted failing D')
        await h8aDFlushStarted
        const h8aCRes = await h8aHost.sendMessage('sa-h8a', 'Committed C')
        expect(h8aCRes.isError).not.toBe(true)
        await h8aCDone
        // NOW reject D's flush AFTER C already read h8aStore & finished!
        rejectH8aDFlush(new Error('D flush failed'))
        expect((await h8aDP).isError).toBe(true)
        releaseH8aBPersist()
        // C's request.entries MUST NOT contain uncommitted failing D!
        const cLeakedD = (h8aCapturedEntries[0] ?? []).some(
            (e) =>
                e.kind === 'user' &&
                e.content.some((b) => b.type === 'text' && b.text === 'Uncommitted failing D'),
        )
        expect(cLeakedD).toBe(false)

        // Part H8b: Committed pendingStatus:'queue' D left on disk after failed cold resume ->
        //           New follow-up E arrives via sendMessage (no explicit resume) -> BOTH D and E execute in FIFO order!
        let h8bSeq = 0
        const h8bPrompts: string[] = []
        let resolveH8bEDone!: () => void
        const h8bEDone = new Promise<void>((r) => {
            resolveH8bEDone = r
        })
        const h8bHost = new SubAgentHost({
            generateId: () => `h8b-id-${++h8bSeq}`,
            now: () => 37000 + h8bSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h8bPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h8b-a-${h8bPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 37100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'New message E') resolveH8bEDone()
            },
        })
        h8bHost.hydrate([
            {
                id: 'sa-h8b',
                name: 'H8bWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h8b',
                sessionId: 'sa-h8b',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h8bHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [
                    {
                        id: 'h8b-u0',
                        sessionId: 'sa-h8b',
                        createdAt: 100,
                        kind: 'user',
                        content: [{ type: 'text', text: 'Done A' }],
                    },
                    {
                        id: 'h8b-a0',
                        sessionId: 'sa-h8b',
                        createdAt: 105,
                        kind: 'assistant',
                        status: 'done',
                        stopReason: 'stop',
                        content: [{ type: 'text', text: 'Reply A' }],
                    },
                    {
                        id: 'h8b-u-committed-d',
                        sessionId: 'sa-h8b',
                        createdAt: 110,
                        kind: 'user',
                        pendingStatus: 'queue',
                        parentToolCallId: 'tc-h8b-d',
                        content: [{ type: 'text', text: 'Persisted committed D' }],
                    },
                ],
            },
            'sess-h8b',
        )
        const h8bRes = await h8bHost.sendMessage('sa-h8b', 'New message E', undefined, {
            toolCallId: 'tc-h8b-e',
        })
        expect(h8bRes.isError).not.toBe(true)
        await h8bEDone
        expect(h8bPrompts).toEqual(['Persisted committed D', 'New message E'])

        // Part H8b-fallback: First getEntries fails + disk has committed D -> runUntilIdle fallback hydration
        //                    MUST recover committed D and execute ['Persisted committed D', 'New message E'] in FIFO order!
        let h8bfSeq = 0
        const h8bfPrompts: string[] = []
        const h8bfCapturedPriorEntries: ConversationEntry[][] = []
        const h8bfLiveStore: ConversationEntry[] = [
            {
                id: 'h8bf-u0',
                sessionId: 'sa-h8bf',
                createdAt: 100,
                kind: 'user',
                content: [{ type: 'text', text: 'Done A' }],
            },
            {
                id: 'h8bf-a0',
                sessionId: 'sa-h8bf',
                createdAt: 105,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Reply A' }],
            },
            {
                id: 'h8bf-u-committed-d',
                sessionId: 'sa-h8bf',
                createdAt: 110,
                kind: 'user',
                pendingStatus: 'queue',
                parentToolCallId: 'tc-h8bf-d',
                content: [{ type: 'text', text: 'Persisted committed D' }],
            },
        ]
        let h8bfGetCalls = 0
        let releaseH8bfFallbackGet!: () => void
        const h8bfFallbackGetGate = new Promise<void>((r) => {
            releaseH8bfFallbackGet = r
        })
        let resolveH8bfFallbackGetStarted!: () => void
        const h8bfFallbackGetStarted = new Promise<void>((r) => {
            resolveH8bfFallbackGetStarted = r
        })
        let resolveH8bfEDone!: () => void
        const h8bfEDone = new Promise<void>((r) => {
            resolveH8bfEDone = r
        })
        const h8bfHost = new SubAgentHost({
            generateId: () => `h8bf-id-${++h8bfSeq}`,
            now: () => 37200 + h8bfSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h8bfPrompts.push(p)
                h8bfCapturedPriorEntries.push([...request.entries])
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h8bf-a-${h8bfPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 37250,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'New message E') resolveH8bfEDone()
            },
        })
        h8bfHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: (entry) => {
                // Mirror real useMessageStore upsert so E is present as active (non-pending) during fallback getEntries!
                const idx = h8bfLiveStore.findIndex((e) => e.id === entry.id)
                if (idx >= 0) h8bfLiveStore[idx] = entry
                else h8bfLiveStore.push(entry)
            },
            onUserEntryRemoved: (_sid, eid) => {
                const idx = h8bfLiveStore.findIndex((e) => e.id === eid)
                if (idx >= 0) h8bfLiveStore.splice(idx, 1)
            },
        })
        h8bfHost.hydrate([
            {
                id: 'sa-h8bf',
                name: 'H8bfWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h8bf',
                sessionId: 'sa-h8bf',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h8bfHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    h8bfGetCalls += 1
                    if (h8bfGetCalls === 1) {
                        // First getEntries inside sendMessageInternal fails -> triggers runUntilIdle fallback hydration!
                        throw new Error('First read failed')
                    }
                    resolveH8bfFallbackGetStarted()
                    await h8bfFallbackGetGate
                    // Snapshot ALREADY contains active E (non-pending) alongside committed disk D!
                    return [...h8bfLiveStore]
                },
            },
            'sess-h8bf',
        )
        const h8bfRes = await h8bfHost.sendMessage('sa-h8bf', 'New message E')
        expect(h8bfRes.isError).not.toBe(true)
        await h8bfFallbackGetStarted
        // While fallback hydration is awaiting getEntries, a replay of D (same tc-h8bf-d) arrives and waits on hydration!
        const h8bfReplayDP = h8bfHost.sendMessage('sa-h8bf', 'Replay D during fallback', undefined, {
            toolCallId: 'tc-h8bf-d',
        })
        await new Promise((r) => setTimeout(r, 15))
        releaseH8bfFallbackGet()
        expect((await h8bfReplayDP).isError).not.toBe(true)
        await h8bfEDone
        await new Promise((r) => setTimeout(r, 20))
        // D executes ONCE, E executes AFTER D, and D's request.entries MUST NOT contain future E!
        expect(h8bfPrompts).toEqual(['Persisted committed D', 'New message E'])
        const dPriorHasE = (h8bfCapturedPriorEntries[0] ?? []).some(
            (e) => e.kind === 'user' && e.content.some((b) => b.type === 'text' && b.text === 'New message E'),
        )
        expect(dPriorHasE).toBe(false)

        // Part H8b-replay-dedup: Disk has committed D (tc-h8br-d); while E is awaiting getEntries,
        //                        a replay of D with DIFFERENT entry ID and SAME parentToolCallId arrives
        //                        into followUpPendingStart.inbox -> D MUST execute ONCE (['Persisted committed D', 'New message E'])!
        let h8brSeq = 0
        const h8brPrompts: string[] = []
        let releaseH8brGet!: () => void
        const h8brGetGate = new Promise<void>((r) => {
            releaseH8brGet = r
        })
        let resolveH8brGetStarted!: () => void
        const h8brGetStarted = new Promise<void>((r) => {
            resolveH8brGetStarted = r
        })
        let resolveH8brEDone!: () => void
        const h8brEDone = new Promise<void>((r) => {
            resolveH8brEDone = r
        })
        const h8brHost = new SubAgentHost({
            generateId: () => `h8br-id-${++h8brSeq}`,
            now: () => 37400 + h8brSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h8brPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h8br-a-${h8brPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 37450,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'New message E') resolveH8brEDone()
            },
        })
        h8brHost.hydrate([
            {
                id: 'sa-h8br',
                name: 'H8brWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h8br',
                sessionId: 'sa-h8br',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h8brHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    resolveH8brGetStarted()
                    await h8brGetGate
                    return [
                        {
                            id: 'h8br-u0',
                            sessionId: 'sa-h8br',
                            createdAt: 100,
                            kind: 'user',
                            content: [{ type: 'text', text: 'Done A' }],
                        },
                        {
                            id: 'h8br-a0',
                            sessionId: 'sa-h8br',
                            createdAt: 105,
                            kind: 'assistant',
                            status: 'done',
                            stopReason: 'stop',
                            content: [{ type: 'text', text: 'Reply A' }],
                        },
                        {
                            id: 'h8br-u-disk-d',
                            sessionId: 'sa-h8br',
                            createdAt: 110,
                            kind: 'user',
                            pendingStatus: 'queue',
                            parentToolCallId: 'tc-h8br-d',
                            content: [{ type: 'text', text: 'Persisted committed D' }],
                        },
                    ]
                },
            },
            'sess-h8br',
        )
        const h8brERes = await h8brHost.sendMessage('sa-h8br', 'New message E')
        expect(h8brERes.isError).not.toBe(true)
        await h8brGetStarted
        // While E is awaiting getEntries, replay of D with SAME toolCallId arrives into followUpPendingStart.inbox!
        const h8brReplayRes = await h8brHost.sendMessage('sa-h8br', 'Replay D copy', undefined, {
            toolCallId: 'tc-h8br-d',
        })
        expect(h8brReplayRes.isError).not.toBe(true)
        releaseH8brGet()
        await h8brEDone
        await new Promise((r) => setTimeout(r, 30))
        expect(h8brPrompts).toEqual(['Persisted committed D', 'New message E'])

        // Part H8b-slot-executed-replay: Under concurrency=1, history has ONLY already-executed B (no pending tail);
        //                                E waits on slot while a replay of B arrives -> MUST be pruned against hydratedEntries!
        let h8bsSeq = 0
        const h8bsPrompts: string[] = []
        let releaseH8bsBlocker!: () => void
        const h8bsBlockerGate = new Promise<void>((r) => {
            releaseH8bsBlocker = r
        })
        let resolveH8bsBlockerStarted!: () => void
        const h8bsBlockerStarted = new Promise<void>((r) => {
            resolveH8bsBlockerStarted = r
        })
        let resolveH8bsGetStarted!: () => void
        const h8bsGetStarted = new Promise<void>((r) => {
            resolveH8bsGetStarted = r
        })
        let releaseH8bsGet!: () => void
        const h8bsGetGate = new Promise<void>((r) => {
            releaseH8bsGet = r
        })
        let resolveH8bsEDone!: () => void
        const h8bsEDone = new Promise<void>((r) => {
            resolveH8bsEDone = r
        })
        const h8bsHost = new SubAgentHost({
            generateId: () => `h8bs-id-${++h8bsSeq}`,
            now: () => 37600 + h8bsSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                if (p === 'Blocker') {
                    yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                    resolveH8bsBlockerStarted()
                    await h8bsBlockerGate
                    const br: AssistantEntry = {
                        id: 'h8bs-blocker-a',
                        sessionId: request.sessionId,
                        createdAt: 37610,
                        kind: 'assistant',
                        status: 'done',
                        stopReason: 'stop',
                        content: [{ type: 'text', text: 'Blocker done' }],
                    }
                    yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: br }
                    yield {
                        type: 'agent-end',
                        sessionId: request.sessionId,
                        runId: request.runId,
                        entries: [...request.entries, request.userEntry, br],
                    }
                    return
                }
                h8bsPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: `h8bs-a-${h8bsPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 37650,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'New message E') resolveH8bsEDone()
            },
        })
        h8bsHost.hydrate([
            {
                id: 'sa-h8bs',
                name: 'H8bsWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h8bs',
                sessionId: 'sa-h8bs',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
                completedAt: 100,
            },
        ])
        h8bsHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 1, maxDepth: 1 },
                getEntries: async (sid) => {
                    if (sid !== 'sa-h8bs') return []
                    resolveH8bsGetStarted()
                    await h8bsGetGate
                    // Only already-executed B on disk (NO pending tail)!
                    return [
                        {
                            id: 'h8bs-u-exec-b',
                            sessionId: 'sa-h8bs',
                            createdAt: 100,
                            kind: 'user',
                            parentToolCallId: 'tc-h8bs-exec-b',
                            content: [{ type: 'text', text: 'Already executed B' }],
                        },
                        {
                            id: 'h8bs-a-exec-b',
                            sessionId: 'sa-h8bs',
                            createdAt: 105,
                            kind: 'assistant',
                            status: 'done',
                            stopReason: 'stop',
                            content: [{ type: 'text', text: 'Done B' }],
                        },
                    ]
                },
            },
            'sess-h8bs',
        )
        await h8bsHost.spawn('Blocker', {
            name: 'H8bsBlocker',
            modelId: model.id,
            parentSessionId: 'sess-h8bs',
        })
        await h8bsBlockerStarted
        // E starts queued behind Blocker and awaits getEntries
        const h8bsERes = await h8bsHost.sendMessage('sa-h8bs', 'New message E')
        expect(h8bsERes.isError).not.toBe(true)
        await h8bsGetStarted
        // Replay of ALREADY-EXECUTED B arrives into followUpPendingStart.inbox before getEntries resolves!
        const h8bsReplayRes = await h8bsHost.sendMessage('sa-h8bs', 'Replay already executed B', undefined, {
            toolCallId: 'tc-h8bs-exec-b',
        })
        expect(h8bsReplayRes.isError).not.toBe(true)
        releaseH8bsGet()
        await new Promise((r) => setTimeout(r, 15))
        releaseH8bsBlocker()
        await h8bsEDone
        await new Promise((r) => setTimeout(r, 30))
        expect(h8bsPrompts).toEqual(['New message E'])

        // Part H8c: Same-toolCallId retry when getEntries returns a stale snapshot containing a rolled-back B ->
        //           filterCommittedResumeEntries MUST strip rolled-back B BEFORE existingMatch check so retry executes!
        let h8cSeq = 0
        const h8cPrompts: string[] = []
        const h8cStaleStore: ConversationEntry[] = []
        let h8cFailFirst = true
        let resolveH8cRetryDone!: () => void
        const h8cRetryDone = new Promise<void>((r) => {
            resolveH8cRetryDone = r
        })
        const h8cHost = new SubAgentHost({
            generateId: () => `h8c-id-${++h8cSeq}`,
            now: () => 38000 + h8cSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h8cPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                const reply: AssistantEntry = {
                    id: 'h8c-a-1',
                    sessionId: request.sessionId,
                    createdAt: 38100,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'Retry done' }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                resolveH8cRetryDone()
            },
        })
        h8cHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus === 'queue' && h8cFailFirst) {
                    h8cFailFirst = false
                    // Simulate stale cache snapshot still retaining the rolled-back entry!
                    h8cStaleStore.push(entry)
                    throw new Error('Flush failed on attempt 1')
                }
            },
        })
        h8cHost.hydrate([
            {
                id: 'sa-h8c',
                name: 'H8cWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h8c',
                sessionId: 'sa-h8c',
                modelId: model.id,
                status: 'completed',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
                completedAt: 100,
            },
        ])
        h8cHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => [...h8cStaleStore],
            },
            'sess-h8c',
        )
        const h8cFailRes = await h8cHost.sendMessage('sa-h8c', 'Failed B', undefined, {
            toolCallId: 'tc-h8c-same',
        })
        expect(h8cFailRes.isError).toBe(true)
        // Stale getEntries STILL returns the rolled-back B -> retry with EXACT SAME toolCallId MUST execute!
        const h8cRetryRes = await h8cHost.sendMessage('sa-h8c', 'Retried B', undefined, {
            toolCallId: 'tc-h8c-same',
        })
        expect(h8cRetryRes.isError).not.toBe(true)
        await h8cRetryDone
        expect(h8cPrompts).toEqual(['Retried B'])

        // Part H8d: Replay copy starts flushing while E awaits getEntries -> getEntries claims original disk D,
        //           original D starts executing & pauses -> replay copy's flush REJECTS -> retry with EXACT SAME
        //           toolCallId & DISTINCT text while original D is still paused MUST NOT execute!
        let h8dSeq = 0
        const h8dPrompts: string[] = []
        let releaseH8dGet!: () => void
        const h8dGetGate = new Promise<void>((r) => {
            releaseH8dGet = r
        })
        let resolveH8dGetStarted!: () => void
        const h8dGetStarted = new Promise<void>((r) => {
            resolveH8dGetStarted = r
        })
        let rejectH8dReplayFlush!: (e: Error) => void
        const h8dReplayFlushGate = new Promise<void>((_res, rej) => {
            rejectH8dReplayFlush = rej
        })
        let resolveH8dReplayFlushStarted!: () => void
        const h8dReplayFlushStarted = new Promise<void>((r) => {
            resolveH8dReplayFlushStarted = r
        })
        let resolveH8dOrigDStarted!: () => void
        const h8dOrigDStarted = new Promise<void>((r) => {
            resolveH8dOrigDStarted = r
        })
        let releaseH8dOrigDFinish!: () => void
        const h8dOrigDFinishGate = new Promise<void>((r) => {
            releaseH8dOrigDFinish = r
        })
        let resolveH8dEDone!: () => void
        const h8dEDone = new Promise<void>((r) => {
            resolveH8dEDone = r
        })
        const h8dHost = new SubAgentHost({
            generateId: () => `h8d-id-${++h8dSeq}`,
            now: () => 38500 + h8dSeq,
            run: async function* (request) {
                const txt = request.userEntry.content.find((b) => b.type === 'text')
                const p = txt && txt.type === 'text' ? txt.text : ''
                h8dPrompts.push(p)
                yield { type: 'agent-start', sessionId: request.sessionId, runId: request.runId }
                if (p === 'Persisted original D') {
                    resolveH8dOrigDStarted()
                    await h8dOrigDFinishGate
                }
                const reply: AssistantEntry = {
                    id: `h8d-a-${h8dPrompts.length}`,
                    sessionId: request.sessionId,
                    createdAt: 38550,
                    kind: 'assistant',
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: `Done ${p}` }],
                }
                yield { type: 'assistant-end', sessionId: request.sessionId, runId: request.runId, entry: reply }
                yield {
                    type: 'agent-end',
                    sessionId: request.sessionId,
                    runId: request.runId,
                    entries: [...request.entries, request.userEntry, reply],
                }
                if (p === 'New message E') resolveH8dEDone()
            },
        })
        h8dHost.subscribe({
            onStateChange: () => {},
            onEvent: () => {},
            onUserEntry: async (entry) => {
                if (entry.pendingStatus !== 'queue') return
                const txt = entry.content.find((b) => b.type === 'text')
                if (txt && txt.type === 'text' && txt.text === 'Failing replay D') {
                    resolveH8dReplayFlushStarted()
                    await h8dReplayFlushGate
                }
            },
        })
        h8dHost.hydrate([
            {
                id: 'sa-h8d',
                name: 'H8dWorker',
                color: '#fff',
                icon: 'sparkle',
                parentSessionId: 'sess-h8d',
                sessionId: 'sa-h8d',
                modelId: model.id,
                status: 'running',
                executionMode: 'async',
                triggerOrigin: 'user',
                createdAt: 100,
                updatedAt: 100,
            },
        ])
        h8dHost.configure(
            {
                prepared: preparedRun(),
                codingTools: [readTool],
                models: [model],
                executionMode: 'async',
                subagentsSettings: { enabled: true, maxPerSession: 4, concurrency: 4, maxDepth: 1 },
                getEntries: async () => {
                    resolveH8dGetStarted()
                    await h8dGetGate
                    return [
                        {
                            id: 'h8d-u0',
                            sessionId: 'sa-h8d',
                            createdAt: 100,
                            kind: 'user',
                            content: [{ type: 'text', text: 'Done A' }],
                        },
                        {
                            id: 'h8d-a0',
                            sessionId: 'sa-h8d',
                            createdAt: 105,
                            kind: 'assistant',
                            status: 'done',
                            stopReason: 'stop',
                            content: [{ type: 'text', text: 'Reply A' }],
                        },
                        {
                            id: 'h8d-u-orig-d',
                            sessionId: 'sa-h8d',
                            createdAt: 110,
                            kind: 'user',
                            pendingStatus: 'queue',
                            parentToolCallId: 'tc-h8d-same',
                            content: [{ type: 'text', text: 'Persisted original D' }],
                        },
                    ]
                },
            },
            'sess-h8d',
        )
        const h8dERes = await h8dHost.sendMessage('sa-h8d', 'New message E')
        expect(h8dERes.isError).not.toBe(true)
        await h8dGetStarted
        // Replay copy starts flushing BEFORE getEntries finishes!
        const h8dReplayP = h8dHost.sendMessage('sa-h8d', 'Failing replay D', undefined, {
            toolCallId: 'tc-h8d-same',
        })
        await h8dReplayFlushStarted
        // Release getEntries -> original disk D is claimed and starts executing (pauses inside run)!
        releaseH8dGet()
        await h8dOrigDStarted
        // Now replay copy's flush REJECTS -> MUST NOT unmark original D's toolCallId!
        rejectH8dReplayFlush(new Error('Replay copy flush failed'))
        expect((await h8dReplayP).isError).toBe(true)
        // Retry with EXACT SAME toolCallId and DISTINCT text while original D is STILL paused!
        const h8dRetryRes = await h8dHost.sendMessage('sa-h8d', 'Distinct retry D', undefined, {
            toolCallId: 'tc-h8d-same',
        })
        expect(h8dRetryRes.isError).not.toBe(true)
        releaseH8dOrigDFinish()
        await h8dEDone
        await new Promise((r) => setTimeout(r, 30))
        // ONLY original D + E execute; Distinct retry D MUST NOT execute!
        expect(h8dPrompts).toEqual(['Persisted original D', 'New message E'])
    })
})
