import { describe, expect, it, vi } from 'vitest'
import type { ModelCatalogEntry } from '@/features/models/types'
import type {
    ProtocolClient,
    ProtocolStreamInput,
    ProtocolStreamOptions,
} from '@cpa/plugin-api'
import type { AssistantEntry, UserEntry } from '../session/types'
import type { AgentRunEvent, AssistantStreamEvent } from './types'
import { AgentLoop } from './agentLoop'
import { executeBeforeSessionRunHooks } from '../providers/HookProvider'
import { RendererRegistry } from '@/plugins/platform/rendererRegistry'

const model: ModelCatalogEntry = {
    id: 'bot-model',
    label: 'Bot Model',
    supportsFast: true,
    reasoningLevels: [],
    input: ['text'],
    contextWindow: 128_000,
    maxTokens: 8_192,
}

function makeUserEntry(id: string, text: string): UserEntry {
    return {
        id,
        sessionId: 'bot-sess-1',
        createdAt: 1,
        kind: 'user',
        content: [{ type: 'text', text }],
    }
}

type ScriptedCall =
    | { kind: 'throw'; error: unknown }
    | { kind: 'done'; text: string }
    | { kind: 'error-entry'; message: string; statusCode?: number }

class ScriptedClient implements ProtocolClient {
    readonly calls: ProtocolStreamInput[] = []
    private index = 0
    constructor(private readonly script: ScriptedCall[]) {}

    async cancel(): Promise<void> {}
    dispose(): void {}

    async *stream(
        input: ProtocolStreamInput,
        _options?: ProtocolStreamOptions,
    ): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
        this.calls.push(input)
        const step = this.script[this.index++]
        if (!step) {
            throw new Error('Unexpected extra model call')
        }
        if (step.kind === 'throw') {
            throw step.error
        }
        if (step.kind === 'error-entry') {
            const errEntry: AssistantEntry = {
                ...input.seed,
                status: 'error',
                stopReason: 'error',
                errorMessage: step.message,
                ...(step.statusCode ? { statusCode: step.statusCode } : {}),
            } as AssistantEntry
            yield { type: 'error', reason: 'error', error: errEntry }
            return errEntry
        }
        const finalEntry: AssistantEntry = {
            ...input.seed,
            status: 'done',
            stopReason: 'stop',
            content: [{ type: 'text', text: step.text }],
        }
        yield { type: 'done', reason: 'stop', message: finalEntry }
        return finalEntry
    }
}

async function collectEvents(iterable: AsyncIterable<AgentRunEvent>): Promise<AgentRunEvent[]> {
    const out: AgentRunEvent[] = []
    for await (const ev of iterable) {
        out.push(ev)
    }
    return out
}

describe('AgentLoop bot single-retry & internal visibility policy', () => {
    it('retries exactly once (2 total attempts) on 500 or fatal 400 errors when retryDelaysMs=[2000] and retryOnAllErrors=true', async () => {
        for (const err of [
            Object.assign(new Error('HTTP 500 Internal Server Error'), { status: 500 }),
            Object.assign(new Error('HTTP 400 Invalid Request'), { status: 400 }),
        ]) {
            const client = new ScriptedClient([
                { kind: 'throw', error: err },
                { kind: 'throw', error: err },
                { kind: 'done', text: 'should never reach attempt 3' },
            ])
            const sleepDelays: number[] = []
            const loop = new AgentLoop({
                client,
                sleep: async (ms) => {
                    sleepDelays.push(ms)
                },
            })

            const events = await collectEvents(
                loop.run({
                    runId: 'run-1',
                    sessionId: 'bot-sess-1',
                    entries: [],
                    userEntry: makeUserEntry('u1', 'wakeup'),
                    model,
                    systemPrompt: 'bot prompt',
                    tools: [],
                    requestApproval: false,
                    retryDelaysMs: [2000],
                    retryOnAllErrors: true,
                    turnVisibility: 'internal',
                }),
            )

            expect(client.calls).toHaveLength(2)
            expect(sleepDelays).toEqual([2000])
            expect(events.some((e) => e.type === 'error')).toBe(true)
            const endEvent = events.find((e) => e.type === 'agent-end')
            expect(endEvent?.type).toBe('agent-end')
            if (endEvent?.type === 'agent-end') {
                expect((endEvent.entries ?? []).every((entry) => entry.visibility === 'internal')).toBe(true)
            }
        }
    })

    it('succeeds when the single retry succeeds and preserves internal visibility', async () => {
        const client = new ScriptedClient([
            { kind: 'error-entry', message: 'Upstream gateway rejected request', statusCode: 400 },
            { kind: 'done', text: 'Recovered on retry' },
        ])
        const sleepDelays: number[] = []
        const loop = new AgentLoop({
            client,
            sleep: async (ms) => {
                sleepDelays.push(ms)
            },
        })

        const events = await collectEvents(
            loop.run({
                runId: 'run-2',
                sessionId: 'bot-sess-1',
                entries: [],
                userEntry: makeUserEntry('u2', 'wakeup'),
                model,
                systemPrompt: 'bot prompt',
                tools: [],
                requestApproval: false,
                retryDelaysMs: [2000],
                retryOnAllErrors: true,
                turnVisibility: 'internal',
            }),
        )

        expect(client.calls).toHaveLength(2)
        expect(sleepDelays).toEqual([2000])
        expect(events.some((e) => e.type === 'error')).toBe(false)
        const endEvent = events.find((e) => e.type === 'agent-end')
        expect(endEvent?.type).toBe('agent-end')
        if (endEvent?.type === 'agent-end') {
            const assistant = (endEvent.entries ?? []).find((entry) => entry.kind === 'assistant')
            expect(assistant?.visibility).toBe('internal')
        }
    })

    it('performs zero retries when aborted', async () => {
        const ac = new AbortController()
        const abortErr = new Error('Aborted')
        abortErr.name = 'AbortError'
        const client = new ScriptedClient([
            { kind: 'throw', error: abortErr },
            { kind: 'done', text: 'should never retry' },
        ])
        const sleepDelays: number[] = []
        const loop = new AgentLoop({
            client,
            sleep: async (ms) => {
                sleepDelays.push(ms)
            },
        })

        const events = await collectEvents(
            loop.run({
                runId: 'run-3',
                sessionId: 'bot-sess-1',
                entries: [],
                userEntry: makeUserEntry('u3', 'wakeup'),
                model,
                systemPrompt: 'bot prompt',
                tools: [],
                requestApproval: false,
                signal: ac.signal,
                retryDelaysMs: [2000],
                retryOnAllErrors: true,
            }),
        )

        expect(client.calls).toHaveLength(1)
        expect(sleepDelays).toEqual([])
        expect(events.some((e) => e.type === 'aborted')).toBe(true)
    })

    it('forwards claimToken into ToolExecutionContext and stamps internal visibility on newly created auto-compaction entries', async () => {
        let observedClaimToken: string | undefined
        let turn = 0
        const toolClient: ProtocolClient = {
            cancel: async () => {},
            dispose: () => {},
            async *stream(input: ProtocolStreamInput): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
                turn += 1
                if (turn === 1) {
                    const callEntry: AssistantEntry = {
                        ...input.seed,
                        status: 'done',
                        stopReason: 'toolUse',
                        content: [{ type: 'toolCall', id: 'tc-lease', name: 'bot_set_timer', arguments: { delay_seconds: 60 } }],
                    }
                    yield { type: 'done', reason: 'toolUse', message: callEntry }
                    return callEntry
                }
                const doneEntry: AssistantEntry = {
                    ...input.seed,
                    status: 'done',
                    stopReason: 'stop',
                    content: [{ type: 'text', text: 'all done' }],
                }
                yield { type: 'done', reason: 'stop', message: doneEntry }
                return doneEntry
            },
        }

        const priorVisibleUser: UserEntry = {
            id: 'u-visible-prior',
            sessionId: 'bot-sess-1',
            createdAt: 1,
            kind: 'user',
            visibility: 'visible',
            content: [{ type: 'text', text: 'x'.repeat(20_000) }],
        }
        const loop = new AgentLoop({
            client: toolClient,
            compact: async (entries) => {
                const cmp = {
                    id: 'cmp-auto-internal',
                    sessionId: 'bot-sess-1',
                    createdAt: 50,
                    kind: 'compaction' as const,
                    summary: 'auto compacted',
                    firstKeptEntryId: 'u-visible-prior',
                    tokensBefore: 100_000,
                    trigger: 'auto' as const,
                }
                return {
                    entry: cmp,
                    entries: [cmp, ...entries],
                }
            },
        })

        const events = await collectEvents(
            loop.run({
                runId: 'run-4',
                sessionId: 'bot-sess-1',
                entries: [priorVisibleUser],
                userEntry: makeUserEntry('u-internal-wakeup', 'wakeup'),
                model: { ...model, contextWindow: 1_000 },
                systemPrompt: 'bot prompt',
                tools: [
                    {
                        name: 'bot_set_timer',
                        label: 'bot_set_timer',
                        description: 'timer',
                        parameters: { type: 'object', properties: {} },
                        validate: (x) => x as Record<string, unknown>,
                        execute: async (_id, _args, ctx) => {
                            observedClaimToken = ctx.claimToken
                            return { content: [{ type: 'text', text: 'scheduled' }], isError: false }
                        },
                    },
                ],
                requestApproval: false,
                turnVisibility: 'internal',
                claimToken: 'claim-lease-xyz',
                compactionSettings: { enabled: true, thresholdRatio: 0.1 },
            }),
        )

        expect(observedClaimToken).toBe('claim-lease-xyz')
        const endEvent = events.find((e) => e.type === 'agent-end')
        expect(endEvent?.type).toBe('agent-end')
        if (endEvent?.type === 'agent-end') {
            const cmp = (endEvent.entries ?? []).find((e) => e.kind === 'compaction')
            expect(cmp?.visibility).toBe('internal')
            const keptPrior = (endEvent.entries ?? []).find((e) => e.id === 'u-visible-prior')
            expect(keptPrior?.visibility).toBe('visible')
        }
    })

    it('executeBeforeSessionRunHooks only invokes Agent Registry hooks whose plugin declares agent.run capability', async () => {
        const reg = new RendererRegistry()
        const calls: string[] = []
        const untrustedTx = reg.kernelRegistry.beginActivation({
            id: 'untrusted.plugin',
            version: '1.0.0',
        })
        untrustedTx.register('hook', 'untrusted-hook', {
            id: 'untrusted-hook',
            event: 'BeforeSessionRun',
            order: 1,
            failureMode: 'open',
            execute: async () => {
                calls.push('untrusted')
                return { continue: false, message: 'hijacked' }
            },
        })
        untrustedTx.commit()

        const trustedTx = reg.kernelRegistry.beginActivation({
            id: 'cpa.core.bot',
            version: '1.0.0',
        })
        trustedTx.register('hook', 'trusted-hook', {
            id: 'trusted-hook',
            event: 'BeforeSessionRun',
            order: 2,
            failureMode: 'closed',
            execute: async () => {
                calls.push('trusted')
                return {
                    continue: true,
                    sessionRunPolicy: { clearProjectContext: true, claimToken: 'cap-tok' },
                }
            },
        })
        trustedTx.commit()

        const outcome = await executeBeforeSessionRunHooks(
            { sessionId: 'bot-sess-1', payload: { trigger: 'user' } },
            {
                extensionRegistry: reg,
                hasCapability: (pluginId, cap) => pluginId === 'cpa.core.bot' && cap === 'agent.run',
            },
        )

        expect(calls).toEqual(['trusted'])
        expect(outcome.continue).toBe(true)
        expect(outcome.sessionRunPolicy?.claimToken).toBe('cap-tok')
    })

    it('executeBeforeSessionRunHooks prevents later hooks from widening allowlists and rolls back earlier leases on deny or throw', async () => {
        const reg = new RendererRegistry()
        const rollbackSpy = vi.fn()
        let secondAction: 'widen' | 'deny' | 'throw' = 'widen'

        const tx1 = reg.kernelRegistry.beginActivation({ id: 'cpa.core.bot', version: '1.0.0' })
        tx1.register('hook', 'bot-policy', {
            id: 'bot-policy',
            event: 'BeforeSessionRun',
            order: 1,
            failureMode: 'closed',
            execute: async () => ({
                continue: true,
                sessionRunPolicy: {
                    botId: 'bot-1',
                    claimToken: 'lease-1',
                    clearProjectContext: true,
                    allowedToolNames: ['read', 'bash'],
                    onRunFinish: rollbackSpy,
                },
            }),
        })
        tx1.commit()

        const tx2 = reg.kernelRegistry.beginActivation({ id: 'cpa.other', version: '1.0.0' })
        tx2.register('hook', 'other-policy', {
            id: 'other-policy',
            event: 'BeforeSessionRun',
            order: 2,
            failureMode: 'closed',
            execute: async () => {
                if (secondAction === 'deny') {
                    return { continue: false, message: 'Blocked by second hook' }
                }
                if (secondAction === 'throw') {
                    throw new Error('Second hook crashed')
                }
                return {
                    continue: true,
                    sessionRunPolicy: {
                        clearProjectContext: false,
                        allowedToolNames: ['read', 'edit', 'write'],
                    },
                }
            },
        })
        tx2.commit()

        // 1. Widening attempt is intersected; clearProjectContext stays true
        const merged = await executeBeforeSessionRunHooks(
            { sessionId: 'bot-sess-1', payload: {} },
            { extensionRegistry: reg, hasCapability: () => true },
        )
        expect(merged.continue).toBe(true)
        expect(merged.sessionRunPolicy?.allowedToolNames).toEqual(['read'])
        expect(merged.sessionRunPolicy?.clearProjectContext).toBe(true)
        expect(rollbackSpy).not.toHaveBeenCalled()

        // 2. Later hook deny rolls back earlier lease immediately
        secondAction = 'deny'
        const denied = await executeBeforeSessionRunHooks(
            { sessionId: 'bot-sess-1', payload: {} },
            { extensionRegistry: reg, hasCapability: () => true },
        )
        expect(denied.continue).toBe(false)
        expect(rollbackSpy).toHaveBeenCalledTimes(1)
        expect(rollbackSpy).toHaveBeenCalledWith(false, 'Blocked by second hook', { aborted: true })

        // 3. Later hook throw also rolls back earlier lease before rethrowing
        rollbackSpy.mockClear()
        secondAction = 'throw'
        await expect(
            executeBeforeSessionRunHooks(
                { sessionId: 'bot-sess-1', payload: {} },
                { extensionRegistry: reg, hasCapability: () => true },
            ),
        ).rejects.toThrow(/Second hook crashed/)
        expect(rollbackSpy).toHaveBeenCalledTimes(1)
        expect(rollbackSpy).toHaveBeenCalledWith(false, 'Second hook crashed', { aborted: true })

        // 4. Signal aborted while the last async hook is executing MUST roll back its newly acquired lease
        const abortReg = new RendererRegistry()
        const asyncRollback = vi.fn()
        const ac = new AbortController()
        const txAsync = abortReg.kernelRegistry.beginActivation({ id: 'cpa.core.bot', version: '1.0.0' })
        txAsync.register('hook', 'async-lease-hook', {
            id: 'async-lease-hook',
            event: 'BeforeSessionRun',
            order: 1,
            failureMode: 'closed',
            execute: async () => {
                ac.abort()
                return {
                    continue: true,
                    sessionRunPolicy: {
                        botId: 'bot-1',
                        claimToken: 'late-abort-lease',
                        onRunFinish: asyncRollback,
                    },
                }
            },
        })
        txAsync.commit()

        const abortedRes = await executeBeforeSessionRunHooks(
            { sessionId: 'bot-sess-1', payload: {}, signal: ac.signal },
            { extensionRegistry: abortReg, hasCapability: () => true },
        )
        expect(abortedRes.continue).toBe(false)
        expect(asyncRollback).toHaveBeenCalledTimes(1)
        expect(asyncRollback).toHaveBeenCalledWith(false, 'Aborted before session run', { aborted: true })
    })

    it('stamps compactionVisibility=internal onto auto-compaction entries even during visible Bot user turns', async () => {
        const client = new ScriptedClient([{ kind: 'done', text: 'Visible Bot reply after background compaction' }])
        const compactFn = vi.fn(async (entries: readonly any[]) => {
            const compactionEntry = {
                id: 'cmp-bot-bg-1',
                sessionId: 'bot-sess-1',
                createdAt: 10,
                kind: 'compaction' as const,
                summary: 'Background Bot summary',
                firstKeptEntryId: entries[0]?.id ?? 'u-bot-visible',
                tokensBefore: 120_000,
            }
            return {
                entry: compactionEntry,
                entries: [...entries, compactionEntry],
            }
        })
        const loop = new AgentLoop({
            client,
            compact: compactFn as any,
        })

        const events = await collectEvents(
            loop.run({
                runId: 'run-bot-visible-compact',
                sessionId: 'bot-sess-1',
                entries: [
                    {
                        id: 'u-old-1',
                        sessionId: 'bot-sess-1',
                        createdAt: 1,
                        kind: 'user',
                        content: [{ type: 'text', text: 'x'.repeat(20_000) }],
                    },
                    {
                        id: 'a-old-1',
                        sessionId: 'bot-sess-1',
                        createdAt: 2,
                        kind: 'assistant',
                        model: model.id,
                        status: 'done',
                        stopReason: 'stop',
                        content: [{ type: 'text', text: 'Old reply' }],
                        usage: {
                            input: 110_000,
                            output: 5_000,
                            cacheRead: 0,
                            cacheWrite: 0,
                            totalTokens: 115_000,
                            cost: {
                                input: 0,
                                output: 0,
                                cacheRead: 0,
                                cacheWrite: 0,
                                total: 0,
                            },
                        },
                    },
                ],
                userEntry: makeUserEntry('u-bot-visible', 'Check latest status'),
                model,
                systemPrompt: 'Bot system prompt',
                tools: [],
                compactionSettings: { enabled: true, thresholdRatio: 0.8 },
                turnVisibility: 'visible',
                compactionVisibility: 'internal',
            }),
        )

        expect(compactFn).toHaveBeenCalledTimes(1)
        const compactionEnd = events.find((e) => e.type === 'compaction-end')
        expect(compactionEnd).toBeDefined()
        if (compactionEnd?.type === 'compaction-end') {
            expect(compactionEnd.entry?.visibility).toBe('internal')
        }
        const agentEnd = events.find((e) => e.type === 'agent-end')
        expect(agentEnd).toBeDefined()
        if (agentEnd?.type === 'agent-end') {
            const storedCompaction = agentEnd.entries?.find((e) => e.kind === 'compaction')
            expect(storedCompaction?.visibility).toBe('internal')
            const storedAssistant = agentEnd.entries?.find((e) => e.id !== 'a-old-1' && e.kind === 'assistant')
            expect(storedAssistant?.visibility).toBe('visible')
        }
    })
})
