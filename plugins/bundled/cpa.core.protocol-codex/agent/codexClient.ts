/**
 * Codex Responses client: request builder + connection manager + stream parser.
 * Transport is NativeBridge WebSocket only — no SSE / EventSource / fetch fallback.
 */

import type {
    AssistantEntry,
    AssistantStreamEvent,
    ConversationEntry,
    ModelCatalogEntry,
} from '@cpa/plugin-api'
import {
    CodexConnectionManager,
    type CodexConnectionLease,
    type CodexConnectionMode,
} from './codexConnectionManager.js'
import {
    buildCodexRequest,
    type BuildCodexRequestInput,
    type CodexRequestSpeed,
} from './codexRequest.js'
import { parseCodexEvents } from './codexStream.js'
import type { PersistentSessionState } from './persistentMode.js'
import type {
    CodexInputItem,
    CodexToolDefinition,
    NativeBridge,
} from './types.js'

/** Default wait before the first substantive stream event arrives (15 minutes for xhigh reasoning). */
export const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 900_000
/** Default maximum idle gap between subsequent protocol events once streaming starts (2 minutes). */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000
/** Periodic wall-clock check interval to catch OS sleep/wake timer pauses promptly. */
export const DEFAULT_WALL_CLOCK_CHECK_INTERVAL_MS = 5_000
/** Maximum wait for lease cancel / cleanup so watchdog errors always surface promptly. */
export const DEFAULT_CANCEL_TIMEOUT_MS = 2_000

export interface CodexClientOptions {
    bridge: NativeBridge
    apiKey: string
    baseUrl: string
    sessionId: string
    now?: () => number
    generateRequestId?: () => string
    connectionManager?: CodexConnectionManager
    /**
     * Opaque service-assigned namespace for session socket cache isolation.
     * Never derived from the API key. Omitted -> manager default namespace.
     */
    connectionNamespace?: string
    isSubAgent?: boolean
    /** Configurable watchdog deadline before the first substantive protocol event arrives. */
    firstEventTimeoutMs?: number
    /** Configurable watchdog deadline between subsequent events once streaming starts. */
    streamIdleTimeoutMs?: number
    /** Periodic wall-clock jump check interval in milliseconds. */
    wallClockCheckIntervalMs?: number
    /** Bounded wait for lease cancel / cleanup before surfacing errors. */
    cancelTimeoutMs?: number
}

export interface CodexClientStreamInput {
    model: ModelCatalogEntry
    systemPrompt: string
    developerPrompt?: string
    entries: readonly ConversationEntry[]
    tools?: readonly CodexToolDefinition[]
    nativeTools?: readonly { type: 'web_search' }[]
    toolChoice?: 'auto' | 'required' | 'none'
    reasoningEffort?: string
    /** Base reasoning effort pinned for request-level reasoning.effort to preserve prompt cache. */
    baseReasoningEffort?: string
    speed?: CodexRequestSpeed | string
    isSubAgent?: boolean
    persistentSessionState?: PersistentSessionState
    persistentInstructionSnapshots?: Map<string, string | null>
    recordPersistentInstructionSnapshots?: boolean
    /** Mutable assistant entry updated by the stream parser. */
    seed: AssistantEntry
}

export interface CodexClientStreamOptions {
    connectionMode?: CodexConnectionMode
    /**
     * Override prompt_cache_key for this turn (isolated summarization).
     * Does not change the client's main session id or session cache key.
     */
    promptCacheKey?: string
    /**
     * Summary-only output budget mapped to wire `max_output_tokens`.
     * Must remain unset for normal session turns.
     */
    maxOutputTokens?: number
    /** True when the request is a context summarization stream (distinct from cache warming). */
    isSummary?: boolean
}

function isCodexInputItem(value: unknown): value is CodexInputItem {
    if (typeof value !== 'object' || value === null) {
        return false
    }
    const record = value as Record<string, unknown>
    if (record.role === 'user' && Array.isArray(record.content)) {
        return true
    }
    if (typeof record.type === 'string') {
        return (
            record.type === 'message' ||
            record.type === 'function_call' ||
            record.type === 'function_call_output' ||
            record.type === 'reasoning' ||
            record.type === 'configuration_update'
        )
    }
    return false
}

function isLifecycleAckEvent(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
        return false
    }
    const type = (value as Record<string, unknown>).type
    return (
        type === 'response.created' ||
        type === 'response.queued' ||
        type === 'response.in_progress'
    )
}

function createStreamStalledError(
    timeoutMs: number,
    phase: 'first-event' | 'idle',
): Error {
    const error = new Error(
        phase === 'first-event'
            ? `Stream stalled: no initial events received for ${timeoutMs}ms`
            : `Stream stalled: no events received for ${timeoutMs}ms`,
    ) as Error & { code: string }
    error.code = 'STREAM_STALLED'
    return error
}

export class CodexClient {
    private readonly apiKey: string
    private readonly baseUrl: string
    private readonly sessionId: string
    private readonly isSubAgent: boolean
    private readonly manager: CodexConnectionManager
    private readonly now: () => number
    private readonly generateRequestId: () => string
    private readonly connectionNamespace: string | undefined
    private readonly firstEventTimeoutMs: number
    private readonly streamIdleTimeoutMs: number
    private readonly wallClockCheckIntervalMs: number
    private readonly cancelTimeoutMs: number

    constructor(options: CodexClientOptions) {
        this.apiKey = options.apiKey
        this.baseUrl = options.baseUrl
        this.sessionId = options.sessionId
        this.isSubAgent = Boolean(options.isSubAgent)
        this.connectionNamespace = options.connectionNamespace
        this.now = options.now ?? (() => Date.now())
        this.firstEventTimeoutMs =
            options.firstEventTimeoutMs ?? DEFAULT_FIRST_EVENT_TIMEOUT_MS
        this.streamIdleTimeoutMs =
            options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
        this.wallClockCheckIntervalMs =
            options.wallClockCheckIntervalMs ?? DEFAULT_WALL_CLOCK_CHECK_INTERVAL_MS
        this.cancelTimeoutMs =
            options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS
        this.generateRequestId =
            options.generateRequestId ??
            (() =>
                typeof globalThis.crypto?.randomUUID === 'function'
                    ? globalThis.crypto.randomUUID()
                    : `codex_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`)
        this.manager =
            options.connectionManager &&
            typeof (options.connectionManager as any).acquire === 'function'
                ? options.connectionManager
                : new CodexConnectionManager(options.bridge, {
                      now: this.now,
                      generateRequestId: this.generateRequestId,
                      cancelCleanupTimeoutMs: this.cancelTimeoutMs,
                  })
    }

    private awaitBoundedCleanup(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
        if (timeoutMs <= 0) {
            return promise.then(
                () => undefined,
                () => undefined,
            )
        }
        return new Promise<void>((resolve) => {
            let settled = false
            const done = (): void => {
                if (settled) return
                settled = true
                globalThis.clearTimeout(timer)
                resolve()
            }
            const timer = globalThis.setTimeout(done, timeoutMs)
            promise.then(done, done)
        })
    }

    private waitWithWatchdog<T>(
        promise: Promise<T>,
        timeoutMs: number,
        phase: 'first-event' | 'idle',
        signal: AbortSignal,
        onTimeout: (error: Error) => void,
        reportedTimeoutMs = timeoutMs,
    ): Promise<T> {
        if (timeoutMs <= 0) {
            return promise
        }

        const waitStartedAt = this.now()
        return new Promise<T>((resolve, reject) => {
            let settled = false
            let deadlineTimer: ReturnType<typeof setTimeout> | undefined
            let wallClockTimer: ReturnType<typeof setInterval> | undefined

            const cleanup = (): void => {
                if (deadlineTimer !== undefined) {
                    clearTimeout(deadlineTimer)
                    deadlineTimer = undefined
                }
                if (wallClockTimer !== undefined) {
                    clearInterval(wallClockTimer)
                    wallClockTimer = undefined
                }
                signal.removeEventListener('abort', onExternalAbort)
            }

            const triggerTimeout = (): void => {
                if (settled) return
                settled = true
                cleanup()
                // Observe late settlement on the abandoned promise to prevent unhandled rejections.
                void promise.then(
                    () => undefined,
                    () => undefined,
                )
                const error = createStreamStalledError(reportedTimeoutMs, phase)
                onTimeout(error)
                reject(error)
            }

            const onExternalAbort = (): void => {
                if (settled) return
                settled = true
                cleanup()
                void promise.then(
                    () => undefined,
                    () => undefined,
                )
                reject(new Error('Request was aborted'))
            }

            if (signal.aborted) {
                onExternalAbort()
                return
            }
            signal.addEventListener('abort', onExternalAbort, { once: true })

            deadlineTimer = setTimeout(triggerTimeout, timeoutMs)

            const checkInterval = Math.min(this.wallClockCheckIntervalMs, timeoutMs)
            if (checkInterval > 0 && checkInterval < timeoutMs) {
                wallClockTimer = setInterval(() => {
                    if (this.now() - waitStartedAt >= timeoutMs) {
                        triggerTimeout()
                    }
                }, checkInterval)
            }

            promise.then(
                (value) => {
                    if (settled) return
                    settled = true
                    cleanup()
                    resolve(value)
                },
                (err) => {
                    if (settled) return
                    settled = true
                    cleanup()
                    reject(err)
                },
            )
        })
    }

    /**
     * Stream one Codex Responses turn.
     * session mode reuses the cached socket; isolated uses a fresh request id and never touches cache.
     * Early generator return/throw always cancels/evicts in-flight sockets (keep=false) unless the
     * turn reached a successful protocol terminal and committed continuation.
     */
    async *stream(
        input: CodexClientStreamInput,
        signal: AbortSignal,
        options?: CodexClientStreamOptions,
    ): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
        const mode: CodexConnectionMode = options?.connectionMode ?? 'session'
        // Every isolated turn gets an independent transport and prompt-cache identity.
        // This prevents standalone model invocations from sharing continuation state
        // with the owning protocol session unless a caller explicitly supplies a key.
        const isolatedRequestId = mode === 'isolated' ? this.generateRequestId() : undefined
        const promptCacheKey =
            typeof options?.promptCacheKey === 'string' && options.promptCacheKey.length > 0
                ? options.promptCacheKey
                : isolatedRequestId ?? this.sessionId
        const buildInput: BuildCodexRequestInput = {
            model: input.model,
            sessionId: promptCacheKey,
            systemPrompt: input.systemPrompt,
            developerPrompt: input.developerPrompt,
            entries: input.entries,
            tools: input.tools,
            nativeTools: input.nativeTools,
            toolChoice: input.toolChoice,
            reasoningEffort: input.reasoningEffort,
            baseReasoningEffort: input.baseReasoningEffort,
            speed: input.speed as CodexRequestSpeed | undefined,
            isSubAgent: input.isSubAgent ?? this.isSubAgent,
            persistentSessionState: input.persistentSessionState,
            persistentInstructionSnapshots: input.persistentInstructionSnapshots,
            recordPersistentInstructionSnapshots: input.recordPersistentInstructionSnapshots,
            maxOutputTokens: options?.maxOutputTokens,
            isSummary: options?.isSummary,
        }
        const fullBody = buildCodexRequest(buildInput)

        let lease: CodexConnectionLease | undefined
        let parser: AsyncGenerator<AssistantStreamEvent, AssistantEntry> | undefined
        let cancelled = false
        let cancelPromise: Promise<void> | undefined
        // Only successful protocol terminal + commit may keep a session socket.
        let keep = false
        let terminalOutput: CodexInputItem[] | undefined
        let stalledError: Error | undefined

        const cancelOnce = async (): Promise<void> => {
            cancelled = true
            keep = false
            if (!lease) return
            if (!cancelPromise) {
                const activeLease = lease
                cancelPromise = this.awaitBoundedCleanup(
                    Promise.resolve().then(() => activeLease.cancel()),
                    this.cancelTimeoutMs,
                )
            }
            await cancelPromise
        }

        // Abort listener must exist before acquire so queued/in-flight waits reject promptly.
        const onAbort = (): void => {
            void cancelOnce()
        }
        if (signal.aborted) {
            throw new Error('Request was aborted')
        }
        signal.addEventListener('abort', onAbort)

        const acquireController = new AbortController()
        const onParentAbortAcquire = (): void => {
            acquireController.abort()
        }
        signal.addEventListener('abort', onParentAbortAcquire, { once: true })

        const requestStartedAt = this.now()
        const firstEventTimeoutMs = this.firstEventTimeoutMs
        const firstSubstantiveDeadline =
            firstEventTimeoutMs > 0 ? requestStartedAt + firstEventTimeoutMs : undefined

        try {
            const acquirePromise = this.manager.acquire(
                mode === 'session' ? this.sessionId : null,
                {
                    apiKey: this.apiKey,
                    baseUrl: this.baseUrl,
                    request: fullBody,
                    signal: acquireController.signal,
                    mode,
                    requestId:
                        mode === 'session' ? this.sessionId : isolatedRequestId!,
                    connectionNamespace: this.connectionNamespace,
                },
            )
            try {
                const acquireRemainingMs =
                    firstSubstantiveDeadline !== undefined
                        ? Math.max(0, firstSubstantiveDeadline - this.now())
                        : 0
                if (firstSubstantiveDeadline !== undefined && acquireRemainingMs <= 0) {
                    const err = createStreamStalledError(firstEventTimeoutMs, 'first-event')
                    stalledError = err
                    acquireController.abort()
                    throw err
                }
                lease = await this.waitWithWatchdog(
                    acquirePromise,
                    acquireRemainingMs,
                    'first-event',
                    signal,
                    (err) => {
                        stalledError = err
                        acquireController.abort()
                    },
                    firstEventTimeoutMs,
                )
            } finally {
                signal.removeEventListener('abort', onParentAbortAcquire)
                if (!lease) {
                    // Cancel any lease that resolves late after watchdog timeout or abort.
                    void acquirePromise.then(
                        (lateLease) => lateLease.cancel().catch(() => undefined),
                        () => undefined,
                    )
                }
            }

            if (signal.aborted) {
                await cancelOnce()
                throw new Error('Request was aborted')
            }

            let receivedStreamPayload = false
            const rawEvents = lease.events
            const streamIdleTimeoutMs = this.streamIdleTimeoutMs
            const now = this.now
            const waitWithWatchdog = this.waitWithWatchdog.bind(this)
            const watchedEvents: AsyncIterable<unknown> = {
                [Symbol.asyncIterator](): AsyncIterator<unknown> {
                    const rawIter = rawEvents[Symbol.asyncIterator]()
                    return {
                        next: async (): Promise<IteratorResult<unknown>> => {
                            let timeoutMs: number
                            let reportedTimeoutMs: number
                            const phase = receivedStreamPayload ? 'idle' : 'first-event'
                            if (receivedStreamPayload) {
                                timeoutMs = streamIdleTimeoutMs
                                reportedTimeoutMs = streamIdleTimeoutMs
                            } else if (firstSubstantiveDeadline !== undefined) {
                                if (signal.aborted) {
                                    throw new Error('Request was aborted')
                                }
                                // Lifecycle acks (created/queued/in_progress) must never extend
                                // the absolute deadline before the first substantive event.
                                const remainingMs = Math.max(
                                    0,
                                    firstSubstantiveDeadline - now(),
                                )
                                if (remainingMs <= 0) {
                                    const err = createStreamStalledError(
                                        firstEventTimeoutMs,
                                        'first-event',
                                    )
                                    stalledError = err
                                    void cancelOnce()
                                    throw err
                                }
                                timeoutMs = remainingMs
                                reportedTimeoutMs = firstEventTimeoutMs
                            } else {
                                timeoutMs = 0
                                reportedTimeoutMs = 0
                            }
                            const result = await waitWithWatchdog(
                                rawIter.next(),
                                timeoutMs,
                                phase,
                                signal,
                                (err) => {
                                    stalledError = err
                                    void cancelOnce()
                                },
                                reportedTimeoutMs,
                            )
                            if (!result.done && !isLifecycleAckEvent(result.value)) {
                                receivedStreamPayload = true
                            }
                            return result
                        },
                        return: async (): Promise<IteratorResult<unknown>> => {
                            if (typeof rawIter.return === 'function') {
                                return await rawIter.return()
                            }
                            return { value: undefined, done: true }
                        },
                        throw: async (err?: unknown): Promise<IteratorResult<unknown>> => {
                            if (typeof rawIter.throw === 'function') {
                                return await rawIter.throw(err)
                            }
                            throw err
                        },
                    }
                },
            }

            parser = parseCodexEvents(watchedEvents, input.seed, {
                onTerminal: (meta) => {
                    if (meta.type === 'completed' || meta.type === 'incomplete') {
                        terminalOutput = meta.responseOutput.filter(isCodexInputItem)
                    }
                },
            })

            while (true) {
                if (signal.aborted) {
                    await cancelOnce()
                    throw new Error('Request was aborted')
                }
                const next = await parser.next()
                if (next.done) {
                    const finalEntry = next.value
                    if (
                        mode === 'session' &&
                        finalEntry.responseId &&
                        terminalOutput &&
                        !cancelled
                    ) {
                        lease.commit({
                            fullRequestBody: fullBody,
                            responseId: finalEntry.responseId,
                            responseItems: terminalOutput,
                        })
                        keep = true
                    } else {
                        keep = false
                    }
                    return finalEntry
                }
                yield next.value
            }
        } catch (error) {
            keep = false
            if (stalledError && !signal.aborted) {
                await cancelOnce()
                throw stalledError
            }
            if (signal.aborted || cancelled) {
                await cancelOnce()
                throw error instanceof Error && /abort/i.test(error.message)
                    ? error
                    : new Error('Request was aborted')
            }
            await cancelOnce()
            throw error
        } finally {
            signal.removeEventListener('abort', onAbort)
            signal.removeEventListener('abort', onParentAbortAcquire)

            // Explicitly return the parser so nested cleanup cannot leave dangling state.
            if (parser) {
                try {
                    const activeParser = parser
                    await this.awaitBoundedCleanup(
                        Promise.resolve().then(() => activeParser.return?.(input.seed)),
                        this.cancelTimeoutMs,
                    )
                } catch {
                    // ignore parser cleanup errors
                }
            }

            if (lease) {
                if (cancelled) {
                    // cancel already dropped the socket and released the serial lock
                } else if (mode === 'isolated' || !keep) {
                    // Midstream early return / failure: evict and never keep a streaming socket.
                    const activeLease = lease
                    await this.awaitBoundedCleanup(
                        Promise.resolve().then(() => activeLease.release({ keep: false })),
                        this.cancelTimeoutMs,
                    )
                } else {
                    await lease.release({ keep: true })
                }
            }
        }
    }
}
