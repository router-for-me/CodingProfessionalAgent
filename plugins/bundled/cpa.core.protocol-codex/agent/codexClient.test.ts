import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AssistantEntry, ModelCatalogEntry } from '@cpa/plugin-api'
import { CodexClient, DEFAULT_FIRST_EVENT_TIMEOUT_MS } from './codexClient.js'
import { CodexConnectionManager } from './codexConnectionManager.js'
import { FakeNativeBridge } from './testUtils.js'

const model: ModelCatalogEntry = {
    id: 'gpt-5.3-codex',
    label: 'Codex',
    supportsFast: false,
    reasoningLevels: [],
    input: ['text'],
    contextWindow: 128_000,
    maxTokens: 16_384,
}

function seedAssistant(): AssistantEntry {
    return {
        id: 'asst_1',
        sessionId: 'sess-wd',
        createdAt: 1,
        kind: 'assistant',
        model: model.id,
        content: [],
        status: 'streaming',
        stopReason: 'pending',
    }
}

function makeUserEntries(sessionId = 'sess-wd') {
    return [
        {
            id: 'u1',
            sessionId,
            createdAt: 1,
            kind: 'user' as const,
            content: [{ type: 'text' as const, text: 'hello' }],
        },
    ]
}

async function drainStream(
    gen: AsyncGenerator<unknown, AssistantEntry>,
): Promise<{ events: unknown[]; result?: AssistantEntry; error?: unknown }> {
    const events: unknown[] = []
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

describe('CodexClient stream stall watchdog', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('defaults firstEventTimeoutMs to 15 minutes (900000ms)', async () => {
        expect(DEFAULT_FIRST_EVENT_TIMEOUT_MS).toBe(900_000)

        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge, {
            generateRequestId: () => 'op-default-first-timeout',
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-default-first-timeout',
            connectionManager: manager,
        })

        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_default_timeout', status: 'in_progress' },
                    }),
                },
            ],
        })

        let settled = false
        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-default-first-timeout'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        ).then((res) => {
            settled = true
            return res
        })

        // 5 minutes elapsed: must NOT stall under the 15-minute default.
        await vi.advanceTimersByTimeAsync(300_000)
        expect(settled).toBe(false)

        // Reaching 15 minutes (900000ms) triggers STREAM_STALLED.
        await vi.advanceTimersByTimeAsync(600_000)
        const outcome = await streamPromise
        expect(settled).toBe(true)
        expect(outcome.error).toBeInstanceOf(Error)
        expect((outcome.error as Error & { code?: string }).code).toBe('STREAM_STALLED')
        expect((outcome.error as Error).message).toBe(
            'Stream stalled: no initial events received for 900000ms',
        )
        expect(manager.cachedSessionCount).toBe(0)
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it.each([
        { mode: 'session', terminal: { kind: 'done', closeCode: 1006 }, expected: /closed before response\.completed/ },
        { mode: 'isolated', terminal: { kind: 'error', error: 'websocket error: read timeout' }, expected: /read timeout/ },
    ] as const)('surfaces a post-send disconnect without waiting on a silent replacement ($mode)', async ({ mode, terminal, expected }) => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge)
        const client = new CodexClient({
            bridge, apiKey: 'k', baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-wd', connectionManager: manager,
        })
        bridge.queueWebSocket({ frames: [{ kind: 'websocket-open' }] })
        bridge.queueWebSocketSendResponse([terminal])
        // A transport-level replay would open successfully and wait for the 15-minute watchdog.
        bridge.queueWebSocket({ frames: [{ kind: 'websocket-open' }] })
        const controller = new AbortController()
        const pending = drainStream(client.stream(
            { model, systemPrompt: 'sys', entries: makeUserEntries(), seed: seedAssistant() },
            controller.signal,
            { connectionMode: mode },
        ))
        try {
            await vi.advanceTimersByTimeAsync(0)
            const outcome = await Promise.race([pending, Promise.resolve(undefined)])
            expect(outcome?.error).toMatchObject({ message: expect.stringMatching(expected) })
            expect(manager.liveSocketCount).toBe(0)
            expect(vi.getTimerCount()).toBe(0)
        } finally {
            controller.abort()
            await pending
            await manager.dispose()
        }
    })

    it('detects a lost close notification during long reasoning and stops probing after eviction', async () => {
        vi.useFakeTimers()
        let connected = true
        const probeWebSocket = vi.fn(async () => connected)
            .mockRejectedValueOnce(new Error('Temporary bridge failure'))
        const bridge = Object.assign(new FakeNativeBridge(), { probeWebSocket })
        const manager = new CodexConnectionManager(bridge)
        const client = new CodexClient({
            bridge, apiKey: 'k', baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-wd', connectionManager: manager,
        })
        bridge.queueWebSocket({ frames: [{ kind: 'websocket-open' }] })
        bridge.queueWebSocketSendResponse([{
            kind: 'websocket-text', data: JSON.stringify({ type: 'response.created', response: { id: 'thinking' } }),
        }])
        const controller = new AbortController()
        const pending = drainStream(client.stream(
            { model, systemPrompt: 'sys', entries: makeUserEntries(), seed: seedAssistant() },
            controller.signal,
        ))
        try {
            await vi.advanceTimersByTimeAsync(180_000)
            expect(probeWebSocket.mock.calls.length).toBeGreaterThan(1)
            expect(manager.liveSocketCount).toBe(1)
            connected = false
            await vi.advanceTimersByTimeAsync(60_000)
            const result = await Promise.race([pending, Promise.resolve(undefined)])
            expect(result?.error).toMatchObject({ message: expect.stringContaining('closed before response.completed') })
            expect(manager.liveSocketCount).toBe(0)
            expect(manager.cachedSessionCount).toBe(0)
            expect(vi.getTimerCount()).toBe(0)
        } finally {
            controller.abort()
            await pending
            await manager.dispose()
        }
    })

    it('triggers STREAM_STALLED and evicts socket when no initial protocol frame arrives', async () => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge, {
            generateRequestId: () => 'op-no-first',
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-no-first',
            connectionManager: manager,
            firstEventTimeoutMs: 500,
            streamIdleTimeoutMs: 200,
            wallClockCheckIntervalMs: 100,
        })

        // Socket opens but server never sends response.created or any protocol frame.
        bridge.queueWebSocket({
            frames: [{ kind: 'websocket-open' }],
        })

        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-no-first'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        )

        await vi.advanceTimersByTimeAsync(500)
        const outcome = await streamPromise

        expect(outcome.error).toBeInstanceOf(Error)
        expect((outcome.error as Error & { code?: string }).code).toBe('STREAM_STALLED')
        expect((outcome.error as Error).message).toMatch(/Stream stalled/i)
        expect(manager.cachedSessionCount).toBe(0)
        expect(bridge.calls.some((c) => c.method === 'cancel')).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it('uses firstEventTimeoutMs (not streamIdleTimeoutMs) after response.created before first payload', async () => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge, {
            generateRequestId: () => 'op-after-created',
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-after-created',
            connectionManager: manager,
            firstEventTimeoutMs: 1_000,
            streamIdleTimeoutMs: 200,
            wallClockCheckIntervalMs: 200,
        })

        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_think', status: 'in_progress' },
                    }),
                },
            ],
        })

        let settled = false
        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-after-created'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        ).then((res) => {
            settled = true
            return res
        })

        // Past streamIdleTimeoutMs (200ms) but before firstEventTimeoutMs (1000ms): must NOT stall yet.
        await vi.advanceTimersByTimeAsync(500)
        expect(settled).toBe(false)

        // Reaching firstEventTimeoutMs triggers STREAM_STALLED and evicts the lease.
        await vi.advanceTimersByTimeAsync(500)
        const outcome = await streamPromise
        expect(settled).toBe(true)
        expect(outcome.error).toBeInstanceOf(Error)
        expect((outcome.error as Error & { code?: string }).code).toBe('STREAM_STALLED')
        expect(manager.cachedSessionCount).toBe(0)
        expect(bridge.calls.some((c) => c.method === 'cancel')).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it('triggers STREAM_STALLED on streamIdleTimeoutMs once content streaming has started', async () => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge, {
            generateRequestId: () => 'op-mid-stall',
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-mid-stall',
            connectionManager: manager,
            firstEventTimeoutMs: 5_000,
            streamIdleTimeoutMs: 300,
            wallClockCheckIntervalMs: 100,
        })

        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_mid', status: 'in_progress' },
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.output_item.added',
                        output_index: 0,
                        item: {
                            type: 'message',
                            id: 'msg_1',
                            role: 'assistant',
                            status: 'in_progress',
                            content: [],
                        },
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.output_text.delta',
                        output_index: 0,
                        delta: 'partial...',
                    }),
                },
            ],
        })

        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-mid-stall'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        )

        await vi.advanceTimersByTimeAsync(300)
        const outcome = await streamPromise

        expect(outcome.error).toBeInstanceOf(Error)
        expect((outcome.error as Error & { code?: string }).code).toBe('STREAM_STALLED')
        expect((outcome.error as Error).message).toContain('300ms')
        expect(manager.cachedSessionCount).toBe(0)
        expect(bridge.calls.some((c) => c.method === 'cancel')).toBe(true)
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it('resets idle timer on every event and leaves zero timers on normal completion', async () => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge, {
            generateRequestId: () => 'op-healthy',
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-healthy',
            connectionManager: manager,
            firstEventTimeoutMs: 500,
            streamIdleTimeoutMs: 200,
            wallClockCheckIntervalMs: 100,
        })

        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_ok', status: 'in_progress' },
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.output_item.added',
                        output_index: 0,
                        item: {
                            type: 'message',
                            id: 'msg_ok',
                            role: 'assistant',
                            status: 'in_progress',
                            content: [],
                        },
                    }),
                },
            ],
        })

        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-healthy'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        )

        // Emit 4 deltas spaced 120ms apart (480ms total > 200ms idle timeout).
        for (const chunk of ['a', 'b', 'c', 'd']) {
            await vi.advanceTimersByTimeAsync(120)
            bridge.emit('op-healthy', {
                kind: 'websocket-text',
                data: JSON.stringify({
                    type: 'response.output_text.delta',
                    output_index: 0,
                    delta: chunk,
                }),
            })
        }

        await vi.advanceTimersByTimeAsync(120)
        bridge.emit('op-healthy', {
            kind: 'websocket-text',
            data: JSON.stringify({
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                    type: 'message',
                    id: 'msg_ok',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'abcd' }],
                },
            }),
        })
        bridge.emit('op-healthy', {
            kind: 'websocket-text',
            data: JSON.stringify({
                type: 'response.completed',
                response: {
                    id: 'resp_ok',
                    status: 'completed',
                    usage: { input_tokens: 1, output_tokens: 4, total_tokens: 5 },
                },
            }),
        })

        const outcome = await streamPromise
        expect(outcome.error).toBeUndefined()
        expect(outcome.result?.status).toBe('done')
        expect(outcome.result?.responseId).toBe('resp_ok')
        expect(manager.cachedSessionCount).toBe(1)
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it('detects wall-clock jumps during idle wait (system sleep/resume parity)', async () => {
        vi.useFakeTimers()
        let fakeNow = 10_000
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge, {
            now: () => fakeNow,
            generateRequestId: () => 'op-clock-jump',
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-clock-jump',
            connectionManager: manager,
            now: () => fakeNow,
            firstEventTimeoutMs: 300_000,
            streamIdleTimeoutMs: 120_000,
            wallClockCheckIntervalMs: 1_000,
        })

        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_jump', status: 'in_progress' },
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.output_item.added',
                        output_index: 0,
                        item: {
                            type: 'message',
                            id: 'msg_jump',
                            role: 'assistant',
                            status: 'in_progress',
                            content: [],
                        },
                    }),
                },
            ],
        })

        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-clock-jump'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        )

        // Let initial buffered frames drain and enter idle wait.
        await vi.advanceTimersByTimeAsync(100)

        // Simulate laptop sleeping 5 minutes while monotonic setTimeout stayed paused.
        fakeNow += 300_000
        await vi.advanceTimersByTimeAsync(1_000)

        const outcome = await streamPromise
        expect(outcome.error).toBeInstanceOf(Error)
        expect((outcome.error as Error & { code?: string }).code).toBe('STREAM_STALLED')
        expect(manager.cachedSessionCount).toBe(0)
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it('clears all watchdog timers when aborted externally', async () => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge, {
            generateRequestId: () => 'op-abort-wd',
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-abort-wd',
            connectionManager: manager,
            firstEventTimeoutMs: 300_000,
            streamIdleTimeoutMs: 120_000,
            wallClockCheckIntervalMs: 5_000,
        })

        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_ab', status: 'in_progress' },
                    }),
                },
            ],
        })

        const ac = new AbortController()
        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-abort-wd'),
                    seed: seedAssistant(),
                },
                ac.signal,
                { connectionMode: 'session' },
            ),
        )

        await vi.advanceTimersByTimeAsync(50)
        ac.abort()

        const outcome = await streamPromise
        expect(outcome.error).toBeInstanceOf(Error)
        expect((outcome.error as Error).message).toMatch(/abort/i)
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it('enforces an absolute first-event deadline that periodic response.in_progress frames cannot extend', async () => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const manager = new CodexConnectionManager(bridge, {
            generateRequestId: () => 'op-in-progress-loop',
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-in-progress-loop',
            connectionManager: manager,
            firstEventTimeoutMs: 1_000,
            streamIdleTimeoutMs: 200,
            wallClockCheckIntervalMs: 100,
        })

        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_loop', status: 'in_progress' },
                    }),
                },
            ],
        })

        let settled = false
        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-in-progress-loop'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        ).then((res) => {
            settled = true
            return res
        })

        // Emit periodic lifecycle frames at 300ms, 600ms, and 900ms.
        for (const lifecycleType of [
            'response.queued',
            'response.in_progress',
            'response.in_progress',
        ]) {
            await vi.advanceTimersByTimeAsync(300)
            expect(settled).toBe(false)
            bridge.emit('op-in-progress-loop', {
                kind: 'websocket-text',
                data: JSON.stringify({
                    type: lifecycleType,
                    response: { id: 'resp_loop', status: 'in_progress' },
                }),
            })
        }

        // At 900ms the stream is still within its 1000ms budget.
        expect(settled).toBe(false)

        // Only 100ms remains until the absolute 1000ms firstEventTimeoutMs deadline.
        await vi.advanceTimersByTimeAsync(100)
        const outcome = await streamPromise
        expect(settled).toBe(true)
        expect(outcome.error).toBeInstanceOf(Error)
        expect((outcome.error as Error & { code?: string }).code).toBe('STREAM_STALLED')
        expect((outcome.error as Error).message).toContain('1000ms')
        expect(manager.cachedSessionCount).toBe(0)
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it('rejects STREAM_STALLED promptly and allows session retry even when bridge.cancel hangs forever', async () => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        let opSeq = 0
        const manager = new CodexConnectionManager(bridge, {
            generateRequestId: () => `op-hung-cancel-${++opSeq}`,
            cancelCleanupTimeoutMs: 150,
        })
        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-hung-cancel',
            connectionManager: manager,
            firstEventTimeoutMs: 1_000,
            streamIdleTimeoutMs: 200,
            wallClockCheckIntervalMs: 50,
            cancelTimeoutMs: 150,
        })

        const origCancel = bridge.cancel.bind(bridge)
        vi.spyOn(bridge, 'cancel').mockImplementation((operationId) => {
            if (operationId === 'op-hung-cancel-1') {
                bridge.calls.push({ method: 'cancel', args: [operationId] })
                return new Promise<void>(() => {
                    // Simulate hung native transport cancel that never resolves.
                })
            }
            return origCancel(operationId)
        })

        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_hung_1', status: 'in_progress' },
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.output_item.added',
                        output_index: 0,
                        item: {
                            type: 'message',
                            id: 'msg_h1',
                            role: 'assistant',
                            status: 'in_progress',
                            content: [],
                        },
                    }),
                },
            ],
        })

        const firstPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-hung-cancel'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        )

        // Trigger idle stall (200ms) plus bounded cancel cleanup (150ms).
        await vi.advanceTimersByTimeAsync(200)
        await vi.advanceTimersByTimeAsync(150)
        const firstOutcome = await firstPromise

        expect(firstOutcome.error).toBeInstanceOf(Error)
        expect((firstOutcome.error as Error & { code?: string }).code).toBe('STREAM_STALLED')
        expect(manager.cachedSessionCount).toBe(0)
        expect(vi.getTimerCount()).toBe(0)

        // Subsequent retry on the same session must acquire a fresh socket without deadlocking.
        bridge.queueWebSocket({
            frames: [
                { kind: 'websocket-open' },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.created',
                        response: { id: 'resp_retry_ok', status: 'in_progress' },
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.output_item.added',
                        output_index: 0,
                        item: {
                            type: 'message',
                            id: 'msg_retry',
                            role: 'assistant',
                            status: 'in_progress',
                            content: [],
                        },
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.output_text.delta',
                        output_index: 0,
                        delta: 'recovered',
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.output_item.done',
                        output_index: 0,
                        item: {
                            type: 'message',
                            id: 'msg_retry',
                            role: 'assistant',
                            status: 'completed',
                            content: [{ type: 'output_text', text: 'recovered' }],
                        },
                    }),
                },
                {
                    kind: 'websocket-text',
                    data: JSON.stringify({
                        type: 'response.completed',
                        response: {
                            id: 'resp_retry_ok',
                            status: 'completed',
                            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                        },
                    }),
                },
            ],
        })

        const retryOutcome = await drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-hung-cancel'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        )

        expect(retryOutcome.error).toBeUndefined()
        expect(retryOutcome.result?.status).toBe('done')
        expect(retryOutcome.result?.responseId).toBe('resp_retry_ok')
        expect(vi.getTimerCount()).toBe(0)
        await manager.dispose()
    })

    it('rejects STREAM_STALLED promptly even when a custom lease.cancel() never resolves', async () => {
        vi.useFakeTimers()
        const bridge = new FakeNativeBridge()
        const fakeManager = {
            acquire: vi.fn(async () => ({
                operationId: 'op-custom-hang',
                requestBody: { type: 'response.create' as const, model: model.id, input: [], store: false },
                events: {
                    [Symbol.asyncIterator]() {
                        return {
                            next: () => new Promise<IteratorResult<unknown>>(() => {}),
                            return: () => new Promise<IteratorResult<unknown>>(() => {}),
                        }
                    },
                },
                commit: () => undefined,
                release: () => new Promise<void>(() => {}),
                cancel: () => new Promise<void>(() => {}),
            })),
        } as unknown as CodexConnectionManager

        const client = new CodexClient({
            bridge,
            apiKey: 'k',
            baseUrl: 'http://127.0.0.1:8317/v1',
            sessionId: 'sess-custom-hang',
            connectionManager: fakeManager,
            firstEventTimeoutMs: 250,
            streamIdleTimeoutMs: 100,
            wallClockCheckIntervalMs: 50,
            cancelTimeoutMs: 100,
        })

        const streamPromise = drainStream(
            client.stream(
                {
                    model,
                    systemPrompt: 'sys',
                    entries: makeUserEntries('sess-custom-hang'),
                    seed: seedAssistant(),
                },
                new AbortController().signal,
                { connectionMode: 'session' },
            ),
        )

        // Advance past firstEventTimeoutMs (250ms), cancelOnce bound (100ms), and parser.return bound (100ms).
        await vi.advanceTimersByTimeAsync(250)
        await vi.advanceTimersByTimeAsync(100)
        await vi.advanceTimersByTimeAsync(100)
        const outcome = await streamPromise

        expect(outcome.error).toBeInstanceOf(Error)
        expect((outcome.error as Error & { code?: string }).code).toBe('STREAM_STALLED')
        expect(vi.getTimerCount()).toBe(0)
    })
})
