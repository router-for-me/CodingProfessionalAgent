import * as electron from 'electron'
import { WebSocket } from 'ws'
import type { WebSocketOpenRequest } from '../../shared/types.js'
import type { EventEmitter } from './processService.js'
import { getUserAgent } from '../utils/version.js'

const TCP_KEEP_ALIVE_IDLE_MS = 30_000
export const DEFAULT_RESUME_PING_TIMEOUT_MS = 5_000
export const DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS = 2_000
export const RESUME_STALLED_ERROR = 'websocket error: connection stalled after system resume'

export interface PowerMonitorLike {
    on(event: 'resume', listener: () => void): void
    removeListener?(event: 'resume', listener: () => void): void
    off?(event: 'resume', listener: () => void): void
}

export interface WebSocketServiceOptions {
    powerMonitor?: PowerMonitorLike | null
    resumePingTimeoutMs?: number
    gracefulCloseTimeoutMs?: number
}

interface WebSocketOperation {
    operationId: string
    sequence: number
    ws: WebSocket
    terminated: boolean
    connectTimer?: NodeJS.Timeout
    resumeProbeTimer?: NodeJS.Timeout
}

interface ClosingWebSocket {
    ws: WebSocket
    timer?: NodeJS.Timeout
    cleanup: () => void
}

function resolveDefaultPowerMonitor(): PowerMonitorLike | undefined {
    try {
        const pm = Reflect.get(electron, 'powerMonitor')
        if (pm && typeof pm.on === 'function') {
            return pm as PowerMonitorLike
        }
    } catch {
        // Fallback when Electron or powerMonitor is unavailable
    }
    return undefined
}

export class WebSocketService {
    private readonly operations = new Map<string, WebSocketOperation>()
    private readonly closingSockets = new Set<ClosingWebSocket>()
    private readonly powerMonitor: PowerMonitorLike | undefined
    private readonly resumePingTimeoutMs: number
    private readonly gracefulCloseTimeoutMs: number
    private resumeListenerAttached = false
    private readonly onSystemResume = (): void => {
        this.probeActiveOperationsAfterResume()
    }

    constructor(
        private readonly emitEvent: EventEmitter,
        options?: WebSocketServiceOptions,
    ) {
        this.resumePingTimeoutMs = Math.max(
            0,
            options?.resumePingTimeoutMs ?? DEFAULT_RESUME_PING_TIMEOUT_MS,
        )
        this.gracefulCloseTimeoutMs = Math.max(
            0,
            options?.gracefulCloseTimeoutMs ?? DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS,
        )
        this.powerMonitor =
            options && 'powerMonitor' in options
                ? (options.powerMonitor ?? undefined)
                : resolveDefaultPowerMonitor()

        if (this.powerMonitor) {
            try {
                this.powerMonitor.on('resume', this.onSystemResume)
                this.resumeListenerAttached = true
            } catch {
                // Gracefully no-op if powerMonitor cannot accept listeners in this runtime
            }
        }
    }

    private clearResumeProbeTimer(op: WebSocketOperation): void {
        if (op.resumeProbeTimer) {
            clearTimeout(op.resumeProbeTimer)
            op.resumeProbeTimer = undefined
        }
    }

    private clearOperationTimers(op: WebSocketOperation): void {
        if (op.connectTimer) {
            clearTimeout(op.connectTimer)
            op.connectTimer = undefined
        }
        this.clearResumeProbeTimer(op)
    }

    private failStalledAfterResume(operationId: string, op: WebSocketOperation): void {
        if (op.terminated) return
        op.terminated = true
        this.clearOperationTimers(op)

        try {
            op.ws.terminate()
        } catch {
            // Ignore errors when terminating an already broken socket
        }

        const seq = op.sequence++
        this.emitEvent({
            operationId,
            sequence: seq,
            kind: 'error',
            error: RESUME_STALLED_ERROR,
        })
        this.operations.delete(operationId)
    }

    private probeActiveOperationsAfterResume(): void {
        for (const [operationId, op] of [...this.operations.entries()]) {
            if (op.terminated) continue

            if (op.ws.readyState === WebSocket.CONNECTING) {
                // Connecting sockets are already bounded by connectTimer
                continue
            }

            if (op.ws.readyState !== WebSocket.OPEN) {
                this.failStalledAfterResume(operationId, op)
                continue
            }

            this.clearResumeProbeTimer(op)
            op.resumeProbeTimer = setTimeout(() => {
                op.resumeProbeTimer = undefined
                if (op.terminated) return
                this.failStalledAfterResume(operationId, op)
            }, this.resumePingTimeoutMs)

            try {
                op.ws.ping(undefined, undefined, (err) => {
                    if (err && !op.terminated) {
                        this.failStalledAfterResume(operationId, op)
                    }
                })
            } catch {
                this.failStalledAfterResume(operationId, op)
            }
        }
    }

    /** Last native event emitted on this connection, or null if it is no longer open. */
    getWebSocketSequence(operationId: string): number | null {
        const op = this.operations.get(operationId)
        if (!op || op.terminated || op.ws.readyState !== WebSocket.OPEN) return null
        return op.sequence - 1
    }

    async openWebSocket(req: WebSocketOpenRequest): Promise<void> {
        const { operationId, url, headers, connectTimeoutMs } = req
        if (!url) {
            throw new Error('websocket url is required')
        }

        if (this.operations.has(operationId)) {
            throw new Error(`operation ${operationId} already exists`)
        }

        const ws = new WebSocket(url, {
            headers: {
                'User-Agent': getUserAgent(),
                ...(headers || {}),
            },
        })

        const op: WebSocketOperation = {
            operationId,
            sequence: 1,
            ws,
            terminated: false,
        }
        this.operations.set(operationId, op)

        if (connectTimeoutMs > 0) {
            op.connectTimer = setTimeout(() => {
                if (!op.terminated && ws.readyState === WebSocket.CONNECTING) {
                    op.terminated = true
                    this.clearOperationTimers(op)
                    try {
                        ws.terminate()
                    } catch {
                        // Ignore
                    }
                    const seq = op.sequence++
                    this.emitEvent({
                        operationId,
                        sequence: seq,
                        kind: 'error',
                        error: `websocket dial: connect timeout after ${connectTimeoutMs}ms`,
                    })
                    this.operations.delete(operationId)
                }
            }, connectTimeoutMs)
        }

        // Detect dead TCP paths without requiring a busy inference server to read
        // WebSocket Ping frames or timing out a Ping queued behind a large request.
        ws.once('upgrade', ({ socket }) => {
            socket.setKeepAlive(true, TCP_KEEP_ALIVE_IDLE_MS)
        })

        ws.on('open', () => {
            if (op.connectTimer) {
                clearTimeout(op.connectTimer)
                op.connectTimer = undefined
            }
            if (op.terminated) return
            const seq = op.sequence++
            this.emitEvent({
                operationId,
                sequence: seq,
                kind: 'websocket-open',
            })
        })

        ws.on('pong', () => {
            if (op.terminated) return
            this.clearResumeProbeTimer(op)
        })

        ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
            if (op.terminated) return
            this.clearResumeProbeTimer(op)
            const seq = op.sequence++
            if (isBinary) {
                const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
                this.emitEvent({
                    operationId,
                    sequence: seq,
                    kind: 'websocket-binary',
                    data: buffer.toString('base64'),
                    encoding: 'base64',
                })
            } else {
                const text = data.toString('utf8')
                this.emitEvent({
                    operationId,
                    sequence: seq,
                    kind: 'websocket-text',
                    data: text,
                    encoding: 'utf8',
                })
            }
        })

        ws.on('error', (err: Error) => {
            this.clearOperationTimers(op)
            if (op.terminated) return
            op.terminated = true
            const seq = op.sequence++
            this.emitEvent({
                operationId,
                sequence: seq,
                kind: 'error',
                error: `websocket error: ${err.message}`,
            })
            this.operations.delete(operationId)
        })

        ws.on('close', (code: number, reason: Buffer) => {
            this.clearOperationTimers(op)
            if (op.terminated) return
            op.terminated = true
            const seq = op.sequence++
            this.emitEvent({
                operationId,
                sequence: seq,
                kind: 'done',
                closeCode: code,
                reason: reason.toString('utf8'),
            })
            this.operations.delete(operationId)
        })
    }

    async sendWebSocket(operationId: string, payload: string): Promise<void> {
        const op = this.operations.get(operationId)
        if (!op || op.terminated || op.ws.readyState !== WebSocket.OPEN) {
            throw new Error(`websocket operation ${operationId} is not connected`)
        }

        return new Promise<void>((resolve, reject) => {
            op.ws.send(payload, (err) => {
                if (err) {
                    reject(err)
                } else {
                    resolve()
                }
            })
        })
    }

    private closeGracefullyOrTerminate(ws: WebSocket): void {
        if (ws.readyState === WebSocket.CLOSED) {
            return
        }

        if (
            ws.readyState === WebSocket.CONNECTING ||
            this.gracefulCloseTimeoutMs <= 0
        ) {
            try {
                ws.terminate()
            } catch {
                // Ignore
            }
            return
        }

        // Send a standard RFC 6455 Normal Closure (1000) frame when the socket is open
        // so servers do not observe an abnormal 1006 unexpected EOF on isolated/normal close.
        // Fall back to terminate() if the peer does not complete the close handshake in time.
        const onFinished = (): void => {
            entry.cleanup()
        }
        const entry: ClosingWebSocket = {
            ws,
            cleanup: () => {
                if (entry.timer) {
                    clearTimeout(entry.timer)
                    entry.timer = undefined
                }
                ws.off('close', onFinished)
                ws.off('error', onFinished)
                this.closingSockets.delete(entry)
            },
        }
        this.closingSockets.add(entry)
        ws.once('close', onFinished)
        ws.once('error', onFinished)
        entry.timer = setTimeout(() => {
            entry.cleanup()
            try {
                ws.terminate()
            } catch {
                // Ignore
            }
        }, this.gracefulCloseTimeoutMs)
        entry.timer.unref?.()

        if (ws.readyState === WebSocket.OPEN) {
            try {
                ws.close(1000)
            } catch {
                entry.cleanup()
                try {
                    ws.terminate()
                } catch {
                    // Ignore
                }
            }
        }
    }

    cancelOperation(operationId: string): void {
        const op = this.operations.get(operationId)
        if (!op || op.terminated) return
        op.terminated = true
        this.clearOperationTimers(op)

        this.closeGracefullyOrTerminate(op.ws)

        const seq = op.sequence++
        this.emitEvent({
            operationId,
            sequence: seq,
            kind: 'cancelled',
        })
        this.operations.delete(operationId)
    }

    disposeAll(): void {
        for (const [, op] of this.operations) {
            this.clearOperationTimers(op)
            if (!op.terminated) {
                op.terminated = true
                try {
                    op.ws.terminate()
                } catch {
                    // Ignore
                }
            }
        }
        this.operations.clear()

        for (const entry of [...this.closingSockets]) {
            entry.cleanup()
            try {
                entry.ws.terminate()
            } catch {
                // Ignore
            }
        }
        this.closingSockets.clear()
    }

    dispose(): void {
        if (this.powerMonitor && this.resumeListenerAttached) {
            this.resumeListenerAttached = false
            try {
                if (typeof this.powerMonitor.removeListener === 'function') {
                    this.powerMonitor.removeListener('resume', this.onSystemResume)
                } else if (typeof this.powerMonitor.off === 'function') {
                    this.powerMonitor.off('resume', this.onSystemResume)
                }
            } catch {
                // Ignore listener cleanup errors during shutdown
            }
        }
        this.disposeAll()
    }
}
