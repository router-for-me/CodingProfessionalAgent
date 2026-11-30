import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { AssistantEntry, AssistantStreamEvent } from '@cpa/plugin-api'
import {
    DEFAULT_MAX_TOOL_ARGUMENT_CHARS,
    FILE_CONTENT_MAX_TOOL_ARGUMENT_CHARS,
    parseCodexEvents,
} from './codexStream'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

function loadFixture(name: string): unknown[] {
    const raw = readFileSync(join(fixturesDir, name), 'utf8')
    return raw
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('//'))
        .map((line) => JSON.parse(line) as unknown)
}

async function* asAsync<T>(items: readonly T[]): AsyncGenerator<T> {
    for (const item of items) {
        yield item
    }
}

async function collect(
    gen: AsyncGenerator<AssistantStreamEvent, AssistantEntry>,
): Promise<{ events: AssistantStreamEvent[]; result?: AssistantEntry; error?: unknown }> {
    const events: AssistantStreamEvent[] = []
    try {
        while (true) {
            const next = await gen.next()
            if (next.done) {
                return { events, result: next.value }
            }
            events.push(next.value)
        }
    } catch (error) {
        return { events, error }
    }
}

function seedAssistant(overrides: Partial<AssistantEntry> = {}): AssistantEntry {
    return {
        id: 'asst_seed',
        sessionId: 'session-1',
        createdAt: 1,
        kind: 'assistant',
        model: 'gpt-test',
        content: [],
        status: 'streaming',
        stopReason: 'pending',
        ...overrides,
    }
}

describe('parseCodexEvents', () => {
    it('streams text deltas and writes usage/responseId/signatures', async () => {
        const { events, result, error } = await collect(
            parseCodexEvents(asAsync(loadFixture('text-complete.jsonl')), seedAssistant()),
        )
        expect(error).toBeUndefined()
        expect(events[0]).toMatchObject({ type: 'start' })
        expect(events).toContainEqual(
            expect.objectContaining({
                type: 'text-delta',
                delta: 'Hello',
            }),
        )
        expect(events).toContainEqual(
            expect.objectContaining({
                type: 'text-end',
                content: 'Hello world',
            }),
        )
        expect(events[events.length - 1]).toMatchObject({
            type: 'done',
            reason: 'stop',
        })
        expect(result?.responseId).toBe('resp_text_1')
        expect(result?.status).toBe('done')
        expect(result?.stopReason).toBe('stop')
        expect(result?.usage).toEqual({
            input: 8,
            output: 4,
            cacheRead: 2,
            cacheWrite: 0,
            reasoning: 0,
            totalTokens: 14,
            costKnown: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        })
        const text = result?.content.find((b) => b.type === 'text')
        expect(text).toMatchObject({
            type: 'text',
            text: 'Hello world',
            signature: JSON.stringify({ v: 1, id: 'msg_1', phase: 'final_answer' }),
        })
        // Scratch partialJson must never remain on content blocks.
        for (const block of result?.content ?? []) {
            expect(block).not.toHaveProperty('partialJson')
        }
    })

    it('streams thinking summary deltas and persists reasoning signature', async () => {
        const { events, result, error } = await collect(
            parseCodexEvents(asAsync(loadFixture('thinking-complete.jsonl')), seedAssistant()),
        )
        expect(error).toBeUndefined()
        expect(events).toContainEqual(
            expect.objectContaining({ type: 'thinking-delta', delta: 'Step one' }),
        )
        expect(events).toContainEqual(
            expect.objectContaining({ type: 'thinking-delta', delta: '\n\n' }),
        )
        expect(events).toContainEqual(
            expect.objectContaining({ type: 'thinking-end', content: 'Step one\n\nStep two' }),
        )
        const thinking = result?.content.find((b) => b.type === 'thinking')
        expect(thinking?.type).toBe('thinking')
        if (thinking?.type === 'thinking') {
            expect(thinking.thinking).toBe('Step one\n\nStep two')
            expect(thinking.signature).toContain('"type":"reasoning"')
            expect(thinking.signature).toContain('"id":"rs_1"')
            expect(thinking.signature).toContain('"encrypted_content":"enc-1"')
        }
        expect(result?.usage?.reasoning).toBe(5)
        expect(result?.stopReason).toBe('stop')
    })

    it('streams fragmented tool arguments and finalizes call ids', async () => {
        const { events, result, error } = await collect(
            parseCodexEvents(asAsync(loadFixture('tool-call.jsonl')), seedAssistant()),
        )
        expect(error).toBeUndefined()
        expect(events).toContainEqual(
            expect.objectContaining({
                type: 'toolcall-delta',
                delta: '{"path":',
            }),
        )
        expect(events).toContainEqual(
            expect.objectContaining({
                type: 'toolcall-end',
                toolCall: {
                    type: 'toolCall',
                    id: 'call_1|fc_1',
                    name: 'read',
                    arguments: { path: 'src/main.ts' },
                },
            }),
        )
        expect(result?.stopReason).toBe('toolUse')
        const tool = result?.content.find((b) => b.type === 'toolCall')
        expect(tool).toEqual({
            type: 'toolCall',
            id: 'call_1|fc_1',
            name: 'read',
            arguments: { path: 'src/main.ts' },
        })
        expect(tool).not.toHaveProperty('partialJson')
    })

    it('streams two tool calls with distinct composite ids', async () => {
        const { result, error } = await collect(
            parseCodexEvents(asAsync(loadFixture('two-tools.jsonl')), seedAssistant()),
        )
        expect(error).toBeUndefined()
        const tools = (result?.content ?? []).filter((b) => b.type === 'toolCall')
        expect(tools).toEqual([
            {
                type: 'toolCall',
                id: 'call_a|fc_a',
                name: 'read',
                arguments: { path: 'a.ts' },
            },
            {
                type: 'toolCall',
                id: 'call_b|fc_b',
                name: 'write',
                arguments: { path: 'b.ts', content: 'x' },
            },
        ])
        expect(result?.stopReason).toBe('toolUse')
        expect(result?.usage?.cacheRead).toBe(1)
        expect(result?.usage?.input).toBe(14)
    })

    it('maps incomplete terminal to length stop reason', async () => {
        const { events, result, error } = await collect(
            parseCodexEvents(asAsync(loadFixture('incomplete.jsonl')), seedAssistant()),
        )
        expect(error).toBeUndefined()
        expect(events[events.length - 1]).toMatchObject({ type: 'done', reason: 'length' })
        expect(result?.stopReason).toBe('length')
        expect(result?.status).toBe('done')
        expect(result?.responseId).toBe('resp_inc_1')
    })

    it('throws on failed terminal and cleans partial state', async () => {
        const seed = seedAssistant()
        const { events, error } = await collect(
            parseCodexEvents(asAsync(loadFixture('failed.jsonl')), seed),
        )
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).toMatch(/upstream failed|server_error/)
        expect(events.some((e) => e.type === 'done')).toBe(false)
        for (const block of seed.content) {
            expect(block).not.toHaveProperty('partialJson')
        }
        expect(seed.status).toBe('error')
        expect(seed.stopReason).toBe('error')
    })

    it('throws on protocol error events', async () => {
        const { error } = await collect(
            parseCodexEvents(asAsync(loadFixture('error-event.jsonl')), seedAssistant()),
        )
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).toMatch(/bad payload|invalid_request/)
    })

    it('rejects non-object final tool arguments with INVALID_TOOL_CALL_ARGUMENTS code', async () => {
        const seed = seedAssistant()
        const { error } = await collect(
            parseCodexEvents(asAsync(loadFixture('invalid-json-tool.jsonl')), seed),
        )
        expect(error).toBeInstanceOf(Error)
        expect((error as Error & { code?: string }).code).toBe('INVALID_TOOL_CALL_ARGUMENTS')
        expect(String(error)).toMatch(/strict JSON object|Invalid tool call arguments/i)
        for (const block of seed.content) {
            expect(block).not.toHaveProperty('partialJson')
        }
    })

    it('throws when stream ends before response.completed', async () => {
        const { error } = await collect(
            parseCodexEvents(
                asAsync(loadFixture('close-before-completion.jsonl')),
                seedAssistant(),
            ),
        )
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).toContain('Codex stream closed before response.completed')
    })

    it('falls back to accumulated partialJson when final item.arguments is empty string', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_empty_args', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_empty',
                    call_id: 'call_empty',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":"via-partial"}',
            },
            {
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_empty',
                    call_id: 'call_empty',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_empty_args',
                    status: 'completed',
                    usage: {
                        input_tokens: 1,
                        output_tokens: 1,
                        total_tokens: 2,
                    },
                },
            },
        ]
        const { events: streamEvents, result, error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant()),
        )
        expect(error).toBeUndefined()
        expect(streamEvents).toContainEqual(
            expect.objectContaining({
                type: 'toolcall-end',
                toolCall: {
                    type: 'toolCall',
                    id: 'call_empty|fc_empty',
                    name: 'read',
                    arguments: { path: 'via-partial' },
                },
            }),
        )
        expect(result?.stopReason).toBe('toolUse')
    })

    it('collects terminal response.output wire items with output_item.done fallback', async () => {
        const doneItem = {
            type: 'message',
            id: 'msg_wire',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'from-done', annotations: [] }],
        }
        const withoutOutput = [
            { type: 'response.created', response: { id: 'resp_no_out', status: 'in_progress' } },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'message', id: 'msg_wire', role: 'assistant', status: 'in_progress', content: [] },
            },
            { type: 'response.output_text.delta', output_index: 0, delta: 'from-done' },
            { type: 'response.output_item.done', output_index: 0, item: doneItem },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_no_out',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                },
            },
        ]
        let collected: unknown[] | undefined
        const first = await collect(
            parseCodexEvents(asAsync(withoutOutput), seedAssistant(), {
                onTerminal: (meta) => {
                    collected = meta.responseOutput
                },
            }),
        )
        expect(first.error).toBeUndefined()
        expect(collected).toEqual([doneItem])

        const wireOutput = [
            {
                type: 'message',
                id: 'msg_out',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'from-output', annotations: [] }],
            },
        ]
        collected = undefined
        const withOutput = [
            { type: 'response.created', response: { id: 'resp_out', status: 'in_progress' } },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'message', id: 'msg_out', role: 'assistant', status: 'in_progress', content: [] },
            },
            { type: 'response.output_text.delta', output_index: 0, delta: 'from-output' },
            {
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                    type: 'message',
                    id: 'msg_out',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'from-output', annotations: [] }],
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_out',
                    status: 'completed',
                    output: wireOutput,
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                },
            },
        ]
        const second = await collect(
            parseCodexEvents(asAsync(withOutput), seedAssistant(), {
                onTerminal: (meta) => {
                    collected = meta.responseOutput
                },
            }),
        )
        expect(second.error).toBeUndefined()
        expect(collected).toEqual(wireOutput)
        // Collector receives a copy; mutating source must not alter captured baseline.
        wireOutput.push({
            type: 'message',
            id: 'msg_mut',
            role: 'assistant',
            status: 'completed',
            content: [],
        })
        expect(collected).toHaveLength(1)
    })

    it('preserves native web search items and citations from done and completed outputs', async () => {
        const doneSearch = {
            type: 'web_search_call',
            id: 'ws_1',
            status: 'in_progress',
            action: { type: 'search', query: 'news' },
        }
        const finalSearch = {
            type: 'web_search_call',
            id: 'ws_1',
            status: 'completed',
            action: { type: 'search', query: 'news', sources: [{ url: 'https://example.test' }] },
            results: [{ title: 'Claude result', url: 'https://example.test' }],
        }
        const citation = {
            type: 'url_citation',
            url: 'https://example.test',
            title: 'Example',
        }
        const claudeCitation = {
            type: 'web_search_result_location',
            url: 'https://claude.test',
        }
        const wireEvents = [
            { type: 'response.created', response: { id: 'resp_search', status: 'in_progress' } },
            { type: 'response.output_item.done', output_index: 0, item: doneSearch },
            { type: 'response.output_text.annotation.added', annotation: claudeCitation },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_search',
                    status: 'completed',
                    output: [
                        finalSearch,
                        {
                            type: 'message',
                            id: 'msg_search',
                            role: 'assistant',
                            status: 'completed',
                            content: [{ type: 'output_text', text: 'answer', annotations: [citation] }],
                        },
                    ],
                    usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
                },
            },
        ]

        const { result, error } = await collect(
            parseCodexEvents(asAsync(wireEvents), seedAssistant()),
        )
        expect(error).toBeUndefined()
        expect(result?.nativeToolCalls).toEqual([finalSearch])
        expect(result?.annotations).toEqual([claudeCitation, citation])
        expect(result?.content.some((block) => block.type === 'toolCall')).toBe(false)
    })

    it('preserves accumulated text when message output_item.done omits content', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_missing_content', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'message',
                    id: 'msg_acc',
                    role: 'assistant',
                    status: 'in_progress',
                    content: [],
                },
            },
            {
                type: 'response.output_text.delta',
                output_index: 0,
                delta: 'accumulated',
            },
            {
                type: 'response.output_text.delta',
                output_index: 0,
                delta: ' text',
            },
            {
                type: 'response.output_item.done',
                output_index: 0,
                // content intentionally omitted — must not wipe deltas with ''.
                item: {
                    type: 'message',
                    id: 'msg_acc',
                    role: 'assistant',
                    status: 'completed',
                    phase: 'final_answer',
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_missing_content',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                },
            },
        ]
        const { events: streamEvents, result, error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant()),
        )
        expect(error).toBeUndefined()
        expect(streamEvents).toContainEqual(
            expect.objectContaining({
                type: 'text-end',
                content: 'accumulated text',
            }),
        )
        const text = result?.content.find((b) => b.type === 'text')
        expect(text).toMatchObject({
            type: 'text',
            text: 'accumulated text',
        })
    })

    it('retains earlier native results, sources and errors when final copies are sparse', async () => {
        const source = { url: 'https://example.org/' }
        const nativeError = { type: 'web_search_tool_result_error', error_code: 'unavailable' }
        const search = { id: 'ws-B', type: 'web_search_call', status: 'failed', results: [nativeError], action: { sources: [source] } }
        const { result } = await collect(parseCodexEvents(asAsync([
            { type: 'response.output_item.done', output_index: 0, item: search },
            { type: 'response.completed', response: { status: 'completed', output: [{ id: 'ws-B', type: 'web_search_call', status: 'completed', results: [], action: { sources: [] } }] } },
        ]), seedAssistant()))
        expect(result?.nativeToolCalls).toEqual([search])
    })

    it('hydrates terminal-only findings and does not duplicate finalized text', async () => {
        const message = { id: 'msg-B', type: 'message', content: [{ type: 'output_text', text: 'Final findings' }] }
        const search = { id: 'ws-B', type: 'web_search_call', status: 'completed' }
        for (const streamed of [false, true]) {
            const wire = [
                ...(streamed ? [{ type: 'response.output_item.done', output_index: 1, item: message }] : []),
                { type: 'response.completed', response: { status: 'completed', output: [search, message] } },
            ]
            const { result, error } = await collect(parseCodexEvents(asAsync(wire), seedAssistant()))
            expect(error).toBeUndefined()
            expect(result?.content.filter((block) => block.type === 'text')).toEqual([expect.objectContaining({ text: 'Final findings' })])
            expect(result?.nativeToolCalls).toEqual([search])
        }
    })

    it('retains native evidence without an output index and preserves failed-response usage', async () => {
        const seed = seedAssistant()
        const search = { id: 'ws-B', type: 'web_search_call', status: 'failed' }
        await collect(parseCodexEvents(asAsync([
            { type: 'response.output_item.done', item: search },
            { type: 'response.failed', response: { status: 'failed', error: { message: 'failed' }, usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } },
        ]), seed))
        expect(seed.nativeToolCalls).toEqual([search])
        expect(seed.usage?.totalTokens).toBe(5)
    })

    it('rejects excessive response metadata rather than unbounded citation processing', async () => {
        const annotations = Array.from({ length: 257 }, (_, i) => ({ type: 'url_citation', url: `https://example.org/${i}` }))
        const seed = seedAssistant()
        await collect(parseCodexEvents(asAsync([{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'text', annotations }] }] } }]), seed))
        expect(seed.status).toBe('error')
        expect(seed.errorMessage).toContain('annotation limit')
    })

    it('preserves reasoning deltas when output_item.done omits summary/content fields', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_rs_missing', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'reasoning',
                    id: 'rs_1',
                    summary: [],
                },
            },
            {
                type: 'response.reasoning_summary_text.delta',
                output_index: 0,
                delta: 'think-delta',
            },
            {
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                    type: 'reasoning',
                    id: 'rs_1',
                    // summary/content omitted — keep accumulated thinking
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_rs_missing',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                },
            },
        ]
        const { result, error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant()),
        )
        expect(error).toBeUndefined()
        const thinking = result?.content.find((b) => b.type === 'thinking')
        expect(thinking).toMatchObject({
            type: 'thinking',
            thinking: 'think-delta',
        })
    })

    it('uses parse-on-done: emits toolcall-delta without parsing arguments until done', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_parse_on_done', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_pod',
                    call_id: 'call_pod',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":"src/',
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: 'app.ts"}',
            },
            {
                type: 'response.function_call_arguments.done',
                output_index: 0,
                arguments: '{"path":"src/app.ts"}',
            },
            {
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_pod',
                    call_id: 'call_pod',
                    name: 'read',
                    arguments: '{"path":"src/app.ts"}',
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_parse_on_done',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                },
            },
        ]

        const deltaSnapshots: Array<{ delta: string; argumentsSnapshot: Record<string, unknown> }> = []
        let endArguments: Record<string, unknown> | undefined
        const gen = parseCodexEvents(asAsync(events), seedAssistant())

        while (true) {
            const next = await gen.next()
            if (next.done) break
            const ev = next.value
            if (ev.type === 'toolcall-delta') {
                const block = ev.partial.content[ev.contentIndex]
                expect(block?.type).toBe('toolCall')
                if (block?.type === 'toolCall') {
                    deltaSnapshots.push({
                        delta: ev.delta,
                        argumentsSnapshot: { ...block.arguments },
                    })
                }
            }
            if (ev.type === 'toolcall-end') {
                endArguments = { ...ev.toolCall.arguments }
            }
        }

        expect(deltaSnapshots).toEqual([
            { delta: '{"path":"src/', argumentsSnapshot: {} },
            { delta: 'app.ts"}', argumentsSnapshot: {} },
        ])
        expect(endArguments).toEqual({ path: 'src/app.ts' })
    })

    it('aborts tool call stream with MODEL_DEGENERATION_ABORTED on repetition loops', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_degen_tool', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_degen',
                    call_id: 'call_degen',
                    name: 'exec',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"source":"',
            },
            ...Array.from({ length: 120 }, () => ({
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '`,1;',
            })),
        ]

        const seed = seedAssistant()
        const { error } = await collect(parseCodexEvents(asAsync(events), seed))

        expect(error).toBeInstanceOf(Error)
        expect((error as Error & { code?: string }).code).toBe('MODEL_DEGENERATION_ABORTED')
        expect((error as Error).message).toMatch(/repetition loop/i)
        expect((error as Error).message).toContain('exec')
        expect(seed.status).toBe('error')
        expect(seed.stopReason).toBe('error')
        for (const block of seed.content) {
            expect(block).not.toHaveProperty('partialJson')
        }
    })

    it('aborts text stream with MODEL_DEGENERATION_ABORTED on repetition loops', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_degen_text', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'message',
                    id: 'msg_degen',
                    role: 'assistant',
                    status: 'in_progress',
                    content: [],
                },
            },
            ...Array.from({ length: 120 }, () => ({
                type: 'response.output_text.delta',
                output_index: 0,
                delta: '`,1;',
            })),
        ]

        const seed = seedAssistant()
        const { error } = await collect(parseCodexEvents(asAsync(events), seed))

        expect(error).toBeInstanceOf(Error)
        expect((error as Error & { code?: string }).code).toBe('MODEL_DEGENERATION_ABORTED')
        expect((error as Error).message).toMatch(/repetition loop/i)
        expect(seed.status).toBe('error')
    })

    it('enforces 128 KB argument cap on standard tools and 1 MB cap on write/edit', async () => {
        const buildNonRepeatingJson = (targetChars: number): string => {
            const parts: string[] = ['{"content":"']
            let len = parts[0]!.length
            let line = 0
            while (len + 40 < targetChars) {
                const chunk = `line_${String(line++).padStart(7, '0')}_unique_payload\\n`
                parts.push(chunk)
                len += chunk.length
            }
            parts.push('"}')
            return parts.join('')
        }

        const makeToolEvents = (toolName: string, payload: string) => {
            const chunks: unknown[] = [
                {
                    type: 'response.created',
                    response: { id: `resp_size_${toolName}`, status: 'in_progress' },
                },
                {
                    type: 'response.output_item.added',
                    output_index: 0,
                    item: {
                        type: 'function_call',
                        id: `fc_${toolName}`,
                        call_id: `call_${toolName}`,
                        name: toolName,
                        arguments: '',
                    },
                },
            ]
            const chunkSize = 16_384
            for (let i = 0; i < payload.length; i += chunkSize) {
                chunks.push({
                    type: 'response.function_call_arguments.delta',
                    output_index: 0,
                    delta: payload.slice(i, i + chunkSize),
                })
            }
            chunks.push(
                {
                    type: 'response.function_call_arguments.done',
                    output_index: 0,
                    arguments: payload,
                },
                {
                    type: 'response.output_item.done',
                    output_index: 0,
                    item: {
                        type: 'function_call',
                        id: `fc_${toolName}`,
                        call_id: `call_${toolName}`,
                        name: toolName,
                        arguments: payload,
                    },
                },
                {
                    type: 'response.completed',
                    response: {
                        id: `resp_size_${toolName}`,
                        status: 'completed',
                        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                    },
                },
            )
            return chunks
        }

        const overStandardLimit = buildNonRepeatingJson(DEFAULT_MAX_TOOL_ARGUMENT_CHARS + 4_096)

        // Standard tool (exec) rejects > 128 KB immediately.
        const execResult = await collect(
            parseCodexEvents(asAsync(makeToolEvents('exec', overStandardLimit)), seedAssistant()),
        )
        expect(execResult.error).toBeInstanceOf(Error)
        expect((execResult.error as Error & { code?: string }).code).toBe(
            'TOOL_ARGUMENTS_TOO_LARGE',
        )

        // File-content tools (write, edit) allow payloads > 128 KB up to 1 MB.
        const writeMedium = await collect(
            parseCodexEvents(asAsync(makeToolEvents('write', overStandardLimit)), seedAssistant()),
        )
        expect(writeMedium.error).toBeUndefined()
        expect(writeMedium.result?.stopReason).toBe('toolUse')

        const editMedium = await collect(
            parseCodexEvents(asAsync(makeToolEvents('edit', overStandardLimit)), seedAssistant()),
        )
        expect(editMedium.error).toBeUndefined()
        expect(editMedium.result?.stopReason).toBe('toolUse')

        // File-content tool (write) rejects > 1 MB.
        const overFileLimit = buildNonRepeatingJson(FILE_CONTENT_MAX_TOOL_ARGUMENT_CHARS + 4_096)
        const writeTooLarge = await collect(
            parseCodexEvents(asAsync(makeToolEvents('write', overFileLimit)), seedAssistant()),
        )
        expect(writeTooLarge.error).toBeInstanceOf(Error)
        expect((writeTooLarge.error as Error & { code?: string }).code).toBe(
            'TOOL_ARGUMENTS_TOO_LARGE',
        )
    })

    it('strictly parses valid unclosed tool call deltas when response.completed skips output_item.done', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_unclosed_ok', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_u1',
                    call_id: 'call_u1',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":',
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '"x"}',
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_unclosed_ok',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        const { events: streamEvents, result, error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant()),
        )

        expect(error).toBeUndefined()
        expect(result?.stopReason).toBe('toolUse')
        expect(result?.content).toEqual([
            {
                type: 'toolCall',
                id: 'call_u1|fc_u1',
                name: 'read',
                arguments: { path: 'x' },
            },
        ])
        expect(streamEvents).toContainEqual(
            expect.objectContaining({
                type: 'toolcall-end',
                toolCall: {
                    type: 'toolCall',
                    id: 'call_u1|fc_u1',
                    name: 'read',
                    arguments: { path: 'x' },
                },
            }),
        )
    })

    it('rejects truncated unclosed tool call JSON on response.completed and response.incomplete with INVALID_TOOL_CALL_ARGUMENTS', async () => {
        for (const terminalType of ['response.completed', 'response.incomplete'] as const) {
            const events = [
                {
                    type: 'response.created',
                    response: { id: 'resp_unclosed_bad', status: 'in_progress' },
                },
                {
                    type: 'response.output_item.added',
                    output_index: 0,
                    item: {
                        type: 'function_call',
                        id: 'fc_bad_trunc',
                        call_id: 'call_bad_trunc',
                        name: 'read',
                        arguments: '',
                    },
                },
                {
                    type: 'response.function_call_arguments.delta',
                    output_index: 0,
                    delta: '{"path":"unterminated',
                },
                {
                    type: terminalType,
                    response: {
                        id: 'resp_unclosed_bad',
                        status: terminalType === 'response.incomplete' ? 'incomplete' : 'completed',
                        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                    },
                },
            ]

            const seed = seedAssistant()
            const { events: streamEvents, error } = await collect(
                parseCodexEvents(asAsync(events), seed),
            )

            expect(error).toBeInstanceOf(Error)
            expect((error as Error & { code?: string }).code).toBe(
                'INVALID_TOOL_CALL_ARGUMENTS',
            )
            expect(streamEvents.some((ev) => ev.type === 'done')).toBe(false)
            expect(seed.status).toBe('error')
            expect(seed.stopReason).toBe('error')
        }
    })

    it('rejects empty unclosed tool call on response.completed unless terminal response.output supplies valid arguments', async () => {
        const emptyUnclosed = [
            {
                type: 'response.created',
                response: { id: 'resp_unclosed_empty', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_empty_unclosed',
                    call_id: 'call_empty_unclosed',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_unclosed_empty',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                },
            },
        ]

        const emptySeed = seedAssistant()
        const emptyOutcome = await collect(parseCodexEvents(asAsync(emptyUnclosed), emptySeed))
        expect(emptyOutcome.error).toBeInstanceOf(Error)
        expect((emptyOutcome.error as Error & { code?: string }).code).toBe(
            'INVALID_TOOL_CALL_ARGUMENTS',
        )
        expect(emptyOutcome.events.some((ev) => ev.type === 'done')).toBe(false)
        expect(emptySeed.status).toBe('error')

        // When terminal response.output carries valid arguments for an unclosed slot, use and validate them.
        const withTerminalArgs = [
            {
                type: 'response.created',
                response: { id: 'resp_unclosed_terminal', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_term',
                    call_id: 'call_term',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_unclosed_terminal',
                    status: 'completed',
                    output: [
                        {
                            type: 'function_call',
                            id: 'fc_term',
                            call_id: 'call_term',
                            name: 'read',
                            arguments: '{"path":"from-terminal.ts"}',
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        const terminalOutcome = await collect(
            parseCodexEvents(asAsync(withTerminalArgs), seedAssistant()),
        )
        expect(terminalOutcome.error).toBeUndefined()
        expect(terminalOutcome.result?.stopReason).toBe('toolUse')
        expect(terminalOutcome.result?.content).toEqual([
            {
                type: 'toolCall',
                id: 'call_term|fc_term',
                name: 'read',
                arguments: { path: 'from-terminal.ts' },
            },
        ])
    })

    it('matches unclosed terminal function_call items by identity without overwriting another slot', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_identity_only_b', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_a',
                    call_id: 'call_a',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":"a.ts"}',
            },
            {
                type: 'response.output_item.added',
                output_index: 1,
                item: {
                    type: 'function_call',
                    id: 'fc_b',
                    call_id: 'call_b',
                    name: 'write',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 1,
                delta: '{"path":"b-stale.ts","content":"old"}',
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_identity_only_b',
                    status: 'completed',
                    // Terminal response.output only contains B at index 0.
                    output: [
                        {
                            type: 'function_call',
                            id: 'fc_b',
                            call_id: 'call_b',
                            name: 'write',
                            arguments: '{"path":"b.ts","content":"ok"}',
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        let terminalOutput: unknown[] | undefined
        const { result, error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant(), {
                onTerminal: (meta) => {
                    terminalOutput = meta.responseOutput
                },
            }),
        )

        expect(error).toBeUndefined()
        expect(result?.stopReason).toBe('toolUse')
        expect(result?.content).toEqual([
            {
                type: 'toolCall',
                id: 'call_a|fc_a',
                name: 'read',
                arguments: { path: 'a.ts' },
            },
            {
                type: 'toolCall',
                id: 'call_b|fc_b',
                name: 'write',
                arguments: { path: 'b.ts', content: 'ok' },
            },
        ])
        expect(terminalOutput).toContainEqual({
            type: 'function_call',
            id: 'fc_a',
            call_id: 'call_a',
            name: 'read',
            arguments: '{"path":"a.ts"}',
        })
        expect(terminalOutput).toContainEqual({
            type: 'function_call',
            id: 'fc_b',
            call_id: 'call_b',
            name: 'write',
            arguments: '{"path":"b.ts","content":"ok"}',
        })
    })

    it('prefers matched terminal function_call non-empty arguments over truncated or stale delta buffers', async () => {
        // (a) Truncated delta + complete terminal arguments -> succeeds with terminal arguments.
        const truncatedDeltaEvents = [
            {
                type: 'response.created',
                response: { id: 'resp_term_over_trunc', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_trunc',
                    call_id: 'call_trunc',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":',
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_term_over_trunc',
                    status: 'completed',
                    output: [
                        {
                            type: 'function_call',
                            id: 'fc_trunc',
                            call_id: 'call_trunc',
                            name: 'read',
                            arguments: '{"path":"ok.ts"}',
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        const truncatedOutcome = await collect(
            parseCodexEvents(asAsync(truncatedDeltaEvents), seedAssistant()),
        )
        expect(truncatedOutcome.error).toBeUndefined()
        expect(truncatedOutcome.result?.content).toEqual([
            {
                type: 'toolCall',
                id: 'call_trunc|fc_trunc',
                name: 'read',
                arguments: { path: 'ok.ts' },
            },
        ])

        // (b) Valid stale delta + authoritative terminal arguments -> uses terminal arguments.
        const staleDeltaEvents = [
            {
                type: 'response.created',
                response: { id: 'resp_term_over_stale', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_stale',
                    call_id: 'call_stale',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":"old.ts"}',
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_term_over_stale',
                    status: 'completed',
                    output: [
                        {
                            type: 'function_call',
                            id: 'fc_stale',
                            call_id: 'call_stale',
                            name: 'read',
                            arguments: '{"path":"new.ts"}',
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        const staleOutcome = await collect(
            parseCodexEvents(asAsync(staleDeltaEvents), seedAssistant()),
        )
        expect(staleOutcome.error).toBeUndefined()
        expect(staleOutcome.result?.content).toEqual([
            {
                type: 'toolCall',
                id: 'call_stale|fc_stale',
                name: 'read',
                arguments: { path: 'new.ts' },
            },
        ])
    })

    it('reconstructs canonical function_call wire items in onTerminal responseOutput on delta-only response.completed', async () => {
        const deltaOnlyEvents = [
            {
                type: 'response.created',
                response: { id: 'resp_delta_only', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_delta_only',
                    call_id: 'call_delta_only',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{ "path": "delta.ts" }',
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_delta_only',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        let terminalMeta: { type: string; responseId?: string; responseOutput: unknown[] } | undefined
        const { result, error } = await collect(
            parseCodexEvents(asAsync(deltaOnlyEvents), seedAssistant(), {
                onTerminal: (meta) => {
                    terminalMeta = meta
                },
            }),
        )

        expect(error).toBeUndefined()
        expect(result?.stopReason).toBe('toolUse')
        expect(terminalMeta).toEqual({
            type: 'completed',
            responseId: 'resp_delta_only',
            responseOutput: [
                {
                    type: 'function_call',
                    id: 'fc_delta_only',
                    call_id: 'call_delta_only',
                    name: 'read',
                    arguments: '{"path":"delta.ts"}',
                },
            ],
        })

        // When call_id or tool name is missing and cannot be faithfully reconstructed,
        // do not emit onTerminal with an incomplete continuation baseline.
        const unreconstructibleEvents = [
            {
                type: 'response.created',
                response: { id: 'resp_no_call_id', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":"orphan.ts"}',
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_no_call_id',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        let calledForIncomplete = false
        const incompleteOutcome = await collect(
            parseCodexEvents(asAsync(unreconstructibleEvents), seedAssistant(), {
                onTerminal: () => {
                    calledForIncomplete = true
                },
            }),
        )
        expect(incompleteOutcome.error).toBeUndefined()
        expect(calledForIncomplete).toBe(false)
    })

    it('rejects ambiguous positional terminal binding for id-less unclosed tool calls', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_ambiguous_idless', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":"a.ts"}',
            },
            {
                type: 'response.output_item.added',
                output_index: 1,
                item: {
                    type: 'function_call',
                    name: 'write',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 1,
                delta: '{"path":"b.ts","content":"x"}',
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_ambiguous_idless',
                    status: 'completed',
                    output: [
                        {
                            type: 'function_call',
                            id: 'fc_write',
                            call_id: 'call_write',
                            name: 'write',
                            arguments: '{"path":"b.ts","content":"x"}',
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        const { error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant()),
        )
        expect(error).toBeInstanceOf(Error)
        expect((error as Error & { code?: string }).code).toBe(
            'INVALID_TOOL_CALL_ARGUMENTS',
        )
        expect((error as Error).message).toMatch(/ambiguous terminal function_call binding/i)
    })

    it('merges output_item.done calls into continuation baseline when terminal response.output is partial', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_partial_baseline', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_a',
                    call_id: 'call_a',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":"a.ts"}',
            },
            {
                type: 'response.output_item.added',
                output_index: 1,
                item: {
                    type: 'function_call',
                    id: 'fc_b',
                    call_id: 'call_b',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.done',
                output_index: 1,
                arguments: '{"path":"b.ts"}',
            },
            {
                type: 'response.output_item.done',
                output_index: 1,
                item: {
                    type: 'function_call',
                    id: 'fc_b',
                    call_id: 'call_b',
                    name: 'read',
                    arguments: '{"path":"b.ts"}',
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_partial_baseline',
                    status: 'completed',
                    output: [
                        {
                            type: 'function_call',
                            id: 'fc_a',
                            call_id: 'call_a',
                            name: 'read',
                            arguments: '{"path":"a.ts"}',
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        let terminalMeta: { type: string; responseId?: string; responseOutput: unknown[] } | undefined
        const { result, error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant(), {
                onTerminal: (meta) => {
                    terminalMeta = meta
                },
            }),
        )

        expect(error).toBeUndefined()
        expect(result?.stopReason).toBe('toolUse')
        expect(terminalMeta?.responseOutput).toEqual([
            {
                type: 'function_call',
                id: 'fc_a',
                call_id: 'call_a',
                name: 'read',
                arguments: '{"path":"a.ts"}',
            },
            {
                type: 'function_call',
                id: 'fc_b',
                call_id: 'call_b',
                name: 'read',
                arguments: '{"path":"b.ts"}',
            },
        ])
    })

    it('rejects unmatched id-less unclosed tool call when terminal response.output consumes only identified calls', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_unmatched_anon', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 0,
                delta: '{"path":"anon.ts"}',
            },
            {
                type: 'response.output_item.added',
                output_index: 1,
                item: {
                    type: 'function_call',
                    id: 'fc_write_only',
                    call_id: 'call_write_only',
                    name: 'write',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.delta',
                output_index: 1,
                delta: '{"path":"w.ts","content":"ok"}',
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_unmatched_anon',
                    status: 'completed',
                    output: [
                        {
                            type: 'function_call',
                            id: 'fc_write_only',
                            call_id: 'call_write_only',
                            name: 'write',
                            arguments: '{"path":"w.ts","content":"ok"}',
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        const { error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant()),
        )
        expect(error).toBeInstanceOf(Error)
        expect((error as Error & { code?: string }).code).toBe(
            'INVALID_TOOL_CALL_ARGUMENTS',
        )
    })

    it('backfills missing call_id and name on terminal wire items from output_item.done and validates baseline fields', async () => {
        const events = [
            {
                type: 'response.created',
                response: { id: 'resp_backfill_wire', status: 'in_progress' },
            },
            {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_bf',
                    call_id: 'call_bf',
                    name: 'read',
                    arguments: '',
                },
            },
            {
                type: 'response.function_call_arguments.done',
                output_index: 0,
                arguments: '{"path":"bf.ts"}',
            },
            {
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                    type: 'function_call',
                    id: 'fc_bf',
                    call_id: 'call_bf',
                    name: 'read',
                    arguments: '{"path":"bf.ts"}',
                },
            },
            {
                type: 'response.completed',
                response: {
                    id: 'resp_backfill_wire',
                    status: 'completed',
                    output: [
                        {
                            type: 'function_call',
                            id: 'fc_bf',
                            arguments: '{"path":"bf.ts"}',
                        },
                    ],
                    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
                },
            },
        ]

        let terminalMeta: { type: string; responseId?: string; responseOutput: unknown[] } | undefined
        const { error } = await collect(
            parseCodexEvents(asAsync(events), seedAssistant(), {
                onTerminal: (meta) => {
                    terminalMeta = meta
                },
            }),
        )

        expect(error).toBeUndefined()
        expect(terminalMeta?.responseOutput).toEqual([
            {
                type: 'function_call',
                id: 'fc_bf',
                call_id: 'call_bf',
                name: 'read',
                arguments: '{"path":"bf.ts"}',
            },
        ])
    })
})
