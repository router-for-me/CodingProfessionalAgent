import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationEntry, ModelCatalogEntry, ProtocolStreamInput } from '@cpa/plugin-api'
import { CodexClient } from './codexClient.js'
import { CodexConnectionManager } from './codexConnectionManager.js'
import { CodexProtocolSession } from './CodexProtocolSession.js'
import { buildCodexRequest } from './codexRequest.js'
import { PERSISTENT_REPLACEMENT_NOTICE } from './persistentMode.js'

const model: ModelCatalogEntry = {
    id: 'reasoning-model', label: 'Reasoning Model', supportsFast: false,
    reasoningLevels: [{ id: 'low', requestValue: 'LowEffort' }, { id: 'high', requestValue: 'HighEffort' }],
    input: ['text'], contextWindow: 128_000, maxTokens: 16_384,
}

const firstUser: ConversationEntry = {
    id: 'u1', sessionId: 's1', createdAt: 1, kind: 'user', reasoningEffort: 'low',
    content: [{ type: 'text', text: 'First' }],
}
const answer: ConversationEntry = {
    id: 'a1', sessionId: 's1', createdAt: 2, kind: 'assistant', reasoningEffort: 'low',
    model: model.id, status: 'done', stopReason: 'stop', content: [{ type: 'text', text: 'Answer' }],
}
const secondUser: ConversationEntry = {
    id: 'u2', sessionId: 's1', createdAt: 3, kind: 'user', reasoningEffort: 'high',
    content: [{ type: 'text', text: 'Second' }],
}

function streamInput(entries: ConversationEntry[], effort: string): ProtocolStreamInput {
    return {
        model, entries, reasoningEffort: effort, systemPrompt: 'System',
        seed: { id: 'seed', sessionId: 's1', createdAt: 4, kind: 'assistant',
            status: 'streaming', stopReason: 'pending', content: [] },
    }
}

function session(): CodexProtocolSession {
    return new CodexProtocolSession({
        sessionId: 's1', baseUrl: 'https://proxy.test/v1', apiKey: 'key', bridge: {},
    })
}

async function collectStream(protocol: CodexProtocolSession, input: ProtocolStreamInput): Promise<void> {
    for await (const _event of protocol.stream(input)) {
        // The mocked client has no events.
    }
}

afterEach(() => vi.restoreAllMocks())

describe('CodexProtocolSession reasoning effort', () => {
    it('pins the first recorded effort even on a newly created session for a later turn', async () => {
        const stream = vi.spyOn(CodexClient.prototype, 'stream').mockImplementation(async function* (input) {
            return input.seed
        })
        const first = session()
        await collectStream(first, streamInput([firstUser], 'low'))
        await first.dispose()

        const second = session()
        await collectStream(second, streamInput([firstUser, answer, secondUser], 'high'))
        await second.dispose()

        const bodies = stream.mock.calls.map(([input]) => buildCodexRequest({
            model: input.model, sessionId: 's1', systemPrompt: input.systemPrompt,
            entries: input.entries, reasoningEffort: input.reasoningEffort,
            baseReasoningEffort: input.baseReasoningEffort,
        }))
        expect(stream.mock.calls.map(([input]) => input.baseReasoningEffort)).toEqual(['low', 'low'])
        expect(bodies.map((body) => body.reasoning?.effort)).toEqual(['LowEffort', 'LowEffort'])
        expect(bodies[1]?.input).toContainEqual({
            type: 'configuration_update', reasoning: { effort: 'HighEffort' },
        })
    })

    it('preserves baseReasoningEffort on isolated streams that share the session promptCacheKey', async () => {
        const stream = vi.spyOn(CodexClient.prototype, 'stream').mockImplementation(async function* (input) {
            return input.seed
        })
        const s = session()
        await collectStream(s, streamInput([firstUser, answer, secondUser], 'high'))

        // Cached compaction stream: isolated connection mode sharing sessionId promptCacheKey.
        // Even if caller passes input.baseReasoningEffort = 'high' (current turn), the session's pinned base 'low' wins.
        for await (const _event of s.stream(
            { ...streamInput([firstUser, answer, secondUser], 'high'), baseReasoningEffort: 'high' },
            { connectionMode: 'isolated', promptCacheKey: 's1', maxOutputTokens: 4096 },
        )) {
            // drain
        }
        await s.dispose()

        expect(stream.mock.calls).toHaveLength(2)
        expect(stream.mock.calls[1]?.[0].baseReasoningEffort).toBe('low')
        const cachedSummaryBody = buildCodexRequest({
            model,
            sessionId: 's1',
            systemPrompt: 'System',
            entries: [firstUser, answer, secondUser],
            reasoningEffort: 'high',
            baseReasoningEffort: stream.mock.calls[1]?.[0].baseReasoningEffort,
        })
        expect(cachedSummaryBody.reasoning?.effort).toBe('LowEffort')

        // Also when a brand-new CodexProtocolSession is created for manual compaction after
        // earlier low-effort entries were compacted away, explicit input.baseReasoningEffort ('low')
        // wins over the remaining post-compaction entry's reasoningEffort ('high').
        const freshCompactSession = session()
        for await (const _event of freshCompactSession.stream(
            { ...streamInput([secondUser], 'high'), baseReasoningEffort: 'low' },
            { connectionMode: 'isolated', promptCacheKey: 's1', maxOutputTokens: 4096 },
        )) {
            // drain
        }
        await freshCompactSession.dispose()
        expect(stream.mock.calls[2]?.[0].baseReasoningEffort).toBe('low')

        // An isolated pre-turn cached compaction on a fresh session must NOT prematurely pin
        // this.baseReasoningEffort for the subsequent normal post-compaction turn.
        const preTurnCompactSession = session()
        for await (const _event of preTurnCompactSession.stream(
            { ...streamInput([firstUser, answer, secondUser], 'high'), baseReasoningEffort: 'low' },
            { connectionMode: 'isolated', promptCacheKey: 's1', maxOutputTokens: 4096 },
        )) {
            // drain isolated pre-turn compaction
        }
        // Now first normal turn after compaction only has secondUser ('high'):
        await collectStream(preTurnCompactSession, streamInput([secondUser], 'high'))
        await preTurnCompactSession.dispose()
        expect(stream.mock.calls[3]?.[0].baseReasoningEffort).toBe('low')
        expect(stream.mock.calls[4]?.[0].baseReasoningEffort).toBe('high')
    })

    it('preserves historical persistent prefixes across freshly created CodexProtocolSession instances sharing a CodexConnectionManager across 3 turns', async () => {
        const builtBodies: ReturnType<typeof buildCodexRequest>[] = []
        vi.spyOn(CodexClient.prototype, 'stream').mockImplementation(async function* (input) {
            builtBodies.push(
                buildCodexRequest({
                    model: input.model,
                    sessionId: 's-persist',
                    systemPrompt: input.systemPrompt,
                    entries: input.entries,
                    reasoningEffort: input.reasoningEffort,
                    baseReasoningEffort: input.baseReasoningEffort,
                    persistentSessionState: input.persistentSessionState,
                    recordPersistentInstructionSnapshots: input.recordPersistentInstructionSnapshots,
                }),
            )
            return input.seed
        })
        const sharedManager = new CodexConnectionManager({} as any)
        const baseTs = Date.UTC(2026, 3, 20, 8, 0, 0)

        const modelV1: ModelCatalogEntry = {
            ...model,
            id: 'gpt-6.3-astra',
            reasoningLevels: [
                { id: 'high', requestValue: 'high' },
                { id: 'persistent', requestValue: 'persistent' },
            ],
            persistentConfig: {
                instructions: 'Persistent V1 instructions.',
                turnBudget: {
                    instructions: 'Budget V1.',
                    deadlineTemplate: 'Deadline: {{ deadline }}.',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 0,
                },
            },
        }
        const modelV2: ModelCatalogEntry = {
            ...modelV1,
            persistentConfig: {
                instructions: 'Persistent V2 instructions.',
                turnBudget: {
                    instructions: 'Budget V2.',
                    deadlineTemplate: 'Deadline: {{ deadline }}.',
                    budgetSeconds: 14400,
                    refreshIntervalSeconds: 0,
                },
            },
        }

        const u1: ConversationEntry = {
            id: 'u1', sessionId: 's-persist', createdAt: baseTs, kind: 'user',
            reasoningEffort: 'persistent', content: [{ type: 'text', text: 'Turn 1' }],
        }
        const a1: ConversationEntry = {
            id: 'a1', sessionId: 's-persist', createdAt: baseTs + 5_000, kind: 'assistant',
            reasoningEffort: 'persistent', model: modelV1.id, status: 'done', stopReason: 'stop',
            content: [{ type: 'text', text: 'Reply 1' }],
        }
        const u2: ConversationEntry = {
            id: 'u2', sessionId: 's-persist', createdAt: baseTs + 60_000, kind: 'user',
            reasoningEffort: 'persistent', content: [{ type: 'text', text: 'Turn 2 still V1' }],
        }
        const a2: ConversationEntry = {
            id: 'a2', sessionId: 's-persist', createdAt: baseTs + 65_000, kind: 'assistant',
            reasoningEffort: 'persistent', model: modelV1.id, status: 'done', stopReason: 'stop',
            content: [{ type: 'text', text: 'Reply 2' }],
        }
        const u3: ConversationEntry = {
            id: 'u3', sessionId: 's-persist', createdAt: baseTs + 120_000, kind: 'user',
            reasoningEffort: 'persistent', content: [{ type: 'text', text: 'Turn 3 under V2' }],
        }

        const makeOwnedTurnSession = () =>
            new CodexProtocolSession({
                sessionId: 's-persist',
                baseUrl: 'https://proxy.test/v1',
                apiKey: 'key',
                bridge: {},
                connectionManager: sharedManager,
                connectionNamespace: 'ns-1',
            })

        // Turn 1: fresh session instance (V1)
        const s1 = makeOwnedTurnSession()
        await collectStream(s1, { ...streamInput([u1], 'persistent'), model: modelV1 })
        await s1.dispose()

        // Turn 2: brand-new session instance sharing manager (still V1 -> deduped, must ALSO record u2 snapshot!)
        const s2 = makeOwnedTurnSession()
        await collectStream(s2, { ...streamInput([u1, a1, u2], 'persistent'), model: modelV1 })
        await s2.dispose()

        // Turn 3: brand-new session instance sharing manager (catalog updated to V2 + 4h budget)
        const s3 = makeOwnedTurnSession()
        await collectStream(s3, { ...streamInput([u1, a1, u2, a2, u3], 'persistent'), model: modelV2 })
        await s3.dispose()

        const [body1, body2, body3] = builtBodies
        expect(body2!.input.slice(0, body1!.input.length)).toEqual(body1!.input)
        // Turn 3 MUST preserve Turn 2's entire prefix (including Turn 2's 2h deadline and V1 dedupe)!
        expect(body3!.input.slice(0, body2!.input.length)).toEqual(body2!.input)

        const turn3DeltaDev = body3!.input
            .slice(body2!.input.length)
            .filter((item: any) => item.role === 'developer')
            .map((item: any) => item.content[0].text as string)

        expect(turn3DeltaDev).toContain(
            `<persistent_mode>\n${PERSISTENT_REPLACEMENT_NOTICE}\n\nPersistent V2 instructions.\n</persistent_mode>`,
        )
        expect(turn3DeltaDev.some((text) => text.includes('Budget V2.') && text.includes('2026-04-20 12:02:00 UTC'))).toBe(true)

        sharedManager.closeSession('s-persist')
        await sharedManager.dispose()
    })
})
