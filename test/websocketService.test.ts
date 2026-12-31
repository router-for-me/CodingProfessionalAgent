import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter as NodeEventEmitter } from 'node:events'
import { Socket } from 'node:net'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import type { NativeEvent } from '../src/shared/types.js'
import {
    RESUME_STALLED_ERROR,
    WebSocketService,
    type PowerMonitorLike,
} from '../src/main/services/websocketService.js'
import { getUserAgent } from '../src/main/utils/version.js'

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for condition')
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

describe('WebSocketService', () => {
    let service: WebSocketService
    let emittedEvents: NativeEvent[]
    let wss: WebSocketServer
    let port: number

    beforeEach(async () => {
        emittedEvents = []
        service = new WebSocketService((event) => {
            emittedEvents.push(event)
        })

        wss = new WebSocketServer({ port: 0 })
        await new Promise<void>((resolve) => {
            wss.on('listening', () => {
                const addr = wss.address()
                port = typeof addr === 'object' && addr ? addr.port : 0
                resolve()
            })
        })
    })

    afterEach(async () => {
        service.dispose()
        await new Promise<void>((resolve) => {
            wss.close(() => resolve())
        })
    })

    it('connects, sends message, receives message, and closes', async () => {
        let receivedUserAgent = ''
        wss.on('connection', (ws, req) => {
            receivedUserAgent = req.headers['user-agent'] || ''
            ws.on('message', (msg) => {
                ws.send(`echo:${msg.toString()}`)
            })
        })

        await service.openWebSocket({
            operationId: 'ws-op-1',
            url: `ws://127.0.0.1:${port}`,
            headers: null,
            connectTimeoutMs: 2000,
        })

        await waitFor(() => emittedEvents.some((e) => e.kind === 'websocket-open'))

        await service.sendWebSocket('ws-op-1', 'hello server')

        await waitFor(() => emittedEvents.some((e) => e.kind === 'websocket-text'))

        const textEvent = emittedEvents.find((e) => e.kind === 'websocket-text')
        expect(textEvent?.data).toBe('echo:hello server')
        expect(receivedUserAgent).toBe(getUserAgent())
        expect(receivedUserAgent).not.toContain('(Electron)')

        service.cancelOperation('ws-op-1')
        expect(emittedEvents.some((e) => e.kind === 'cancelled')).toBe(true)
    })

    it('sends a clean WebSocket close frame (1000) instead of abnormal EOF (1006) when cancelling an open connection', async () => {
        let serverCloseCode: number | undefined
        wss.on('connection', (ws) => {
            ws.on('message', (msg) => {
                ws.send(`echo:${msg.toString()}`)
            })
            ws.on('close', (code) => {
                serverCloseCode = code
            })
        })

        await service.openWebSocket({
            operationId: 'ws-graceful-close',
            url: `ws://127.0.0.1:${port}`,
            headers: null,
            connectTimeoutMs: 2000,
        })

        await waitFor(() => emittedEvents.some((e) => e.kind === 'websocket-open'))
        await service.sendWebSocket('ws-graceful-close', 'done')
        await waitFor(() => emittedEvents.some((e) => e.kind === 'websocket-text'))

        service.cancelOperation('ws-graceful-close')

        expect(emittedEvents.some((e) => e.kind === 'cancelled')).toBe(true)
        await waitFor(() => serverCloseCode !== undefined)
        expect(serverCloseCode).toBe(1000)
        // Must not emit duplicate done/error events after cancelled.
        expect(emittedEvents.some((e) => e.kind === 'done' || e.kind === 'error')).toBe(false)
    })

    it('force-terminates an unresponsive peer after gracefulCloseTimeoutMs without blocking cancel', async () => {
        const closeEvents: NativeEvent[] = []
        const boundedService = new WebSocketService(
            (event) => {
                closeEvents.push(event)
            },
            {
                powerMonitor: null,
                gracefulCloseTimeoutMs: 60,
            },
        )

        let serverSocket: WsSocket | undefined
        let serverClosed = false
        wss.on('connection', (ws) => {
            serverSocket = ws
            ws.on('close', () => {
                serverClosed = true
            })
        })

        try {
            await boundedService.openWebSocket({
                operationId: 'ws-unresponsive-close',
                url: `ws://127.0.0.1:${port}`,
                headers: null,
                connectTimeoutMs: 2000,
            })

            await waitFor(
                () =>
                    closeEvents.some((e) => e.kind === 'websocket-open') &&
                    Boolean(serverSocket),
            )

            // Pause server reads so the peer never echoes the WebSocket Close frame.
            ;(serverSocket as unknown as { _socket?: { pause: () => void } })._socket?.pause()

            boundedService.cancelOperation('ws-unresponsive-close')
            expect(closeEvents.some((e) => e.kind === 'cancelled')).toBe(true)

            // Wait past gracefulCloseTimeoutMs for the fallback terminate() to tear down the socket.
            await waitFor(
                () =>
                    (boundedService as unknown as { closingSockets: Set<unknown> }).closingSockets
                        .size === 0,
            )
            ;(serverSocket as unknown as { _socket?: { resume: () => void } })._socket?.resume()
            await waitFor(() => serverClosed)
            expect(closeEvents.some((e) => e.kind === 'done' || e.kind === 'error')).toBe(false)
        } finally {
            ;(serverSocket as unknown as { _socket?: { resume: () => void } } | undefined)?._socket?.resume()
            boundedService.dispose()
        }
    })

    it('preserves a slow reply when the server cannot read control frames during inference', async () => {
        const keepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive')
        const id = 'ws-probe'
        let peer: WsSocket | undefined
        let pings = 0
        const messages: string[] = []
        wss.on('connection', (socket) => {
            peer = socket
            socket.on('ping', () => { pings += 1 })
            socket.on('message', (data) => messages.push(data.toString()))
        })
        try {
            await service.openWebSocket({
                operationId: id, url: `ws://127.0.0.1:${port}`, headers: null, connectTimeoutMs: 2000,
            })
            await waitFor(() => emittedEvents.some((event) => event.kind === 'websocket-open'))
            expect(keepAlive).toHaveBeenCalledWith(true, 30_000)
            await service.sendWebSocket(id, 'request')
            await waitFor(() => messages.length === 1)
            // A synchronous handler can keep writing while delaying reads (including Ping).
            peer!.pause()
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
            try {
                expect(service.getWebSocketSequence(id)).toBe(1)
                await vi.advanceTimersByTimeAsync(180_000)
                expect(service.getWebSocketSequence(id)).toBe(1)
                expect(emittedEvents.map((event) => event.kind)).toEqual(['websocket-open'])
            } finally {
                vi.useRealTimers()
            }
            peer!.send('response.completed')
            await waitFor(() => emittedEvents.some((event) => event.kind === 'websocket-text'))
            expect(emittedEvents.at(-1)).toMatchObject({ sequence: 2, data: 'response.completed' })
            expect(service.getWebSocketSequence(id)).toBe(2)
            peer!.resume()
            service.cancelOperation(id)
            expect(service.getWebSocketSequence(id)).toBeNull()
            await waitFor(() => peer?.readyState === peer?.CLOSED)
            expect(messages).toEqual(['request'])
            expect(pings).toBe(0)
        } finally {
            peer?.resume()
            keepAlive.mockRestore()
        }
    })

    it('keeps active connection alive when pong responds before resume probe deadline', async () => {
        const fakePowerMonitor = new NodeEventEmitter() as unknown as PowerMonitorLike &
            NodeEventEmitter
        const resumeEvents: NativeEvent[] = []
        const resumeService = new WebSocketService(
            (event) => {
                resumeEvents.push(event)
            },
            {
                powerMonitor: fakePowerMonitor,
                resumePingTimeoutMs: 120,
            },
        )

        let pingReceived = false
        wss.on('connection', (ws) => {
            ws.on('ping', () => {
                pingReceived = true
            })
            ws.on('message', (msg) => {
                ws.send(`ok:${msg.toString()}`)
            })
        })

        try {
            await resumeService.openWebSocket({
                operationId: 'ws-healthy-resume',
                url: `ws://127.0.0.1:${port}`,
                headers: null,
                connectTimeoutMs: 2000,
            })

            await waitFor(() => resumeEvents.some((e) => e.kind === 'websocket-open'))

            fakePowerMonitor.emit('resume')
            await waitFor(() => pingReceived)

            // Wait past resumePingTimeoutMs to ensure the cleared timer never fires.
            await new Promise((resolve) => setTimeout(resolve, 220))

            expect(resumeEvents.some((e) => e.kind === 'error')).toBe(false)
            await resumeService.sendWebSocket('ws-healthy-resume', 'still-alive')
            await waitFor(() =>
                resumeEvents.some(
                    (e) => e.kind === 'websocket-text' && e.data === 'ok:still-alive',
                ),
            )
        } finally {
            resumeService.dispose()
        }
    })

    it('clears resume probe timer when an incoming message arrives before deadline', async () => {
        const fakePowerMonitor = new NodeEventEmitter() as unknown as PowerMonitorLike &
            NodeEventEmitter
        const resumeEvents: NativeEvent[] = []
        const resumeService = new WebSocketService(
            (event) => {
                resumeEvents.push(event)
            },
            {
                powerMonitor: fakePowerMonitor,
                resumePingTimeoutMs: 120,
            },
        )

        let serverSocket: WsSocket | undefined
        wss.on('connection', (ws) => {
            serverSocket = ws
        })

        try {
            await resumeService.openWebSocket({
                operationId: 'ws-msg-clears-probe',
                url: `ws://127.0.0.1:${port}`,
                headers: null,
                connectTimeoutMs: 2000,
            })

            await waitFor(() => resumeEvents.some((e) => e.kind === 'websocket-open') && Boolean(serverSocket))

            // Pause server reads so incoming ping is never processed (no pong sent),
            // while still sending a server message to prove socket liveness.
            ;(serverSocket as unknown as { _socket?: { pause: () => void } })._socket?.pause()

            fakePowerMonitor.emit('resume')
            await new Promise((resolve) => setTimeout(resolve, 20))
            serverSocket!.send('heartbeat-frame')

            await waitFor(() =>
                resumeEvents.some(
                    (e) => e.kind === 'websocket-text' && e.data === 'heartbeat-frame',
                ),
            )

            // Wait past the probe deadline to verify the timer was cancelled by the message.
            await new Promise((resolve) => setTimeout(resolve, 180))
            expect(resumeEvents.some((e) => e.kind === 'error')).toBe(false)
        } finally {
            ;(serverSocket as unknown as { _socket?: { resume: () => void } } | undefined)?._socket?.resume()
            resumeService.dispose()
        }
    })

    it('terminates stalled socket, emits error, and deletes operation when resume pong times out', async () => {
        const fakePowerMonitor = new NodeEventEmitter() as unknown as PowerMonitorLike &
            NodeEventEmitter
        const resumeEvents: NativeEvent[] = []
        const resumeService = new WebSocketService(
            (event) => {
                resumeEvents.push(event)
            },
            {
                powerMonitor: fakePowerMonitor,
                resumePingTimeoutMs: 80,
            },
        )

        let serverSocket: WsSocket | undefined
        wss.on('connection', (ws) => {
            serverSocket = ws
        })

        try {
            await resumeService.openWebSocket({
                operationId: 'ws-stalled-resume',
                url: `ws://127.0.0.1:${port}`,
                headers: null,
                connectTimeoutMs: 2000,
            })

            await waitFor(() => resumeEvents.some((e) => e.kind === 'websocket-open') && Boolean(serverSocket))

            // Pause the server TCP socket so client ping frames receive no pong.
            ;(serverSocket as unknown as { _socket?: { pause: () => void } })._socket?.pause()

            fakePowerMonitor.emit('resume')

            await waitFor(() => resumeEvents.some((e) => e.kind === 'error'))

            const errEvent = resumeEvents.find((e) => e.kind === 'error')
            expect(errEvent).toMatchObject({
                operationId: 'ws-stalled-resume',
                kind: 'error',
                error: RESUME_STALLED_ERROR,
            })
            expect(errEvent?.sequence).toBe(2)

            await expect(
                resumeService.sendWebSocket('ws-stalled-resume', 'after-stall'),
            ).rejects.toThrow(/is not connected/)

            // Operation entry must be deleted so the same operationId can be reopened cleanly.
            ;(serverSocket as unknown as { _socket?: { resume: () => void } } | undefined)?._socket?.resume()
            await resumeService.openWebSocket({
                operationId: 'ws-stalled-resume',
                url: `ws://127.0.0.1:${port}`,
                headers: null,
                connectTimeoutMs: 2000,
            })
            await waitFor(
                () => resumeEvents.filter((e) => e.kind === 'websocket-open').length === 2,
            )
        } finally {
            ;(serverSocket as unknown as { _socket?: { resume: () => void } } | undefined)?._socket?.resume()
            resumeService.dispose()
        }
    })

    it('removes powerMonitor listener and clears pending resume probe timers on dispose', async () => {
        const emitter = new NodeEventEmitter()
        const onSpy = vi.fn((event: 'resume', listener: () => void) => {
            emitter.on(event, listener)
        })
        const removeListenerSpy = vi.fn((event: 'resume', listener: () => void) => {
            emitter.removeListener(event, listener)
        })
        const fakePowerMonitor: PowerMonitorLike = {
            on: onSpy,
            removeListener: removeListenerSpy,
        }

        const resumeEvents: NativeEvent[] = []
        const resumeService = new WebSocketService(
            (event) => {
                resumeEvents.push(event)
            },
            {
                powerMonitor: fakePowerMonitor,
                resumePingTimeoutMs: 60,
            },
        )

        expect(onSpy).toHaveBeenCalledTimes(1)
        expect(onSpy.mock.calls[0]?.[0]).toBe('resume')

        let serverSocket: WsSocket | undefined
        wss.on('connection', (ws) => {
            serverSocket = ws
        })

        try {
            await resumeService.openWebSocket({
                operationId: 'ws-dispose-probe',
                url: `ws://127.0.0.1:${port}`,
                headers: null,
                connectTimeoutMs: 2000,
            })

            await waitFor(() => resumeEvents.some((e) => e.kind === 'websocket-open') && Boolean(serverSocket))

            ;(serverSocket as unknown as { _socket?: { pause: () => void } })._socket?.pause()
            emitter.emit('resume')

            // Dispose immediately while probe timer is armed.
            resumeService.dispose()

            expect(removeListenerSpy).toHaveBeenCalledTimes(1)
            expect(removeListenerSpy.mock.calls[0]?.[0]).toBe('resume')
            expect(removeListenerSpy.mock.calls[0]?.[1]).toBe(onSpy.mock.calls[0]?.[1])

            // Wait past resumePingTimeoutMs and re-emit resume: no stale error must fire.
            await new Promise((resolve) => setTimeout(resolve, 120))
            emitter.emit('resume')
            expect(resumeEvents.some((e) => e.kind === 'error')).toBe(false)
        } finally {
            ;(serverSocket as unknown as { _socket?: { resume: () => void } } | undefined)?._socket?.resume()
            resumeService.dispose()
        }
    })
})
