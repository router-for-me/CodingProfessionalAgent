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
            resolveChildReasoning({ ...model, reasoningLevels: [] }, 'medium'),
        ).toBeUndefined()
    })

    it('parses model spec with reasoning effort suffix', () => {
        expect(parseModelSpec('grok-4.6:xhigh')).toEqual({
            modelId: 'grok-4.6',
            reasoningEffort: 'xhigh',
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
        host.setParentContext({ sessionId: 'other-parent', runId: 'other-run' })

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
            prepared: { ...prepared, reasoningEffort: 'xhigh' },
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
            }),
        })

        await host.spawn('Analyze the issue', {
            name: 'Worker',
            modelId: 'child-model',
            reasoningEffort: 'high',
        })

        expect(capturedRequest).toBeDefined()
        expect(capturedRequest.model.id).toBe('child-model')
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
        host.configure({
            prepared: {
                ...basePrepared,
                generationSnapshot: {
                    hooks: [
                        {
                            event: 'SubagentStart',
                            async execute() {
                                notifyHookEntered()
                                await staleHookDeferred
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
                                notifyHook1Entered()
                                await hook1Deferred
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

        // Release first hook AFTER stop() — second hook MUST NOT execute
        releaseHook1()
        const [origRes, replayRes] = await Promise.all([spawn1, replay])
        await new Promise((resolve) => setTimeout(resolve, 20))

        expect(origRes.isError).toBe(true)
        expect(replayRes.isError).toBeFalsy()
        expect(secondHookExecutions).toBe(0)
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
})
