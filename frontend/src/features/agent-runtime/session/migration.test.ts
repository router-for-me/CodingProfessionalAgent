import { describe, expect, it } from 'vitest'
import { migrateLegacyMessages } from './migration'
import { projectConversation } from './projection'
import type { ConversationEntry } from './types'

describe('migrateLegacyMessages', () => {
    it('preserves canonical tool result display metadata across restart hydration', () => {
        const displayMetadata = {
            todoRevision: 42,
            committedAt: 1000,
            todoSnapshot: [
                { id: 1, title: 'Persisted task', description: 'restore after restart', status: 'in-progress' },
            ],
        }
        const entries = migrateLegacyMessages('s1', [{
            id: 'tool-result:s1:call_1',
            sessionId: 's1',
            createdAt: 1,
            kind: 'toolResult',
            version: 1,
            toolCallId: 'call_1|fc_1',
            toolName: 'todo',
            content: [{ type: 'text', text: 'Successfully updated todo list (1 items).' }],
            displayMetadata,
            isError: false,
        }])

        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({
            kind: 'toolResult',
            toolCallId: 'call_1|fc_1',
            toolName: 'todo',
            displayMetadata,
        })
        expect((entries[0] as Extract<ConversationEntry, { kind: 'toolResult' }>).displayMetadata).not.toBe(displayMetadata)
        expect(migrateLegacyMessages('s1', JSON.parse(JSON.stringify(entries)))).toEqual(entries)
    })

    it('preserves special own keys in tool result display metadata', () => {
        const displayMetadata = JSON.parse('{"__proto__":{"todoRevision":42}}') as Record<string, unknown>
        const entries = migrateLegacyMessages('s1', [{
            id: 'tool-result:s1:call_proto',
            sessionId: 's1',
            createdAt: 1,
            kind: 'toolResult',
            version: 1,
            toolCallId: 'call_proto|fc_1',
            toolName: 'todo',
            content: [{ type: 'text', text: 'result' }],
            displayMetadata,
            isError: false,
        }])

        const migrated = (entries[0] as Extract<ConversationEntry, { kind: 'toolResult' }>).displayMetadata as Record<string, unknown>
        expect(Object.prototype.hasOwnProperty.call(migrated, '__proto__')).toBe(true)
        expect((migrated.__proto__ as Record<string, unknown>).todoRevision).toBe(42)
        expect(({} as Record<string, unknown>).todoRevision).toBeUndefined()
        expect(migrateLegacyMessages('s1', JSON.parse(JSON.stringify(entries)))).toEqual(entries)
    })

    it('round-trips isolated accounting without adding isolated chat messages', () => {
        const invocation = { id: 'isolated-B', model: 'model-B', parentToolCallId: 'call_A', usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
        const entries = migrateLegacyMessages('s1', [{ id: 'tool-A', sessionId: 's1', createdAt: 1, kind: 'toolResult', toolCallId: 'call_A', toolName: 'delegated', content: [{ type: 'text', text: 'findings' }], isError: false, isolatedModelInvocations: [invocation] }])
        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({ kind: 'toolResult', toolCallId: 'call_A', isolatedModelInvocations: [invocation] })
        expect(migrateLegacyMessages('s1', JSON.parse(JSON.stringify(entries)))).toEqual(entries)
    })
    it('migrates a legacy tool result into a separate canonical entry', () => {
        const entries = migrateLegacyMessages('s1', [
            {
                id: 'a1',
                sessionId: 's1',
                role: 'assistant',
                content: '',
                parts: [{
                    type: 'tool_call',
                    id: 'call_1|fc_1',
                    name: 'read',
                    args: { path: 'a.ts' },
                    status: 'done',
                    result: 'file text',
                }],
                createdAt: 1,
            },
        ])

        expect(entries.map((entry) => entry.kind)).toEqual(['assistant', 'toolResult'])
        expect(entries[1]).toMatchObject({
            toolCallId: 'call_1|fc_1',
            toolName: 'read',
            isError: false,
        })
        expect(entries[0]).toMatchObject({
            kind: 'assistant',
            id: 'a1',
            sessionId: 's1',
            content: [{
                type: 'toolCall',
                id: 'call_1|fc_1',
                name: 'read',
                arguments: { path: 'a.ts' },
            }],
        })
        expect(entries[1]).toMatchObject({
            id: 'tool-result:s1:call_1',
            content: [{ type: 'text', text: 'file text' }],
        })
    })

    it('normalizes streaming and running states to aborted', () => {
        const entries = migrateLegacyMessages('s1', [
            {
                id: 'a1',
                sessionId: 's1',
                role: 'assistant',
                content: 'partial',
                status: 'streaming',
                parts: [
                    { type: 'text', text: 'partial' },
                    {
                        type: 'tool_call',
                        id: 't1',
                        name: 'bash',
                        args: { command: 'ls' },
                        status: 'running',
                    },
                    {
                        type: 'tool_call',
                        id: 't2',
                        name: 'read',
                        args: { path: 'x' },
                        status: 'awaiting_approval',
                    },
                ],
                createdAt: 10,
            },
        ])

        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({
            kind: 'assistant',
            status: 'aborted',
            stopReason: 'aborted',
        })
        const assistant = entries[0]
        if (assistant.kind !== 'assistant') {
            throw new Error('expected assistant entry')
        }
        expect(assistant.content).toEqual([
            { type: 'text', text: 'partial' },
            {
                type: 'toolCall',
                id: 't1',
                name: 'bash',
                arguments: { command: 'ls' },
            },
            {
                type: 'toolCall',
                id: 't2',
                name: 'read',
                arguments: { path: 'x' },
            },
        ])
    })

    it('returns an empty array for unknown or invalid input', () => {
        expect(migrateLegacyMessages('s1', null)).toEqual([])
        expect(migrateLegacyMessages('s1', undefined)).toEqual([])
        expect(migrateLegacyMessages('s1', 'not-an-array')).toEqual([])
        expect(migrateLegacyMessages('s1', { role: 'user' })).toEqual([])
        expect(migrateLegacyMessages('s1', [null, 42, 'x', { foo: 'bar' }])).toEqual([])
    })

    it('is idempotent for migrated and already-canonical entries', () => {
        const legacy = [
            {
                id: 'u1',
                sessionId: 's1',
                role: 'user',
                content: 'hello',
                createdAt: 1,
            },
            {
                id: 'a1',
                sessionId: 's1',
                role: 'assistant',
                content: '',
                status: 'done',
                parts: [{
                    type: 'tool_call',
                    id: 'call_1',
                    name: 'read',
                    args: { path: 'a.ts' },
                    status: 'done',
                    result: 'file text',
                }],
                createdAt: 2,
            },
            {
                id: 'sys1',
                sessionId: 's1',
                role: 'system',
                content: 'you are helpful',
                createdAt: 0,
            },
        ]

        const once = migrateLegacyMessages('s1', legacy)
        const twice = migrateLegacyMessages('s1', once)
        expect(twice).toEqual(once)

        const canonical: ConversationEntry[] = [
            {
                id: 'u2',
                sessionId: 's1',
                createdAt: 3,
                kind: 'user',
                version: 1,
                content: [{ type: 'text', text: 'again' }],
            },
        ]
        expect(migrateLegacyMessages('s1', canonical)).toEqual(canonical)
    })

    it('preserves and trims per-turn effort on canonical entries after restart', () => {
        const persisted = [
            { id: 'u1', kind: 'user', version: 1, content: [{ type: 'text', text: 'Hello' }], reasoningEffort: ' low ' },
            { id: 'a1', kind: 'assistant', version: 1, status: 'done', stopReason: 'stop', content: [{ type: 'text', text: 'Hi' }], reasoningEffort: ' high ' },
            { id: 'u2', kind: 'user', version: 1, content: [], reasoningEffort: 42 },
            { id: 'a2', kind: 'assistant', version: 1, status: 'done', content: [], reasoningEffort: { id: 'low' } },
        ]
        const entries = migrateLegacyMessages('s1', persisted)
        expect(entries[0]).toMatchObject({ kind: 'user', reasoningEffort: 'low' })
        expect(entries[1]).toMatchObject({ kind: 'assistant', reasoningEffort: 'high' })
        expect(entries[2]).not.toHaveProperty('reasoningEffort')
        expect(entries[3]).not.toHaveProperty('reasoningEffort')
        expect(migrateLegacyMessages('s1', JSON.parse(JSON.stringify(entries)))).toEqual(entries)
    })

    it('converts legacy system messages into internal prefixed user entries that never project as user bubbles', () => {
        const entries = migrateLegacyMessages('s1', [
            {
                id: 'sys1',
                sessionId: 's1',
                role: 'system',
                content: 'remember the project root',
                createdAt: 5,
            },
        ])

        expect(entries).toEqual([
            {
                id: 'sys1',
                sessionId: 's1',
                createdAt: 5,
                kind: 'user',
                version: 1,
                visibility: 'internal',
                content: [{
                    type: 'text',
                    text: '[Legacy system context]\nremember the project root',
                }],
            },
        ])
        expect(projectConversation(entries)).toEqual([])
    })

    it('does not duplicate tool results already present as separate entries', () => {
        const assistantWithInlineResult = {
            id: 'a1',
            sessionId: 's1',
            role: 'assistant' as const,
            content: '',
            parts: [{
                type: 'tool_call' as const,
                id: 'call_1',
                name: 'read',
                args: { path: 'a.ts' },
                status: 'done' as const,
                result: 'file text',
            }],
            createdAt: 1,
        }

        const first = migrateLegacyMessages('s1', [assistantWithInlineResult])
        const second = migrateLegacyMessages('s1', first)
        const toolResults = second.filter((entry) => entry.kind === 'toolResult')
        expect(toolResults).toHaveLength(1)
        expect(toolResults[0]).toMatchObject({
            id: 'tool-result:s1:call_1',
            toolCallId: 'call_1',
        })
    })

    it('preserves valid usage from legacy assistant messages', () => {
        const usage = {
            input: 10,
            output: 20,
            cacheRead: 1,
            cacheWrite: 2,
            totalTokens: 33,
            cost: {
                input: 0.01,
                output: 0.02,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0.03,
            },
        }

        const entries = migrateLegacyMessages('s1', [
            {
                id: 'a1',
                sessionId: 's1',
                role: 'assistant',
                content: 'hello',
                status: 'done',
                usage,
                createdAt: 1,
            },
        ])

        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({
            kind: 'assistant',
            usage,
        })
    })

    it('aborts recovery when a tool part is still running even if assistant status is done', () => {
        const entries = migrateLegacyMessages('s1', [
            {
                id: 'a1',
                sessionId: 's1',
                role: 'assistant',
                content: '',
                status: 'done',
                stopReason: 'pending',
                parts: [{
                    type: 'tool_call',
                    id: 't1',
                    name: 'bash',
                    args: { command: 'sleep 10' },
                    status: 'running',
                }],
                createdAt: 1,
            },
        ])

        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({
            kind: 'assistant',
            status: 'aborted',
            stopReason: 'aborted',
        })
    })

    it('aborts recovery when a tool part is awaiting approval and assistant has no status', () => {
        const entries = migrateLegacyMessages('s1', [
            {
                id: 'a1',
                sessionId: 's1',
                role: 'assistant',
                content: '',
                stopReason: 'pending',
                parts: [{
                    type: 'tool_call',
                    id: 't2',
                    name: 'write',
                    args: { path: 'x' },
                    status: 'awaiting_approval',
                }],
                createdAt: 2,
            },
        ])

        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({
            kind: 'assistant',
            status: 'aborted',
            stopReason: 'aborted',
        })
    })

    it('keeps top-level assistant text when parts only contain tool calls', () => {
        const entries = migrateLegacyMessages('s1', [
            {
                id: 'a1',
                sessionId: 's1',
                role: 'assistant',
                content: 'I will read the file',
                status: 'done',
                parts: [{
                    type: 'tool_call',
                    id: 'call_1',
                    name: 'read',
                    args: { path: 'a.ts' },
                    status: 'done',
                    result: 'file text',
                }],
                createdAt: 1,
            },
        ])

        const assistant = entries[0]
        if (assistant.kind !== 'assistant') {
            throw new Error('expected assistant entry')
        }
        expect(assistant.content).toEqual([
            { type: 'text', text: 'I will read the file' },
            {
                type: 'toolCall',
                id: 'call_1',
                name: 'read',
                arguments: { path: 'a.ts' },
            },
        ])
    })

    it('produces stable deterministic ids for missing message and tool ids', () => {
        const payload = [
            {
                role: 'user',
                content: 'hello from stable migration',
                createdAt: 11,
            },
            {
                role: 'assistant',
                content: '',
                createdAt: 12,
                parts: [{
                    type: 'tool_call',
                    name: 'read',
                    args: { path: 'stable.ts' },
                    status: 'done',
                    result: 'ok',
                }],
            },
        ]

        const first = migrateLegacyMessages('session-stable', payload)
        const second = migrateLegacyMessages('session-stable', payload)

        expect(first).toEqual(second)
        expect(first.map((entry) => entry.id)).toEqual(
            second.map((entry) => entry.id),
        )
        for (const entry of first) {
            expect(entry.id).toMatch(/^[a-z0-9:-]+$/i)
            expect(entry.id.includes('undefined')).toBe(false)
            expect(entry.id.length).toBeGreaterThan(0)
        }
        const assistant = first.find((entry) => entry.kind === 'assistant')
        if (!assistant || assistant.kind !== 'assistant') {
            throw new Error('expected assistant entry')
        }
        const toolCall = assistant.content.find((block) => block.type === 'toolCall')
        if (!toolCall || toolCall.type !== 'toolCall') {
            throw new Error('expected toolCall block')
        }
        expect(toolCall.id).toBeTruthy()
        const toolResult = first.find((entry) => entry.kind === 'toolResult')
        expect(toolResult).toMatchObject({
            toolCallId: toolCall.id,
            id: `tool-result:session-stable:${toolCall.id}`,
        })
    })

    it('does not throw and yields stable ids for cyclic legacy payloads without ids', () => {
        const cyclic: Record<string, unknown> = {
            role: 'user',
            content: 'cyclic payload',
            createdAt: 42,
        }
        cyclic.self = cyclic

        let first: ConversationEntry[] = []
        let second: ConversationEntry[] = []
        expect(() => {
            first = migrateLegacyMessages('session-cycle', [cyclic])
        }).not.toThrow()
        expect(() => {
            second = migrateLegacyMessages('session-cycle', [cyclic])
        }).not.toThrow()

        expect(first).toHaveLength(1)
        expect(first).toEqual(second)
        expect(first[0]).toMatchObject({
            kind: 'user',
            sessionId: 'session-cycle',
            content: [{ type: 'text', text: 'cyclic payload' }],
        })
        expect(first[0].id).toMatch(/^[a-z0-9:-]+$/i)
        expect(first[0].id.includes('undefined')).toBe(false)
    })

    it('does not throw and yields stable ids for extremely nested legacy payloads without ids', () => {
        // Build a chain deep enough to blow naive recursion without depth bounds.
        let nested: Record<string, unknown> = { leaf: 'end' }
        for (let i = 0; i < 5000; i += 1) {
            nested = { child: nested }
        }
        const payload = {
            role: 'user',
            content: 'deep payload',
            createdAt: 7,
            meta: nested,
        }

        let first: ConversationEntry[] = []
        let second: ConversationEntry[] = []
        expect(() => {
            first = migrateLegacyMessages('session-deep', [payload])
        }).not.toThrow()
        expect(() => {
            second = migrateLegacyMessages('session-deep', [payload])
        }).not.toThrow()

        expect(first).toHaveLength(1)
        expect(first).toEqual(second)
        expect(first[0]).toMatchObject({
            kind: 'user',
            sessionId: 'session-deep',
            content: [{ type: 'text', text: 'deep payload' }],
        })
        expect(first[0].id).toMatch(/^[a-z0-9:-]+$/i)
        expect(first[0].id.includes('undefined')).toBe(false)
    })

    it('preserves responseId and forces aborted stopReason/errorMessage on restart streaming', () => {
        const entries = migrateLegacyMessages('s1', [
            {
                id: 'a1',
                sessionId: 's1',
                kind: 'assistant',
                version: 1,
                createdAt: 1,
                content: [{ type: 'text', text: 'partial' }],
                status: 'streaming',
                stopReason: 'pending',
                responseId: 'resp-keep',
            },
        ])
        expect(entries[0]).toMatchObject({
            kind: 'assistant',
            status: 'aborted',
            stopReason: 'aborted',
            responseId: 'resp-keep',
            errorMessage: 'Interrupted by session restart',
        })
    })

    it('live mode preserves streaming and does not abort', () => {
        const entries = migrateLegacyMessages(
            's1',
            [
                {
                    id: 'a1',
                    sessionId: 's1',
                    role: 'assistant',
                    content: 'partial',
                    status: 'streaming',
                    createdAt: 1,
                },
            ],
            { mode: 'live' },
        )
        expect(entries[0]).toMatchObject({
            kind: 'assistant',
            status: 'streaming',
            stopReason: 'pending',
        })
    })

    it('normalizes tool result ids and dedupes by normalized call_id first-wins', () => {
        const entries = migrateLegacyMessages('s1', [
            {
                id: 'old-1',
                sessionId: 's1',
                kind: 'toolResult',
                version: 1,
                createdAt: 1,
                toolCallId: 'call_1|fc_a',
                toolName: 'read',
                content: [{ type: 'text', text: 'first' }],
                isError: false,
            },
            {
                id: 'old-2',
                sessionId: 's1',
                kind: 'toolResult',
                version: 1,
                createdAt: 2,
                toolCallId: 'call_1|fc_b',
                toolName: 'read',
                content: [{ type: 'text', text: 'second' }],
                isError: false,
            },
        ])
        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({
            id: 'tool-result:s1:call_1',
            toolCallId: 'call_1|fc_a',
            content: [{ type: 'text', text: 'first' }],
        })
    })

    it('deep-clones canonical input so caller mutation cannot affect output', () => {
        const args = { path: 'a.ts' }
        const input = [
            {
                id: 'a1',
                sessionId: 's1',
                kind: 'assistant',
                version: 1,
                createdAt: 1,
                status: 'done',
                stopReason: 'stop',
                content: [
                    {
                        type: 'toolCall',
                        id: 't1',
                        name: 'read',
                        arguments: args,
                    },
                ],
            },
        ]
        const entries = migrateLegacyMessages('s1', input)
        args.path = 'mutated'
        const block = (entries[0] as { content: Array<{ arguments?: { path: string } }> })
            .content[0]
        expect(block.arguments?.path).toBe('a.ts')
    })

    it('preserves visibility on canonical user, assistant, toolResult, and compaction entries across restart hydration', () => {
        const persisted = [
            {
                id: 'u-int',
                sessionId: 'bot-s1',
                kind: 'user',
                version: 1,
                createdAt: 100,
                visibility: 'internal',
                content: [{ type: 'text', text: '[CPA Bot Initial Wakeup]' }],
            },
            {
                id: 'a-int',
                sessionId: 'bot-s1',
                kind: 'assistant',
                version: 1,
                createdAt: 101,
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [{ type: 'toolCall', id: 'tc-1', name: 'bot_set_timer', arguments: { delay_seconds: 60 } }],
            },
            {
                id: 'tr-int',
                sessionId: 'bot-s1',
                kind: 'toolResult',
                version: 1,
                createdAt: 102,
                visibility: 'internal',
                toolCallId: 'tc-1',
                toolName: 'bot_set_timer',
                content: [{ type: 'text', text: 'scheduled' }],
                isError: false,
            },
            {
                id: 'cmp-int',
                sessionId: 'bot-s1',
                kind: 'compaction',
                version: 1,
                createdAt: 103,
                visibility: 'internal',
                summary: 'silent summary',
                firstKeptEntryId: 'u-vis',
            },
            {
                id: 'u-vis',
                sessionId: 'bot-s1',
                kind: 'user',
                version: 1,
                createdAt: 104,
                visibility: 'visible',
                content: [{ type: 'text', text: 'Hello bot' }],
            },
        ]

        const migrated = migrateLegacyMessages('bot-s1', persisted, { mode: 'restart' })
        expect(migrated.map((e) => e.visibility)).toEqual([
            'internal',
            'internal',
            'internal',
            'internal',
            'visible',
        ])
        expect(migrateLegacyMessages('bot-s1', JSON.parse(JSON.stringify(migrated)))).toEqual(migrated)
    })

    it('preserves visibility on legacy messages and heals previously migrated legacy system entries before projection', () => {
        const migrated = migrateLegacyMessages('bot-s2', [
            {
                id: 'legacy-int-user',
                sessionId: 'bot-s2',
                role: 'user',
                visibility: 'internal',
                content: 'Background check trigger',
                createdAt: 10,
            },
            {
                id: 'legacy-int-assistant',
                sessionId: 'bot-s2',
                role: 'assistant',
                visibility: 'internal',
                content: 'Silent reasoning',
                status: 'done',
                createdAt: 11,
            },
            {
                id: 'legacy-sys-role',
                sessionId: 'bot-s2',
                role: 'system',
                content: 'Injected runtime instruction',
                createdAt: 12,
            },
            {
                id: 'already-migrated-sys',
                sessionId: 'bot-s2',
                kind: 'user',
                version: 1,
                createdAt: 13,
                content: [{ type: 'text', text: '[Legacy system context]\nOlder migrated system note' }],
            },
        ], { mode: 'restart' })

        expect(migrated.map((e) => e.visibility)).toEqual([
            'internal',
            'internal',
            'internal',
            'internal',
        ])
        expect(projectConversation(migrated, { isBotSession: true })).toEqual([])
    })

    it('preserves assistant.interrupted and compaction openTurnId/openTurnStartedAt across live and restart hydration', () => {
        const raw = [
            {
                id: 'a-int',
                sessionId: 's-persist',
                createdAt: 100,
                kind: 'assistant',
                version: 1,
                content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }],
                status: 'done',
                stopReason: 'toolUse',
                interrupted: true,
                reasoningEffort: 'persistent',
            },
            {
                id: 'comp-open',
                sessionId: 's-persist',
                createdAt: 200,
                kind: 'compaction',
                version: 1,
                summary: 'Compacted summary',
                firstKeptEntryId: 'a-int',
                openTurnId: 'u-root',
                openTurnStartedAt: 50,
            },
        ]
        for (const mode of ['live', 'restart'] as const) {
            const hydrated = migrateLegacyMessages('s-persist', JSON.parse(JSON.stringify(raw)), { mode })
            expect(hydrated).toHaveLength(2)
            expect(hydrated[0]).toMatchObject({
                kind: 'assistant',
                interrupted: true,
                reasoningEffort: 'persistent',
            })
            expect(hydrated[1]).toMatchObject({
                kind: 'compaction',
                openTurnId: 'u-root',
                openTurnStartedAt: 50,
            })
        }
    })
})
