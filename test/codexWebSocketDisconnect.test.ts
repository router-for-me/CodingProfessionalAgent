import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { WebSocketService } from '../src/main/services/websocketService.js'
import { createDefaultBindings, ElectronNativeBridge } from '../frontend/src/features/agent-runtime/native/electronNativeBridge.js'
import type { NativeEvent } from '../frontend/src/features/agent-runtime/native/types.js'
import { AgentLoop, type AgentRunEvent } from '../frontend/src/features/agent-runtime/agent/agentLoop.js'
import { CodexProtocolSession } from '../plugins/bundled/cpa.core.protocol-codex/agent/CodexProtocolSession.js'

type DisconnectScenario =
    | 'before the first event'
    | 'after partial output'
    | 'with a lost close notification'
    | 'missing frame on an open socket'
    | 'every attempt'
    | 'abort on retry'

async function runWithDisconnect(scenario: DisconnectScenario) {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing local server address')

    const dropClose = scenario === 'with a lost close notification'
    const dropFrame = scenario === 'missing frame on an open socket'
    const requests: unknown[] = []
    // Only accelerate the client's periodic probe; leave real sockets and timeouts alone.
    if (dropClose || dropFrame) vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let onLoss!: () => void
    const loss = new Promise<void>((resolve) => { onLoss = resolve })
    let dispatch: ((event: NativeEvent) => void) | undefined
    const transport = new WebSocketService((event) => {
        if (dropClose && event.kind === 'done') {
            onLoss()
            return
        }
        if (dropFrame && requests.length === 1 && event.kind === 'websocket-text') {
            if (event.sequence === 2) return
            onLoss()
        }
        dispatch?.(event)
    }, { powerMonitor: null })
    const probe = vi.fn(async (id: string) => transport.getWebSocketSequence(id))
    const cancel = vi.fn(async (id: string) => transport.cancelOperation(id))
    const bridge = new ElectronNativeBridge({
        ...createDefaultBindings(),
        OpenWebSocket: (request) => transport.openWebSocket(request),
        SendWebSocket: (id, payload) => transport.sendWebSocket(id, payload),
        GetWebSocketSequence: probe,
        CancelOperation: cancel,
    }, {
        on(handler) {
            dispatch = handler
            return () => { dispatch = undefined }
        },
    })
    const session = new CodexProtocolSession({
        sessionId: 'session', bridge, apiKey: 'test', baseUrl: `http://127.0.0.1:${address.port}`,
    })
    const loop = new AgentLoop({ client: session, sleep: async () => {} })
    const events: AgentRunEvent[] = []
    server.on('connection', (socket) => {
        socket.on('message', (message) => {
            requests.push(JSON.parse(message.toString()))
            if (requests.length === 1 || scenario === 'every attempt') {
                if (dropFrame) {
                    socket.send(JSON.stringify({ type: 'response.created', response: { id: 'lost' } }))
                    socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'lost', output: [] } }))
                    return // A persistent socket remains healthy after a lost native event.
                }
                if (scenario === 'after partial output') {
                    socket.send(JSON.stringify({ type: 'response.created', response: { id: 'lost' } }))
                    socket.send(JSON.stringify({
                        type: 'response.output_item.added', output_index: 0,
                        item: { type: 'message', role: 'assistant', id: 'msg', content: [] },
                    }))
                    socket.send(JSON.stringify({
                        type: 'response.output_text.delta', output_index: 0, delta: 'partial',
                    }))
                }
                // CLIProxyAPI can drop the TCP connection without a JSON terminal or Close frame.
                socket.terminate()
                return
            }
            socket.send(JSON.stringify({
                type: 'response.completed', response: { id: 'recovered', status: 'completed', output: [] },
            }))
        })
    })

    async function consumeRun() {
        for await (const event of loop.run({
            sessionId: session.id, runId: 'run', systemPrompt: 'test', entries: [], tools: [],
            userEntry: {
                id: 'user', sessionId: session.id, createdAt: 1, kind: 'user',
                content: [{ type: 'text', text: 'hello' }],
            },
            model: {
                id: 'gpt-test', label: 'Test', supportsFast: false, reasoningLevels: [],
                input: ['text'], contextWindow: 128_000, maxTokens: 8_192,
            },
        })) {
            events.push(event)
            if (scenario === 'abort on retry' && event.type === 'retrying') loop.abort()
        }
    }

    try {
        const result = consumeRun()
        if (dropClose || dropFrame) {
            await Promise.race([loss, result])
            await vi.advanceTimersByTimeAsync(dropFrame ? 30_000 : 15_000)
            expect(events.some((event) => event.type === 'retrying')).toBe(true)
        }
        await result
        // Snapshot before disposal so teardown cannot mask an abandoned live socket.
        return { requests, events, probe, cancelled: cancel.mock.calls.map(([id]) => id) }
    } finally {
        loop.abort()
        await session.dispose()
        await bridge.dispose()
        transport.dispose()
        if (dropClose || dropFrame) vi.useRealTimers()
        for (const socket of server.clients) socket.terminate()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    }
}

describe('Codex WebSocket disconnects', () => {
    it.each(['before the first event', 'after partial output', 'with a lost close notification'] as const)(
        'reports a retry to the agent when the server drops the connection %s',
        async (phase) => {
            const { requests, events, probe } = await runWithDisconnect(phase)
            if (phase === 'after partial output') {
                expect(events.some((event) => event.type === 'assistant-update' &&
                    event.streamEvent.type === 'text-delta' && event.streamEvent.delta === 'partial')).toBe(true)
            }
            expect(probe).toHaveBeenCalledTimes(phase === 'with a lost close notification' ? 1 : 0)
            expect(events.filter((event) => event.type === 'retrying')).toMatchObject([
                { attempt: 1, error: expect.stringContaining('closed before response.completed') },
            ])
            expect(requests).toHaveLength(2)
            expect(requests[1]).toEqual(requests[0])
            expect(events.at(-1)).toMatchObject({
                type: 'agent-end', entries: [{ kind: 'user' }, { kind: 'assistant', responseId: 'recovered' }],
            })
        },
    )

    it('recovers when a sequence gap hides response.completed on a still-open socket', async () => {
        const { requests, events, probe, cancelled } = await runWithDisconnect('missing frame on an open socket')
        expect(probe).toHaveBeenCalledTimes(2)
        expect(cancelled).toEqual([probe.mock.calls[0]![0]])
        expect(requests).toHaveLength(2)
        expect(events.at(-1)).toMatchObject({
            type: 'agent-end', entries: [{ kind: 'user' }, { kind: 'assistant', responseId: 'recovered' }],
        })
    })

    it('uses only the agent retry budget and emits one final error on repeated disconnects', async () => {
        const { requests, events } = await runWithDisconnect('every attempt')
        expect(requests).toHaveLength(4)
        expect(events.filter((event) => event.type === 'retrying').map((event) => event.delayMs))
            .toEqual([2_000, 4_000, 8_000])
        expect(events.filter((event) => event.type === 'error')).toMatchObject([
            { message: expect.stringContaining('1006') },
        ])
        expect(events.filter((event) => event.type === 'agent-end')).toMatchObject([{
            entries: [{ kind: 'user' }, { kind: 'assistant', status: 'error' }],
        }])
    })

    it('stops without sending another request when cancelled during recovery', async () => {
        const { requests, events } = await runWithDisconnect('abort on retry')
        expect(requests).toHaveLength(1)
        expect(events.filter((event) => event.type === 'aborted')).toHaveLength(1)
        expect(events.some((event) => event.type === 'error')).toBe(false)
        expect(events.at(-1)?.type).toBe('agent-end')
    })
})
