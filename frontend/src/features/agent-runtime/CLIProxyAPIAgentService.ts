/**
 * Production composition root for the standalone CLIProxyAPI agent runtime.
 * Owns NativeBridge-backed resources, CPA clients, AgentLoop, and approvals.
 * Does not import or read Zustand / React.
 */

import type { ModelCatalogEntry } from '@/features/models/types'
import type { AgentService } from '@/features/agent/AgentService'
import {
    AgentPreflightError,
    type AgentCompactInput,
    type AgentCompactResult,
    type AgentPrepareInput,
    type AgentStreamChatInput,
    type PreparedAgentRun,
} from '@/features/agent/types'
import {
    AgentLoop,
    type AgentLoopDependencies,
    type AgentRunInput,
} from './agent/agentLoop'
import { ApprovalController } from './agent/approvals'
import type { AgentRunEvent, AgentTool } from './agent/types'
import { hasLargeContent, isLargeHistory, visitContentBatches, visitHistoryBatches } from './session/historySnapshots'
import { RunScopedModelInvoker } from './agent/isolatedModelInvoker'
import {
    compactConversation,
    type CachedCompactionContext,
    type CompactConversationOptions,
    type CompactConversationResult,
} from './context/compaction'
import { compactionSettingsFromThresholdPercent } from './context/tokenEstimate'
import {
    type LoadResourceSnapshotInput,
    type ResourceDiagnostic,
    type ResourceSnapshot,
} from './context/resourceLoader'
import type {
    NativeBridge,
    RuntimeInfo,
    SessionSetSystemPromptOptions,
} from './native/types'
import { canonicalizeBaseUrl } from './context/baseUrl'
import {
    rendererRegistry,
    type RendererRegistry,
} from '@/plugins/platform/rendererRegistry'
import {
    agentRegistry,
} from '@/plugins/platform/AgentPluginRuntimeHost'
import type { ProtocolClient, ProtocolSession, ConversationEntry, ModelSettingsConfig } from '@cpa/plugin-api'
import {
    DEFAULT_SKILLS_SETTINGS,
    DEFAULT_SUBAGENT_SETTINGS,
    type SkillsSettings,
    type SubagentRole,
    type SubagentsSettings,
} from '@/types/models'
import {
    isAbsolutePath,
    resolveToCwd,
    expandUserEntrySkills,
    expandUserSkillEntries,
} from '@cpa/plugin-sdk'
import {
    createToolsFromProviders,
    type CreateCodingToolsOptions,
} from './providers/ToolFactoryProvider'
import {
    loadResourcesFromProviders,
} from './providers/ResourceProvider'
import {
    createWorktreeRunPolicy,
    type WorktreeRunPolicy,
} from './context/worktreeMode'
import {
    augmentSystemPromptForSessionTitle,
    CONDITIONAL_TITLE_GUIDELINE,
    SET_SESSION_TITLE_TOOL_NAME,
} from './context/systemPrompt'
import {
    isEnhancementAppliedToModel,
    resolveEnhancementModel,
    synthesizeEnhancedSystemPrompt,
} from './context/systemPromptEnhancer'
import {
    clearForkedSessionPromptState,
    isForkedSession,
    waitForForkedSessionPrompt,
} from './session/forkSession'
import {
    SubAgentHost,
    codingToolsOnly,
    isSubAgentToolName,
    resolveChildReasoning,
    type SubAgentEnhancedPromptRequest,
    type SubAgentHostConfig,
    type SubAgentRunRequest,
} from './host/SubAgentHost'
import { HookProvider } from './providers/HookProvider'
import { AgentProviderRegistry } from './providers/AgentProviderRegistry'
import {
    disposeGenerationSnapshot,
    type AgentGenerationSnapshot,
} from './providers/generationSnapshot'
import { CacheWarmer } from './agent/cacheWarmer.js'
import {
    previewToolSetForPrompt,
    toSystemPromptToolDescriptors,
} from './agent/toolSetPreview'
import { ProtocolMiddlewarePipeline } from '@/plugins/protocol/ProtocolMiddlewarePipeline'

interface InFlightPromptBuild {
    promise: Promise<string>
    controller: AbortController
    activeWaiters: Set<symbol>
}

export interface ProtocolConnectionManager {
    dispose(): Promise<void> | void
    [key: string]: any
}

export interface CLIProxyAPIAgentServiceDependencies {
    bridge: NativeBridge
    /** Optional extension registry for protocol providers, middlewares, and dynamic tools. */
    extensionRegistry?: RendererRegistry
    /** Factory so tests can inject custom streams. */
    createClient?: (
        options: any,
    ) => ProtocolClient | any
    createConnectionManager?: (
        bridge: NativeBridge,
        providerId?: string,
    ) => ProtocolConnectionManager | null | undefined
    loadResources?: (
        input: LoadResourceSnapshotInput,
    ) => Promise<ResourceSnapshot>
    createTools?: (
        cwd: string | undefined | null,
        bridge: NativeBridge,
        model: ModelCatalogEntry,
        options?: CreateCodingToolsOptions,
    ) => Promise<AgentTool[]>
    createLoop?: (deps: AgentLoopDependencies) => AgentLoop
    compact?: (
        entries: readonly ConversationEntry[],
        options: CompactConversationOptions,
    ) => Promise<CompactConversationResult>
    now?: () => number
    generateId?: () => string
    /**
     * Bounded wait for old manager dispose during config rotation.
     * After timeout the new manager is installed; old dispose stays observed.
     * Production default: 5000ms.
     */
    disposeTimeoutMs?: number
    /**
     * Minimum interval between full assistant snapshots exposed to UI consumers.
     * Production default: 100ms.
     */
    streamUpdateIntervalMs?: number
    /**
     * Injectable delay for dispose timeout (tests use a fake scheduler).
     * Must reject with AbortError when signal aborts.
     */
    delay?: (ms: number, signal?: AbortSignal) => Promise<void>
}

const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000
const DEFAULT_STREAM_UPDATE_INTERVAL_MS = 200

function monotonicNow(): number {
    return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

type AssistantUpdateEvent = Extract<
    AgentRunEvent,
    { type: 'assistant-update' }
>

function isDeltaAssistantUpdate(
    event: AgentRunEvent,
): event is AssistantUpdateEvent {
    return (
        event.type === 'assistant-update' &&
        (event.streamEvent.type === 'text-delta' ||
            event.streamEvent.type === 'thinking-delta' ||
            event.streamEvent.type === 'toolcall-delta')
    )
}

function mergeAssistantDeltas(
    previous: AssistantUpdateEvent,
    next: AssistantUpdateEvent,
): AssistantUpdateEvent | null {
    const previousStream = previous.streamEvent
    const nextStream = next.streamEvent
    if (
        !('delta' in previousStream) ||
        !('delta' in nextStream) ||
        previousStream.type !== nextStream.type ||
        previousStream.contentIndex !== nextStream.contentIndex
    ) {
        return null
    }
    return {
        ...next,
        streamEvent: {
            ...nextStream,
            delta: previousStream.delta + nextStream.delta,
        },
    }
}

/**
 * Keep cumulative assistant snapshots responsive without cloning and rendering
 * one increasingly large entry for every provider token. Consecutive deltas
 * are concatenated so stream consumers still observe the complete data.
 */
async function* throttleAssistantUpdates(
    events: AsyncIterable<AgentRunEvent>,
    intervalMs: number,
): AsyncGenerator<AgentRunEvent> {
    if (intervalMs <= 0) {
        yield* events
        return
    }

    let pendingUpdate: AssistantUpdateEvent | null = null
    let lastEmittedAt = Number.NEGATIVE_INFINITY

    for await (const event of events) {
        if (!isDeltaAssistantUpdate(event)) {
            if (pendingUpdate) {
                yield pendingUpdate
                pendingUpdate = null
                lastEmittedAt = monotonicNow()
            }
            yield event
            continue
        }

        if (pendingUpdate) {
            const merged = mergeAssistantDeltas(pendingUpdate, event)
            if (merged) {
                pendingUpdate = merged
            } else {
                yield pendingUpdate
                lastEmittedAt = monotonicNow()
                pendingUpdate = event
            }
        } else {
            pendingUpdate = event
        }

        if (monotonicNow() - lastEmittedAt >= intervalMs) {
            yield pendingUpdate
            pendingUpdate = null
            lastEmittedAt = monotonicNow()
        }
    }

    if (pendingUpdate) {
        yield pendingUpdate
    }
}

function createAbortError(message = 'Request was aborted'): Error {
    const error = new Error(message)
    error.name = 'AbortError'
    return error
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw createAbortError()
    }
}

/** Observe a late promise so its rejection never becomes unhandled. */
function observePromise(promise: Promise<unknown>): void {
    void promise.then(
        () => undefined,
        () => undefined,
    )
}

/**
 * Race a promise against AbortSignal. On abort, the underlying promise is
 * observed (not cancelled) and an AbortError is thrown.
 */
async function abortablePromise<T>(
    promise: Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    if (!signal) {
        return promise
    }
    if (signal.aborted) {
        observePromise(promise)
        throw createAbortError()
    }
    return new Promise<T>((resolve, reject) => {
        let settled = false
        const onAbort = (): void => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            observePromise(promise)
            reject(createAbortError())
        }
        signal.addEventListener('abort', onAbort)
        promise.then(
            (value) => {
                if (settled) return
                settled = true
                signal.removeEventListener('abort', onAbort)
                resolve(value)
            },
            (error: unknown) => {
                if (settled) return
                settled = true
                signal.removeEventListener('abort', onAbort)
                reject(error)
            },
        )
    })
}

async function defaultDelay(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) {
        throwIfAborted(signal)
        return
    }
    throwIfAborted(signal)
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            resolve()
        }, ms)
        const onAbort = (): void => {
            cleanup()
            reject(createAbortError())
        }
        const cleanup = (): void => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
        }
        signal?.addEventListener('abort', onAbort)
    })
}

type MutexWaiter = {
    id: number
    signal?: AbortSignal
    resolve: (release: () => void) => void
    reject: (error: unknown) => void
    abortHandler?: () => void
}

/**
 * FIFO mutex that can drop waiters on abort and reject the whole queue on dispose.
 * Holders never keep the lock across resource/tool loading — only rotation CS.
 */
class AbortableMutex {
    private locked = false
    private queue: MutexWaiter[] = []
    private nextId = 0
    private closedError: Error | null = null

    acquire(signal?: AbortSignal): Promise<() => void> {
        if (this.closedError) {
            return Promise.reject(this.closedError)
        }
        if (signal?.aborted) {
            return Promise.reject(createAbortError())
        }
        if (!this.locked) {
            this.locked = true
            return Promise.resolve(() => this.releaseLock())
        }
        return new Promise<() => void>((resolve, reject) => {
            const waiter: MutexWaiter = {
                id: ++this.nextId,
                signal,
                resolve,
                reject,
            }
            waiter.abortHandler = (): void => {
                this.removeWaiter(waiter.id)
                if (waiter.signal && waiter.abortHandler) {
                    waiter.signal.removeEventListener('abort', waiter.abortHandler)
                }
                reject(createAbortError())
            }
            signal?.addEventListener('abort', waiter.abortHandler)
            // Re-check close/abort after enqueue race.
            if (this.closedError) {
                this.removeWaiter(waiter.id)
                if (signal && waiter.abortHandler) {
                    signal.removeEventListener('abort', waiter.abortHandler)
                }
                reject(this.closedError)
                return
            }
            if (signal?.aborted) {
                this.removeWaiter(waiter.id)
                if (signal && waiter.abortHandler) {
                    signal.removeEventListener('abort', waiter.abortHandler)
                }
                reject(createAbortError())
                return
            }
            this.queue.push(waiter)
        })
    }

    /** Reject queued waiters and block new acquires (service dispose). */
    close(error: Error): void {
        this.closedError = error
        const pending = this.queue.splice(0)
        for (const waiter of pending) {
            if (waiter.signal && waiter.abortHandler) {
                waiter.signal.removeEventListener('abort', waiter.abortHandler)
            }
            waiter.reject(error)
        }
    }

    private removeWaiter(id: number): void {
        this.queue = this.queue.filter((waiter) => waiter.id !== id)
    }

    private releaseLock(): void {
        while (this.queue.length > 0) {
            const next = this.queue.shift()
            if (!next) break
            if (next.signal?.aborted) {
                // Abort handler already rejected; skip.
                continue
            }
            if (next.signal && next.abortHandler) {
                next.signal.removeEventListener('abort', next.abortHandler)
            }
            // Transfer lock ownership to the next waiter.
            next.resolve(() => this.releaseLock())
            return
        }
        this.locked = false
    }
}

/** Opaque owner token so only the claiming op may clear `active`. */
type ActiveOwnerToken = symbol

type ActiveStream = {
    kind: 'stream'
    token: ActiveOwnerToken
    runId: string
    sessionId: string
    /** Bound after manager/client/loop construction; optional during ensure. */
    loop?: AgentLoop
    client?: ProtocolClient
    controller: AbortController
    /** Auth identity of this op — prepare same-config checks use this. */
    baseUrl: string
    apiKey: string
}

type ActiveCompact = {
    kind: 'compact'
    token: ActiveOwnerToken
    runId: string
    sessionId: string
    controller: AbortController
    baseUrl: string
    apiKey: string
}

type ActiveOp = ActiveStream | ActiveCompact

const AGENT_DIR_SEGMENTS = ['coding-professional-agent', 'agent'] as const

function defaultId(): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID()
    }
    return `id_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Cross-platform path join using resolveToCwd (no Node path).
 * Segments must be relative names.
 */
export function joinPath(base: string, ...parts: string[]): string {
    let current = base
    for (const part of parts) {
        current = resolveToCwd(part, current)
    }
    return current
}

/** Build the fixed CPA agent directory under the user config root. */
export function buildAgentDir(userConfigDir: string): string {
    return joinPath(userConfigDir, ...AGENT_DIR_SEGMENTS)
}

/**
 * Cycle-safe deep clone for prepared snapshots and event sanitization.
 * Preserves functions, BigInt, and shared refs; never uses JSON (BigInt-safe).
 * Does not require structuredClone.
 */
function deepCloneData<T>(value: T, seen = new WeakMap<object, unknown>()): T {
    if (value === null || value === undefined) {
        return value
    }
    const valueType = typeof value
    if (valueType === 'function' || valueType === 'bigint' || valueType !== 'object') {
        return value
    }
    const obj = value as object
    const cached = seen.get(obj)
    if (cached !== undefined) {
        return cached as T
    }
    if (Array.isArray(value)) {
        const arr: unknown[] = []
        seen.set(obj, arr)
        for (const item of value) {
            arr.push(deepCloneData(item, seen))
        }
        return arr as T
    }
    if (value instanceof Date) {
        const cloned = new Date(value.getTime())
        seen.set(obj, cloned)
        return cloned as T
    }
    const out: Record<string, unknown> = {}
    seen.set(obj, out)
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        out[key] = deepCloneData(child, seen)
    }
    return out as T
}

/**
 * Deep-freeze plain data. Functions are left untouched so tool execute/validate
 * remain callable. Cycle-safe via the seen set; shared frozen refs are skipped.
 */
function deepFreezeData<T>(value: T, seen = new WeakSet<object>()): T {
    if (value === null || value === undefined) {
        return value
    }
    if (typeof value === 'function' || typeof value === 'bigint') {
        return value
    }
    if (typeof value !== 'object') {
        return value
    }
    const obj = value as object
    if (seen.has(obj)) {
        return value
    }
    if (Object.isFrozen(obj)) {
        return value
    }
    seen.add(obj)
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
            value[i] = deepFreezeData(value[i], seen)
        }
        return Object.freeze(value)
    }
    for (const key of Object.keys(obj)) {
        const record = obj as Record<string, unknown>
        const child = record[key]
        if (typeof child !== 'function') {
            record[key] = deepFreezeData(child, seen)
        }
    }
    return Object.freeze(value)
}

function freezeDiagnostics(
    diagnostics: readonly ResourceDiagnostic[],
): readonly ResourceDiagnostic[] {
    return deepFreezeData(deepCloneData(diagnostics.slice())) as readonly ResourceDiagnostic[]
}

/**
 * Freeze tools while keeping execute/validate function identity.
 * Parameters schemas are deep-cloned then recursively frozen.
 */
function freezeTools(tools: readonly AgentTool[]): readonly AgentTool[] {
    return Object.freeze(
        tools.map((tool) => {
            const parameters = deepFreezeData(deepCloneData(tool.parameters))
            return Object.freeze({ ...tool, parameters })
        }),
    ) as readonly AgentTool[]
}

/**
 * Redact API keys and Bearer tokens from error strings before they leave the service.
 */
export function redactSecrets(
    message: string,
    secrets: readonly string[] = [],
): string {
    let out = String(message ?? '')
    // Redact Bearer tokens before short-key exact replacement so patterns like
    // `Bearer a` still match (a 1-char key would otherwise break the word Bearer).
    out = out.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    for (const secret of secrets) {
        const value = (secret ?? '').trim()
        // Any non-empty apiKey (including 1–3 char keys) must be exact-replaced.
        // split/join avoids regex special-character bugs and never leaves the key intact.
        if (value.length === 0) continue
        out = out.split(value).join('[REDACTED]')
    }
    return out
}

/**
 * Redact secrets from an error while preserving AgentPreflightError metadata and Error names (e.g. AbortError).
 */
function redactErrorWithSecrets(
    error: unknown,
    secrets: readonly string[],
): Error {
    if (error instanceof AgentPreflightError) {
        return new AgentPreflightError(
            error.code,
            redactSecrets(error.message, secrets),
            error.i18nKey,
        )
    }
    if (error instanceof Error) {
        const redacted = new Error(redactSecrets(error.message, secrets))
        redacted.name = error.name
        return redacted
    }
    return new Error(
        redactSecrets(
            typeof error === 'string'
                ? error
                : String(error ?? 'System prompt enhancement failed'),
            secrets,
        ),
    )
}

/**
 * Cycle-safe / shared-ref-safe deep redaction for arbitrary non-event payloads.
 * Prefer sanitizeEvent for AgentRunEvent — it is schema-aware and will not
 * rewrite structural fields or normal assistant/tool content.
 */
export function redactDeep(
    value: unknown,
    secrets: readonly string[],
    seen = new WeakMap<object, unknown>(),
): unknown {
    if (typeof value === 'string') {
        return redactSecrets(value, secrets)
    }
    if (value === null || value === undefined) {
        return value
    }
    const valueType = typeof value
    if (valueType === 'bigint' || valueType === 'function' || valueType !== 'object') {
        return value
    }
    const obj = value as object
    const cached = seen.get(obj)
    if (cached !== undefined) {
        return cached
    }
    if (Array.isArray(value)) {
        const arr: unknown[] = []
        seen.set(obj, arr)
        for (const item of value) {
            arr.push(redactDeep(item, secrets, seen))
        }
        return arr
    }
    if (value instanceof Date) {
        const cloned = new Date(value.getTime())
        seen.set(obj, cloned)
        return cloned
    }
    const out: Record<string, unknown> = {}
    seen.set(obj, out)
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        out[key] = redactDeep(child, secrets, seen)
    }
    return out
}

function redactAssistantEntryError(
    entry: { errorMessage?: string },
    secrets: readonly string[],
): void {
    if (typeof entry.errorMessage === 'string') {
        entry.errorMessage = redactSecrets(entry.errorMessage, secrets)
    }
}

function redactToolResultTextBlocks(
    content: ReadonlyArray<{ type?: string; text?: string } | unknown>,
    secrets: readonly string[],
): void {
    for (const block of content) {
        if (
            block &&
            typeof block === 'object' &&
            (block as { type?: string }).type === 'text' &&
            typeof (block as { text?: unknown }).text === 'string'
        ) {
            ;(block as { text: string }).text = redactSecrets(
                (block as { text: string }).text,
                secrets,
            )
        }
    }
}

function redactToolResultPayload(
    result: { content: ReadonlyArray<unknown>; isError?: boolean },
    secrets: readonly string[],
): void {
    redactToolResultTextBlocks(result.content, secrets)
}

function redactConversationEntryErrors(
    entry: ConversationEntry,
    secrets: readonly string[],
): void {
    if (entry.kind === 'assistant') {
        redactAssistantEntryError(entry, secrets)
        return
    }
    if (entry.kind === 'toolResult' && entry.isError === true) {
        redactToolResultTextBlocks(entry.content, secrets)
    }
}

function redactStreamEventErrors(
    streamEvent: {
        type: string
        partial?: { errorMessage?: string }
        error?: { errorMessage?: string }
        message?: { errorMessage?: string }
    },
    secrets: readonly string[],
): void {
    if (streamEvent.partial) {
        redactAssistantEntryError(streamEvent.partial, secrets)
    }
    if (streamEvent.error) {
        redactAssistantEntryError(streamEvent.error, secrets)
    }
    if (streamEvent.message) {
        redactAssistantEntryError(streamEvent.message, secrets)
    }
}

/**
 * For unknown / future event shapes: clone is already done; only rewrite
 * clearly named errorMessage fields anywhere, plus top-level message/error.
 * Never globally replace every string.
 */
function redactUnknownEventFields(
    value: unknown,
    secrets: readonly string[],
    isTopLevel: boolean,
    seen: WeakSet<object>,
): void {
    if (value === null || value === undefined) return
    if (typeof value !== 'object') return
    const obj = value as object
    if (seen.has(obj)) return
    seen.add(obj)
    if (Array.isArray(value)) {
        for (const item of value) {
            redactUnknownEventFields(item, secrets, false, seen)
        }
        return
    }
    const record = value as Record<string, unknown>
    for (const [key, child] of Object.entries(record)) {
        if (typeof child === 'string') {
            if (
                key === 'errorMessage' ||
                (isTopLevel && (key === 'message' || key === 'error'))
            ) {
                record[key] = redactSecrets(child, secrets)
            }
            continue
        }
        redactUnknownEventFields(child, secrets, false, seen)
    }
}

/**
 * Schema-aware AgentRunEvent sanitizer.
 * Clones the event (cycle/shared-ref/BigInt/frozen-safe) and redacts secrets
 * only in error-bearing text fields. Structural fields and normal content
 * (type/runId/sessionId/tool names/paths/args/summaries/content) are preserved.
 */
export function sanitizeEvent(
    event: AgentRunEvent,
    secrets: readonly string[] = [],
): AgentRunEvent {
    return redactClonedEvent(deepCloneData(event), secrets)
}

/** Keep one clone graph across batches, then apply the same schema-aware redaction before yielding. */
export function sanitizeStreamEvent(
    event: AgentRunEvent,
    secrets: readonly string[],
    signal?: AbortSignal,
): AgentRunEvent | Promise<AgentRunEvent> {
    if (event.type !== 'agent-end' || !event.entries || !isLargeHistory(event.entries)) {
        return sanitizeEvent(event, secrets)
    }
    const copy: ConversationEntry[] = []
    const seen = new WeakMap<object, unknown>()
    seen.set(event.entries, copy)
    const cloned = deepCloneData(event, seen)
    const isCurrent = () => !signal?.aborted
    return visitHistoryBatches(event.entries, async (batch) => {
        for (const entry of batch) {
            if (hasLargeContent(entry) && !seen.has(entry.content)) {
                const blocks: unknown[] = []
                seen.set(entry.content, blocks)
                await visitContentBatches(entry.content, (slice) => {
                    for (const block of slice) blocks.push(deepCloneData(block, seen))
                }, isCurrent)
                throwIfAborted(signal)
            }
            copy.push(deepCloneData(entry, seen))
        }
    }, isCurrent).then(() => {
        throwIfAborted(signal)
        return redactClonedEvent(cloned, secrets)
    })
}

function redactClonedEvent(cloned: AgentRunEvent, secrets: readonly string[]): AgentRunEvent {
    switch (cloned.type) {
        case 'error':
            cloned.message = redactSecrets(cloned.message, secrets)
            break
        case 'diagnostic':
            cloned.message = redactSecrets(cloned.message, secrets)
            break
        case 'retrying':
            if (typeof cloned.error === 'string') {
                cloned.error = redactSecrets(cloned.error, secrets)
            }
            break
        case 'assistant-start':
        case 'assistant-end':
            redactAssistantEntryError(cloned.entry, secrets)
            break
        case 'assistant-update':
            redactAssistantEntryError(cloned.entry, secrets)
            redactStreamEventErrors(cloned.streamEvent, secrets)
            break
        case 'agent-end':
            if (cloned.entries) {
                for (const entry of cloned.entries) {
                    redactConversationEntryErrors(entry, secrets)
                }
            }
            break
        case 'tool-update':
            // No entry on tool-update; redact only when result reports error.
            if (cloned.result.isError === true) {
                redactToolResultPayload(cloned.result, secrets)
            }
            break
        case 'tool-end': {
            // Any single error flag must redact both result and entry text,
            // then normalize all flags so eventAdapter (entry-first) cannot
            // persist unredacted success-shaped toolResult entries.
            const effectiveIsError =
                cloned.isError === true ||
                cloned.result.isError === true ||
                cloned.entry?.isError === true
            if (effectiveIsError) {
                redactToolResultPayload(cloned.result, secrets)
                if (cloned.entry) {
                    redactToolResultTextBlocks(cloned.entry.content, secrets)
                    cloned.entry.isError = true
                }
                cloned.result.isError = true
                cloned.isError = true
            }
            break
        }
        case 'agent-start':
        case 'aborted':
        case 'compaction-start':
        case 'compaction-end':
        case 'tool-start':
        case 'tool-approval-required':
            // Structural / non-error events: clone only, no string rewrites.
            break
        default:
            redactUnknownEventFields(cloned, secrets, true, new WeakSet<object>())
            break
    }
    return cloned
}

function mapSpeed(
    speed: AgentPrepareInput['speed'],
    model: ModelCatalogEntry,
): 'standard' | 'fast' {
    if (speed === 'fast') {
        if (model.supportsFast) return 'fast'
        return 'standard'
    }
    // 'max' and 'standard' both map to standard on the wire.
    return 'standard'
}

function mapReasoningEffort(
    reasoningLevel: string,
    model: ModelCatalogEntry,
): string | undefined {
    const levels = model.reasoningLevels ?? []
    if (levels.length === 0) {
        return undefined
    }
    const match = levels.find((option) => option.id === reasoningLevel)
    if (!match) {
        throw new AgentPreflightError(
            'invalid_reasoning',
            `Reasoning level "${reasoningLevel}" is not available for model "${model.id}"`,
            'agent.preflight.invalid_reasoning',
        )
    }
    return match.requestValue
}

function linkAbortSignals(
    outer: AbortSignal | undefined,
    inner: AbortController,
): () => void {
    if (!outer) return () => {}
    if (outer.aborted) {
        inner.abort()
        return () => {}
    }
    const onAbort = (): void => {
        inner.abort()
    }
    outer.addEventListener('abort', onAbort)
    return () => {
        outer.removeEventListener('abort', onAbort)
    }
}

export function adaptCodexClientToProtocolClient(
    client: any,
): ProtocolClient {
    return {
        stream: (input, streamOpts) => {
            const signal = streamOpts?.signal ?? new AbortController().signal
            const codexOpts: any = streamOpts
                ? {
                      connectionMode: (streamOpts as any).connectionMode,
                      promptCacheKey: streamOpts.promptCacheKey,
                      maxOutputTokens: streamOpts.maxOutputTokens,
                      ...(streamOpts.isSummary !== undefined
                          ? { isSummary: streamOpts.isSummary }
                          : {}),
                  }
                : undefined
            return client.stream(input, signal, codexOpts)
        },
        cancel: async () => {},
        dispose: () => {
            // no-op or client dispose
        },
    }
}

/**
 * Production agent service: validates config, freezes resources, runs AgentLoop.
 */
export function hasPriorConversationHistory(
    entries: readonly ConversationEntry[] | undefined,
): boolean {
    return Array.isArray(entries) && entries.some((entry) => entry.kind !== 'user')
}

export class CLIProxyAPIAgentService implements AgentService {
    private readonly bridge: NativeBridge
    private readonly extensionRegistry: RendererRegistry
    private readonly customCreateClient?: (
        options: any,
    ) => ProtocolClient | any
    private readonly createConnectionManager: (
        bridge: NativeBridge,
        providerId?: string,
    ) => ProtocolConnectionManager | null | undefined
    private readonly loadResources: (
        input: LoadResourceSnapshotInput,
    ) => Promise<ResourceSnapshot>
    private readonly createTools: NonNullable<
        CLIProxyAPIAgentServiceDependencies['createTools']
    >
    private readonly createLoop: (
        deps: AgentLoopDependencies,
    ) => AgentLoop
    private readonly compactFn: NonNullable<
        CLIProxyAPIAgentServiceDependencies['compact']
    >
    private readonly now: () => number
    private readonly generateId: () => string
    private readonly disposeTimeoutMs: number
    private readonly streamUpdateIntervalMs: number
    private readonly delayFn: (ms: number, signal?: AbortSignal) => Promise<void>
    private readonly agentProviderRegistry: AgentProviderRegistry

    private runtimeInfo: RuntimeInfo | null = null
    private connectionManager: ProtocolConnectionManager | null = null
    /** Per-provider root connection managers isolated within the active (baseUrl, apiKey) namespace. */
    private readonly connectionManagersByProvider = new Map<string, ProtocolConnectionManager>()
    /** Opaque namespace token for the current (baseUrl, apiKey) identity — never a key hash. */
    private connectionNamespace: string | null = null
    /** Exact auth config bound to the current namespace (for rotate-on-change). */
    private connectionAuth: { baseUrl: string; apiKey: string } | null = null
    /** FIFO abortable mutex — only covers namespace rotation critical section. */
    private readonly configMutex = new AbortableMutex()
    /** Monotonic prepare start generation (latest wins commit). */
    private prepareGeneration = 0
    /** Highest generation that successfully committed namespace/manager. */
    private committedGeneration = 0
    /** Live prepare generations still in flight (resource load or commit). */
    private readonly livePrepareGens = new Set<number>()
    /**
     * Background disposal after abort/timeout. Never reuse these managers.
     * New managers are created only after wait resolves or times out.
     */
    private readonly backgroundDisposals = new Set<Promise<void>>()
    private approvals = new ApprovalController()
    private readonly activeOps = new Map<ActiveOwnerToken, ActiveOp>()
    private disposed = false
    readonly subAgents: SubAgentHost
    private readonly childOps = new Map<
        string,
        {
            runId: string
            sessionId: string
            parentSessionId?: string
            controller: AbortController
            loop?: AgentLoop
            manager?: ProtocolConnectionManager | null
        }
    >()
    private static readonly MAX_CACHED_COMPACTION_SESSIONS = 32
    private readonly sessionWarmers = new Map<string, CacheWarmer>()
    private readonly drainingWarmers = new Set<Promise<void>>()
    private readonly sessionCachedContexts = new Map<
        string,
        {
            namespace: string
            protocolProviderId?: string
            enhancedSystemPrompt?: string
            context: CachedCompactionContext
        }
    >()
    /** Last observed redacted config-rotation dispose failure (tests / diagnostics). */
    private lastConfigDisposeError: AgentPreflightError | null = null
    /** Last successfully committed prepared snapshot (tests / diagnostics). */
    private latestSnapshot: PreparedAgentRun | null = null
    /** Last committed global subagent settings before session-scoped role/enable overrides. */
    private latestBaseSubagentsSettings: SubagentsSettings | null = null
    /** Immutable subagent configuration associated with each prepared run. */
    private readonly subAgentConfigs = new WeakMap<PreparedAgentRun, SubAgentHostConfig>()
    /** Reference counts keeping generation snapshots alive across parent runs and detached async subagents. */
    private readonly snapshotRefCounts = new WeakMap<AgentGenerationSnapshot, number>()

    private retainGenerationSnapshot(snapshot?: AgentGenerationSnapshot | null): void {
        if (!snapshot) return
        const current = this.snapshotRefCounts.get(snapshot) ?? 0
        this.snapshotRefCounts.set(snapshot, current + 1)
    }

    private async releaseGenerationSnapshot(
        snapshot?: AgentGenerationSnapshot | null,
    ): Promise<void> {
        if (!snapshot) return
        const current = this.snapshotRefCounts.get(snapshot) ?? 0
        if (current > 1) {
            this.snapshotRefCounts.set(snapshot, current - 1)
            return
        }
        this.snapshotRefCounts.delete(snapshot)
        await disposeGenerationSnapshot(snapshot)
    }
    /** Per-session locked enhanced system prompt cache. */
    private readonly sessionSystemPrompts = new Map<string, string>()
    /** Per-session custom system prompt revision keys used to invalidate stale enhanced prompt cache. */
    private readonly sessionPromptRevisions = new Map<string, string>()
    private readonly childPromptSessionsByParent = new Map<string, Set<string>>()
    private readonly sessionEvictionEpochs = new Map<string, number>()
    /** Single-flight lock preventing duplicate concurrent prompt synthesis per session. */
    private readonly inFlightPromptBuilds = new Map<string, InFlightPromptBuild>()
    /** Abort controllers for sub-agent initiated parent prompt enhancement builds. */
    private readonly pendingSubAgentPromptControllers = new Set<AbortController>()

    constructor(deps: CLIProxyAPIAgentServiceDependencies) {
        this.bridge = deps.bridge
        this.extensionRegistry =
            deps.extensionRegistry ?? agentRegistry
        this.customCreateClient = deps.createClient
        this.createConnectionManager =
            deps.createConnectionManager ??
            ((bridge: NativeBridge, providerId?: string) => {
                const provider =
                    this.extensionRegistry.getProtocolProvider(providerId) ??
                    (this.extensionRegistry !== rendererRegistry
                        ? rendererRegistry.getProtocolProvider(providerId)
                        : undefined)
                if (
                    provider &&
                    typeof (provider as any).createConnectionManager === 'function'
                ) {
                    return (provider as any).createConnectionManager(bridge)
                }
                return null
            })
        this.loadResources = deps.loadResources ?? loadResourcesFromProviders
        this.createTools =
            deps.createTools ??
            ((cwd, bridge, model, options) =>
                createToolsFromProviders({
                    cwd: cwd ?? undefined,
                    bridge,
                    model,
                    ...options,
                }))
        this.createLoop =
            deps.createLoop ?? ((loopDeps) => new AgentLoop(loopDeps))
        this.compactFn = deps.compact ?? compactConversation
        this.now = deps.now ?? (() => Date.now())
        this.generateId = deps.generateId ?? defaultId
        this.disposeTimeoutMs =
            deps.disposeTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS
        this.streamUpdateIntervalMs = Math.max(
            0,
            deps.streamUpdateIntervalMs ?? DEFAULT_STREAM_UPDATE_INTERVAL_MS,
        )
        this.delayFn = deps.delay ?? defaultDelay
        this.agentProviderRegistry = new AgentProviderRegistry({
            extensionRegistry: this.extensionRegistry,
            bridge: this.bridge,
            createClient: (options) => this.createClientInstance(options),
            createTools: this.createTools,
            loadResources: this.loadResources,
        })
        this.subAgents = new SubAgentHost({
            generateId: () => this.generateId(),
            now: () => this.now(),
            run: (request) => this.streamChildChat(request),
        })
    }

    /**
     * Create protocol client:
     * 1. Prioritize injected deps.createClient if provided.
     * 2. Otherwise get protocol provider from extension registry (defaults to codex-responses-ws).
     * 3. Fallback to new CPAClient.
     */
    private createClientInstance(
        options: any,
    ): ProtocolClient {
        if (this.customCreateClient) {
            const client = this.customCreateClient(options)
            if (client && typeof client.stream === 'function') {
                return adaptCodexClientToProtocolClient(client)
            }
            return client as ProtocolClient
        }

        const providerId = options?.protocolProviderId ?? options?.protocolProvider?.id
        const provider =
            this.extensionRegistry.getProtocolProvider(providerId) ??
            (this.extensionRegistry !== rendererRegistry
                ? rendererRegistry.getProtocolProvider(providerId)
                : undefined)
        if (provider) {
            if (typeof (provider as any).createSession === 'function') {
                const session = (provider as any).createSession(options)
                if (session && typeof session.then === 'function') {
                    return {
                        stream: async function* (input, streamOpts) {
                            const resolved = await session
                            for await (const ev of resolved.stream(input, streamOpts)) {
                                yield ev
                            }
                        },
                        cancel: async (reason) => {
                            const resolved = await session
                            await resolved.cancel(reason)
                        },
                        dispose: async () => {
                            const resolved = await session
                            await resolved.dispose?.()
                        },
                    }
                }
                return session
            }
            if (typeof (provider as any).createClient === 'function') {
                return (provider as any).createClient(options)
            }
        }

        throw new Error('No protocol provider found in contribution registry')
    }

    /** Cached runtimeInfo — fetched once per service lifetime. */
    async getRuntimeInfo(signal?: AbortSignal): Promise<RuntimeInfo> {
        this.assertNotDisposed()
        throwIfAborted(signal)
        if (this.runtimeInfo) return this.runtimeInfo
        const info = await abortablePromise(this.bridge.runtimeInfo(), signal)
        // Another prepare may have filled the cache while we awaited.
        if (!this.runtimeInfo) {
            this.runtimeInfo = info
        }
        return this.runtimeInfo
    }

    async prepare(input: AgentPrepareInput): Promise<PreparedAgentRun> {
        this.assertNotDisposed()
        const signal = input.signal
        throwIfAborted(signal)

        const gen = this.beginPrepare()
        try {
            this.assertNotDisposed()
            throwIfAborted(signal)
            const diagnostics: ResourceDiagnostic[] = []

            let baseUrl: string
            try {
                baseUrl = canonicalizeBaseUrl(input.baseUrl ?? '')
            } catch (error) {
                throw new AgentPreflightError(
                    'invalid_base_url',
                    error instanceof Error
                        ? error.message
                        : 'CLIProxyAPI base URL must be an absolute http(s) URL',
                    'agent.preflight.invalid_base_url',
                )
            }

            const apiKey = (input.apiKey ?? '').trim()
            if (!apiKey) {
                throw new AgentPreflightError(
                    'missing_api_key',
                    'CLIProxyAPI API key is required',
                    'agent.preflight.missing_api_key',
                )
            }

            // Fail-fast: different config while a stream/compact owns active
            // (including while that op is still inside ensureConnectionManager).
            this.assertActiveAllowsConfig(baseUrl, apiKey)

            const isAllEnabled = input.modelSettings?.enableAll !== false
            const applyModelSettingsOverrides = (entry: ModelCatalogEntry): ModelCatalogEntry => {
                const cfg = !isAllEnabled ? input.modelSettings?.models?.[entry.id] : undefined
                if (typeof cfg?.contextWindow === 'number' && Number.isFinite(cfg.contextWindow) && cfg.contextWindow > 0) {
                    return {
                        ...entry,
                        contextWindow: Math.floor(cfg.contextWindow),
                    }
                }
                return entry
            }

            const promptSessionId = input.sessionId?.trim()
            if (promptSessionId && input.systemPromptRevision) {
                const prevRevision = this.sessionPromptRevisions.get(promptSessionId)
                if (prevRevision !== input.systemPromptRevision) {
                    if (
                        prevRevision !== undefined ||
                        this.sessionSystemPrompts.has(promptSessionId) ||
                        this.inFlightPromptBuilds.has(promptSessionId)
                    ) {
                        this.evictSessionCache(promptSessionId)
                    }
                    this.sessionPromptRevisions.set(promptSessionId, input.systemPromptRevision)
                }
            }

            const models = (input.models ?? (input.model ? [input.model] : []))
                .map(applyModelSettingsOverrides)
            if (
                !input.resumeSubAgentsOnly &&
                input.systemPromptEnhancement?.enabled &&
                isEnhancementAppliedToModel(input.systemPromptEnhancement, input.model?.id ?? input.modelId)
            ) {
                const builderModel = resolveEnhancementModel(
                    models,
                    input.systemPromptEnhancement,
                    input.defaultModelId ?? input.modelId,
                    input.modelSettings,
                )
                if (!builderModel) {
                    const sessionId = input.sessionId?.trim()
                    let existingLockedPrompt: string | undefined
                    if (sessionId) {
                        try {
                            existingLockedPrompt =
                                await this.resolvePersistedEnhancedPrompt(
                                    sessionId,
                                    signal,
                                )
                        } catch (error) {
                            throw redactErrorWithSecrets(error, [apiKey])
                        }
                    }
                    throwIfAborted(signal)
                    this.assertNotDisposed()
                    let skipBuilderPreflight = Boolean(existingLockedPrompt)
                    if (
                        !skipBuilderPreflight &&
                        input.systemPromptEnhancement.alwaysEnhance === true
                    ) {
                        if (
                            input.isNewSession === false ||
                            (sessionId && isForkedSession(sessionId))
                        ) {
                            skipBuilderPreflight = true
                        } else if (
                            input.isNewSession !== true &&
                            sessionId &&
                            typeof input.getEntries === 'function'
                        ) {
                            try {
                                const existingEntries = await abortablePromise(
                                    Promise.resolve(input.getEntries(sessionId)),
                                    signal,
                                )
                                throwIfAborted(signal)
                                this.assertNotDisposed()
                                if (hasPriorConversationHistory(existingEntries)) {
                                    skipBuilderPreflight = true
                                }
                            } catch (error) {
                                if (
                                    signal?.aborted ||
                                    (error instanceof Error && error.name === 'AbortError')
                                ) {
                                    throw new AgentPreflightError(
                                        'aborted',
                                        'System prompt enhancement aborted',
                                        'agent.preflight.aborted',
                                    )
                                }
                                // Fail closed: keep builder preflight enforcement when history cannot be verified.
                            }
                        }
                    }
                    if (!skipBuilderPreflight) {
                        throw new AgentPreflightError(
                            'system_prompt_enhancement_no_model',
                            'No available model to build enhanced system prompt',
                            'agent.preflight.system_prompt_enhancement_no_model',
                        )
                    }
                }
            }
            const rawFound = input.model ?? models.find((entry) => entry.id === input.modelId)
            const model = rawFound ? applyModelSettingsOverrides(rawFound) : undefined
            if (!model) {
                throw new AgentPreflightError(
                    'model_not_found',
                    `Model "${input.modelId}" is not in the catalog`,
                    'agent.preflight.model_not_found',
                )
            }

            // Deep-clone + deep-freeze model so later catalog mutations cannot rewrite this run.
            const modelSnapshot = deepFreezeData(
                deepCloneData(model),
            ) as ModelCatalogEntry

            const reasoningEffort = mapReasoningEffort(
                input.reasoningLevel,
                modelSnapshot,
            )
            const speed = mapSpeed(input.speed, modelSnapshot)

            // Resource/tool loading is OUTSIDE the config mutex so a hung load
            // cannot block other prepares or rotation waiters.
            const runtime = await this.getRuntimeInfo(signal)
            throwIfAborted(signal)
            this.assertNotDisposed()
            const agentDir = buildAgentDir(runtime.userConfigDir)
            await this.ensureAgentResourceDirs(agentDir, diagnostics, signal)
            throwIfAborted(signal)
            this.assertNotDisposed()

            const projectResolution = await abortablePromise(
                this.resolveProjectPaths(
                    input.projectPath,
                    input.projectPaths,
                    diagnostics,
                ),
                signal,
            )
            throwIfAborted(signal)
            this.assertNotDisposed()
            let projectCwd = projectResolution.cwd
            let projectPaths = projectResolution.paths
            let standaloneWorkingDirectory: string | undefined
            if (
                !projectCwd &&
                typeof input.workingDirectory === 'string' &&
                input.workingDirectory.trim().length > 0
            ) {
                const candidate = input.workingDirectory.trim()
                if (isAbsolutePath(candidate)) {
                    try {
                        let stat: { isDir: boolean } | null = null
                        try {
                            stat = await abortablePromise(this.bridge.stat(candidate), signal)
                        } catch {
                            stat = null
                        }
                        if (!stat && typeof this.bridge.mkdirAll === 'function') {
                            await abortablePromise(this.bridge.mkdirAll(candidate), signal)
                            stat = await abortablePromise(this.bridge.stat(candidate), signal).catch(() => ({ isDir: true }))
                        }
                        if (stat?.isDir) {
                            standaloneWorkingDirectory = candidate
                        }
                    } catch (error) {
                        throwIfAborted(signal)
                        diagnostics.push({
                            type: 'warning',
                            message: `Working directory unavailable: ${candidate}`,
                            path: candidate,
                            resourceType: 'system',
                        })
                    }
                }
            }
            throwIfAborted(signal)
            this.assertNotDisposed()

            let worktreePolicy: WorktreeRunPolicy | undefined
            if (input.worktreePolicy) {
                try {
                    if (!projectCwd) {
                        throw new Error('Git worktree mode requires a valid projectCwd')
                    }
                    worktreePolicy = createWorktreeRunPolicy(
                        input.worktreePolicy,
                        projectCwd,
                    )
                } catch (error) {
                    throw new AgentPreflightError(
                        'invalid_worktree_policy',
                        error instanceof Error ? error.message : String(error),
                        'agent.preflight.invalid_worktree_policy',
                    )
                }
            }

            const effectiveToolCwd = projectCwd ?? standaloneWorkingDirectory
            const hasAllowedToolNames = Array.isArray(input.allowedToolNames)

            // Tools known first. If tools end up empty after a project path, treat
            // the project as invalid for resource loading (global-only) — TOCTOU-safe.
            const toolsRaw = await abortablePromise(
                this.createTools(effectiveToolCwd, this.bridge, modelSnapshot, {
                    extensionRegistry: this.extensionRegistry,
                    scheduleId: input.scheduleId,
                    sessionId: input.sessionId,
                    worktreePolicy,
                    subAgents: this.subAgents,
                    models,
                    ...(hasAllowedToolNames ? { allowedToolNames: input.allowedToolNames } : {}),
                    ...(input.preserveTitle ? { preserveTitle: true } : {}),
                    ...(input.subagentExecutionMode ? { subagentExecutionMode: input.subagentExecutionMode } : {}),
                }),
                signal,
            )
            throwIfAborted(signal)
            this.assertNotDisposed()
            if (projectCwd && toolsRaw.length === 0) {
                if (worktreePolicy) {
                    throw new AgentPreflightError(
                        'invalid_worktree_policy',
                        `Worktree coding tools unavailable for: ${projectCwd}`,
                        'agent.preflight.invalid_worktree_policy',
                    )
                }
                diagnostics.push({
                    type: 'warning',
                    message: `Project tools unavailable; using global-only resources: ${projectCwd}`,
                    path: projectCwd,
                    resourceType: 'system',
                })
                projectCwd = undefined
                projectPaths = []
            }

            const rawSubagentsSettings: SubagentsSettings =
                input.subagentsSettings ??
                this.latestBaseSubagentsSettings ??
                DEFAULT_SUBAGENT_SETTINGS
            const subagentsSettings: SubagentsSettings = {
                ...rawSubagentsSettings,
                ...(input.ensureSubagentsEnabled ? { enabled: true } : {}),
                ...(input.subagentRoles !== undefined
                    ? { roles: input.subagentRoles.map((role) => ({ ...role })) }
                    : {}),
            }

            const skillsSettings: SkillsSettings = {
                trigger: input.skillsSettings?.trigger ??
                    this.latestSnapshot?.skillsSettings?.trigger ?? DEFAULT_SKILLS_SETTINGS.trigger,
                defaultMode:
                    input.skillsSettings?.defaultMode ??
                    this.latestSnapshot?.skillsSettings?.defaultMode ??
                    DEFAULT_SKILLS_SETTINGS.defaultMode,
                skills: {
                    ...(DEFAULT_SKILLS_SETTINGS.skills ?? {}),
                    ...(this.latestSnapshot?.skillsSettings?.skills ?? {}),
                    ...(input.skillsSettings?.skills ?? {}),
                },
                pinnedSkills:
                    input.skillsSettings?.pinnedSkills ??
                    this.latestSnapshot?.skillsSettings?.pinnedSkills ??
                    DEFAULT_SKILLS_SETTINGS.pinnedSkills,
            }

            const gitSettings =
                input.gitSettings ??
                this.latestSnapshot?.gitSettings

            const effectiveToolsRaw = subagentsSettings.enabled
                ? toolsRaw
                : toolsRaw.filter((tool) => !isSubAgentToolName(tool.name))

            const mainTools = effectiveToolsRaw.filter((tool) => tool.targetAgent !== 'subagent')
            const tools = freezeTools(mainTools)
            const toolPreview = await abortablePromise(
                previewToolSetForPrompt(tools, { sessionId: input.sessionId }),
                signal,
            )
            throwIfAborted(signal)
            this.assertNotDisposed()

            // Resource snapshot once after tools are known; invalid project → cwd undefined.
            const snapshot = await abortablePromise(
                this.loadResources({
                    cwd: projectCwd,
                    projectPaths,
                    agentDir,
                    homeDir: runtime.homeDir,
                    bridge: this.bridge,
                    tools: toSystemPromptToolDescriptors(toolPreview.tools),
                    nestedTools: toSystemPromptToolDescriptors(toolPreview.nestedTools),
                    language: input.language,
                    personality: input.personality,
                    localMemoryEnabled: input.localMemoryEnabled,
                    extensionRegistry: this.extensionRegistry,
                    worktreePolicy,
                    sessionId: input.sessionId ?? undefined,
                    subagentsSettings,
                    skillsSettings,
                    gitSettings,
                    ...(input.customSystemPrompt !== undefined
                        ? { customSystemPrompt: input.customSystemPrompt }
                        : {}),
                    ...(input.appendSystemPrompt !== undefined
                        ? { appendSystemPrompt: input.appendSystemPrompt }
                        : {}),
                    ...(input.ignoreGlobalSystemFiles
                        ? { ignoreGlobalSystemFiles: true }
                        : {}),
                }),
                signal,
            )
            throwIfAborted(signal)
            this.assertNotDisposed()

            for (const diag of snapshot.diagnostics) {
                diagnostics.push(diag)
            }

            const supportsImages = modelSnapshot.input.includes('image')

            // Deep-clone + recursively freeze the whole snapshot shell (contextFiles,
            // system/append, skills body, prompts content, diagnostics).
            const frozenSnapshot = deepFreezeData(
                deepCloneData(snapshot),
            ) as ResourceSnapshot

            const generationSnapshot = await this.agentProviderRegistry.createSnapshot(
                {
                    ...input,
                    models,
                },
                {
                    bridge: this.bridge,
                    model: modelSnapshot,
                    worktreePolicy,
                    tools,
                    resources: frozenSnapshot,
                },
            )

            const prepared = Object.freeze({
                baseUrl,
                apiKey,
                model: modelSnapshot,
                ...(input.defaultModelId ? { defaultModelId: input.defaultModelId } : {}),
                models: deepFreezeData(deepCloneData(models)) as readonly ModelCatalogEntry[],
                reasoningEffort,
                speed,
                requestApproval: Boolean(input.requestApproval),
                requiredToolPolicy: input.requiredToolPolicy,
                compactionSettings: compactionSettingsFromThresholdPercent(
                    input.compactionThresholdPercent,
                ),
                fastContextCompaction: input.fastContextCompaction !== false,
                agentDir,
                projectCwd: projectCwd ?? standaloneWorkingDirectory,
                projectPaths: Object.freeze(projectPaths.slice()),
                tools,
                snapshot: frozenSnapshot,
                diagnostics: freezeDiagnostics(diagnostics),
                systemPrompt: frozenSnapshot.systemPrompt,
                supportsImages,
                // Recursive freeze of skill/prompt elements (body/content immutable).
                skills: deepFreezeData(
                    deepCloneData(frozenSnapshot.skills.slice()),
                ) as PreparedAgentRun['skills'],
                prompts: deepFreezeData(
                    deepCloneData(frozenSnapshot.prompts.slice()),
                ) as PreparedAgentRun['prompts'],
                language: input.language,
                personality: input.personality,
                protocolProviderId: input.protocolProviderId,
                subagentsSettings,
                skillsSettings,
                gitSettings,
                modelSettings: input.modelSettings
                    ? (deepFreezeData(deepCloneData(input.modelSettings)) as ModelSettingsConfig)
                    : undefined,
                ...(input.systemPromptEnhancement
                    ? {
                          systemPromptEnhancement: deepFreezeData(
                              deepCloneData(input.systemPromptEnhancement),
                          ),
                      }
                    : {}),
                ...(input.isNewSession !== undefined
                    ? { isNewSession: input.isNewSession }
                    : {}),
                ...(hasAllowedToolNames
                    ? { allowedToolNames: Object.freeze(input.allowedToolNames!.slice()) }
                    : {}),
                ...(Array.isArray(input.retryDelaysMs)
                    ? { retryDelaysMs: Object.freeze(input.retryDelaysMs.slice()) }
                    : {}),
                ...(input.retryOnAllErrors !== undefined
                    ? { retryOnAllErrors: Boolean(input.retryOnAllErrors) }
                    : {}),
                ...(input.claimToken ? { claimToken: input.claimToken } : {}),
                ...(typeof input.expectedPromptRevision === 'number'
                    ? { expectedPromptRevision: input.expectedPromptRevision }
                    : {}),
                ...(input.preserveTitle ? { preserveTitle: true } : {}),
                ...(input.subagentExecutionMode ? { subagentExecutionMode: input.subagentExecutionMode } : {}),
                ...(input.ensureSubagentsEnabled ? { ensureSubagentsEnabled: true } : {}),
                ...(input.subagentRoles !== undefined
                    ? { subagentRoles: deepFreezeData(deepCloneData(input.subagentRoles)) as readonly SubagentRole[] }
                    : {}),
                ...(worktreePolicy ? { worktreePolicy } : {}),
                generationSnapshot,
            }) as PreparedAgentRun

            // Subagents retain their full role/coding toolset even when the parent session has an allowlist.
            let subAgentToolsRaw = toolsRaw
            const subAgentCwd = projectCwd ?? standaloneWorkingDirectory
            if (
                hasAllowedToolNames &&
                subagentsSettings.enabled &&
                mainTools.some((t) => t.name === 'spawn_agent') &&
                subAgentCwd
            ) {
                subAgentToolsRaw = await abortablePromise(
                    this.createTools(subAgentCwd, this.bridge, modelSnapshot, {
                        extensionRegistry: this.extensionRegistry,
                        scheduleId: input.scheduleId,
                        sessionId: input.sessionId,
                        worktreePolicy,
                        subAgents: this.subAgents,
                        models,
                        targetAgent: 'subagent',
                    }),
                    signal,
                )
                throwIfAborted(signal)
                this.assertNotDisposed()
            }

            const subAgentConfig: SubAgentHostConfig = {
                prepared,
                codingTools: freezeTools(codingToolsOnly(subAgentToolsRaw)),
                allTools: freezeTools(subAgentToolsRaw),
                subagentsSettings,
                gitSettings,
                models: deepFreezeData(
                    deepCloneData(models),
                ) as ModelCatalogEntry[],
                extensionRegistry: this.extensionRegistry,
                executionMode: input.subagentExecutionMode ?? 'sync',
                retainSnapshot: () => this.retainGenerationSnapshot(prepared.generationSnapshot),
                releaseSnapshot: () => {
                    void this.releaseGenerationSnapshot(prepared.generationSnapshot)
                },
                getEntries: input.getEntries,
                getEnhancedSystemPrompt: (parentSessionId: string) =>
                    this.sessionSystemPrompts.get(parentSessionId),
                resolveEnhancedSystemPrompt: (
                    parentSessionId: string,
                    signal?: AbortSignal,
                ) =>
                    this.resolveSubAgentParentEnhancedPrompt(
                        prepared,
                        parentSessionId,
                        input.getEntries,
                        signal,
                    ),
                resolveSubAgentEnhancedPrompt: (
                    request: SubAgentEnhancedPromptRequest,
                    signal?: AbortSignal,
                ) =>
                    this.resolveSubAgentIndependentEnhancedPrompt(
                        prepared,
                        request,
                        signal,
                    ),
            }
            this.subAgentConfigs.set(prepared, subAgentConfig)

            // Only the namespace rotation critical section holds the config mutex.
            const release = await this.configMutex.acquire(signal)
            try {
                throwIfAborted(signal)
                this.assertNotDisposed()

                // Stale prepare (older generation while a newer one is live/committed)
                // must not overwrite latestSnapshot / namespace / manager.
                if (this.isStalePrepare(gen)) {
                    return prepared
                }

                // Re-check under rotation lock (active may have started after load).
                // Same config as the active owner → allow; different → typed reject.
                this.assertActiveAllowsConfig(baseUrl, apiKey)

                await this.ensureAuthNamespace(
                    baseUrl,
                    apiKey,
                    signal,
                    this.resolveEffectiveProtocolProviderId(prepared.protocolProviderId),
                )

                // Reconfirm after possible dispose wait.
                throwIfAborted(signal)
                this.assertNotDisposed()
                if (this.isStalePrepare(gen)) {
                    return prepared
                }

                this.committedGeneration = gen
                this.latestSnapshot = prepared
                this.latestBaseSubagentsSettings = rawSubagentsSettings
                this.subAgents.configure(subAgentConfig, input.sessionId)
                return prepared
            } finally {
                release()
            }
        } finally {
            this.endPrepare(gen)
        }
    }

    /**
     * Eagerly claims the single-active owner token, then returns an async
     * generator whose body runs ensure/loop under that owner try/finally.
     * Claiming before any await closes the concurrent prepare/stream race.
     */
    streamChat(
        input: AgentStreamChatInput | PreparedAgentRun,
    ): AsyncGenerator<AgentRunEvent> & {
        readonly generationSnapshot?: AgentGenerationSnapshot
        readonly prepared?: PreparedAgentRun
    } {
        this.assertNotDisposed()
        const normalizedInput: AgentStreamChatInput =
            'prepared' in input && input.prepared
                ? {
                      ...input,
                      runId: input.runId ?? this.generateId(),
                      sessionId: input.sessionId ?? 'default-session',
                      entries: input.entries ?? [],
                  }
                : {
                      prepared: input as PreparedAgentRun,
                      sessionId: (input as any).sessionId ?? 'default-session',
                      runId: (input as any).runId ?? this.generateId(),
                      entries: (input as any).entries ?? [],
                      userEntry: (input as any).userEntry,
                      signal: (input as any).signal,
                  }

        const { prepared, sessionId, runId } = normalizedInput
        for (const active of this.activeOps.values()) {
            if (active.sessionId === sessionId || active.runId === runId) {
                throw new AgentPreflightError(
                    'run_active',
                    `An agent run is already active (runId=${active.runId})`,
                    'agent.preflight.run_active',
                )
            }
        }

        const controller = new AbortController()
        const unlink = linkAbortSignals(normalizedInput.signal, controller)
        const token = this.claimActive({
            kind: 'stream',
            runId,
            sessionId,
            controller,
            baseUrl: prepared.baseUrl,
            apiKey: prepared.apiKey,
        })

        const generator = this.streamChatOwned(normalizedInput, token, controller, unlink)
        let bodyEntered = false
        const originalNext = generator.next.bind(generator)
        const originalReturn = generator.return.bind(generator)
        const originalThrow = generator.throw.bind(generator)

        generator.next = async (...args) => {
            bodyEntered = true
            return originalNext(...args)
        }

        generator.return = async (value) => {
            try {
                if (bodyEntered) {
                    return await originalReturn(value)
                }
                return { done: true, value }
            } finally {
                if (!bodyEntered) {
                    unlink()
                    this.subAgents.clearParentContext(sessionId, runId)
                    this.releaseActive(token)
                    await disposeGenerationSnapshot(prepared.generationSnapshot)
                }
            }
        }

        generator.throw = async (error) => {
            try {
                if (bodyEntered) {
                    return await originalThrow(error)
                }
                throw error
            } finally {
                if (!bodyEntered) {
                    unlink()
                    this.subAgents.clearParentContext(sessionId, runId)
                    this.releaseActive(token)
                    await disposeGenerationSnapshot(prepared.generationSnapshot)
                }
            }
        }

        Object.defineProperty(generator, 'generationSnapshot', {
            get: () => prepared.generationSnapshot,
            enumerable: true,
        })
        Object.defineProperty(generator, 'prepared', {
            get: () => prepared,
            enumerable: true,
        })
        return generator as AsyncGenerator<AgentRunEvent> & {
            readonly generationSnapshot?: AgentGenerationSnapshot
            readonly prepared?: PreparedAgentRun
        }
    }

    private async *streamChatOwned(
        input: AgentStreamChatInput,
        token: ActiveOwnerToken,
        controller: AbortController,
        unlink: () => void,
    ): AsyncGenerator<AgentRunEvent> {
        const { prepared, sessionId, runId } = input
        let modelInvoker: RunScopedModelInvoker | undefined
        let warmer: CacheWarmer | undefined
        this.retainGenerationSnapshot(prepared.generationSnapshot)
        let agentRunSettled = false
        let snapshotDisposed = false
        const disposeSnapshotOnce = async () => {
            if (snapshotDisposed) return
            snapshotDisposed = true
            await this.releaseGenerationSnapshot(prepared.generationSnapshot)
        }
        const maybeDisposeGenerationSnapshot = async () => {
            if (!agentRunSettled) return
            if (warmer && !warmer.isDrained) return
            await disposeSnapshotOnce()
        }
        const subAgentConfig = this.subAgentConfigs.get(prepared) ?? {
            prepared,
            codingTools: freezeTools(codingToolsOnly(prepared.tools)),
            allTools: freezeTools(prepared.tools),
            subagentsSettings: prepared.subagentsSettings,
            gitSettings: prepared.gitSettings,
            models: prepared.models ?? [prepared.model],
            extensionRegistry: this.extensionRegistry,
            executionMode: prepared.subagentExecutionMode ?? 'sync',
            retainSnapshot: () => this.retainGenerationSnapshot(prepared.generationSnapshot),
            releaseSnapshot: () => {
                void this.releaseGenerationSnapshot(prepared.generationSnapshot)
            },
            getEnhancedSystemPrompt: (parentSessionId: string) =>
                this.sessionSystemPrompts.get(parentSessionId),
            resolveEnhancedSystemPrompt: (
                parentSessionId: string,
                signal?: AbortSignal,
            ) =>
                this.resolveSubAgentParentEnhancedPrompt(
                    prepared,
                    parentSessionId,
                    () => [...input.entries],
                    signal,
                ),
            resolveSubAgentEnhancedPrompt: (
                request: SubAgentEnhancedPromptRequest,
                signal?: AbortSignal,
            ) =>
                this.resolveSubAgentIndependentEnhancedPrompt(
                    prepared,
                    request,
                    signal,
                ),
        }
        this.subAgents.setParentContext(
            {
                sessionId,
                runId,
                turnVisibility: input.turnVisibility,
                getRuntimeSettings: (input as AgentStreamChatInput).getRuntimeSettings,
            },
            subAgentConfig,
        )
        try {
            const { manager, namespace } = await this.ensureConnectionManager(
                prepared,
                controller.signal,
            )
            throwIfAborted(controller.signal)
            this.assertNotDisposed()
            if (!this.activeOps.has(token)) {
                throw createAbortError()
            }

            const effectiveProviderId = this.resolveEffectiveProtocolProviderId(
                prepared.protocolProviderId,
            )
            const client = this.createClientInstance({
                bridge: this.bridge,
                apiKey: prepared.apiKey,
                baseUrl: prepared.baseUrl,
                sessionId,
                protocolProviderId: effectiveProviderId,
                now: this.now,
                generateRequestId: this.generateId,
                connectionManager: manager ?? undefined,
                connectionNamespace: namespace,
            })

            modelInvoker = this.createRunModelInvoker(
                prepared,
                sessionId,
                controller.signal,
            )
            // Cancel previous warmer for this session so new run settings, client, and lease take effect
            this.cancelSessionWarmers(sessionId)

            const getDynamicModelSettings = (): ModelSettingsConfig | undefined => {
                const dynamic = (input as AgentStreamChatInput).getRuntimeSettings?.()
                return dynamic?.modelSettings ?? prepared.modelSettings
            }
            const resolveSessionCacheTtlMs = (modelId: string): number => {
                const modelSettings = getDynamicModelSettings()
                const isAllEnabled = modelSettings?.enableAll !== false
                const modelCfg = !isAllEnabled
                    ? modelSettings?.models?.[modelId]
                    : undefined
                const ttlSec = modelCfg?.ttl ?? modelSettings?.defaultTtl ?? 300
                return ttlSec * 1000
            }

            if (prepared.fastContextCompaction) {
                this.sessionCachedContexts.delete(sessionId)
            }

            let loop: AgentLoop | undefined
            warmer = new CacheWarmer({
                streamFn: (streamInput, opts) => {
                    const targetRecord = this.sessionCachedContexts.get(sessionId)
                    const targetContext = targetRecord?.context
                    const rawStream = client.stream(streamInput, {
                        ...opts,
                        connectionMode: 'isolated',
                        promptCacheKey: sessionId,
                    })
                    const self = this
                    return (async function* () {
                        let succeeded = false
                        for await (const event of rawStream) {
                            if (event.type === 'done') {
                                succeeded = true
                            }
                            yield event
                        }
                        if (
                            succeeded &&
                            !opts?.signal?.aborted &&
                            !controller.signal.aborted &&
                            !self.disposed &&
                            targetContext
                        ) {
                            const currentRecord = self.sessionCachedContexts.get(sessionId)
                            if (
                                currentRecord &&
                                currentRecord.context === targetContext &&
                                currentRecord.namespace === namespace &&
                                currentRecord.protocolProviderId === effectiveProviderId &&
                                currentRecord.context.modelId === streamInput.model.id
                            ) {
                                const warmedAt = self.now()
                                const expiresAt =
                                    warmedAt + resolveSessionCacheTtlMs(streamInput.model.id)
                                const refreshedContext: CachedCompactionContext = {
                                    ...currentRecord.context,
                                    lastCachedAt: warmedAt,
                                    cacheExpiresAt: expiresAt,
                                }
                                self.sessionCachedContexts.set(sessionId, {
                                    ...currentRecord,
                                    context: refreshedContext,
                                })
                                loop?.refreshCachedContext?.(
                                    targetContext,
                                    warmedAt,
                                    expiresAt,
                                )
                            }
                        }
                    })()
                },
                getMode: () => getDynamicModelSettings()?.cacheWarming?.mode ?? 'off',
                getMaxWarmingTimeMs: () =>
                    (getDynamicModelSettings()?.cacheWarming?.maxWarmingTime ?? 3600) * 1000,
                now: this.now,
                onStopped: () => {
                    void maybeDisposeGenerationSnapshot()
                },
            })
            this.sessionWarmers.set(sessionId, warmer)

            let enhancedPromptForCache: string | undefined
            loop = this.createLoop({
                client,
                approvals: this.approvals,
                now: this.now,
                generateId: this.generateId,
                compact: this.compactFn,
                extensionRegistry: this.extensionRegistry,
                middlewares: prepared.generationSnapshot?.middleware,
                hooks: prepared.generationSnapshot?.hooks,
                generationSnapshot: prepared.generationSnapshot,
                streamUpdateIntervalMs: this.streamUpdateIntervalMs,
                cloneStreamSnapshots: false,
                modelInvoker,
                resolveCacheTtlMs: resolveSessionCacheTtlMs,
                onContextChanged: () => {
                    void warmer?.cancel()
                },
                onRequestSent: (streamInput, isContextCurrent) => {
                    if (warmer) {
                        this.sessionWarmers.set(sessionId, warmer)
                    }
                    const ttlMs = resolveSessionCacheTtlMs(streamInput.model.id)
                    const replaysEnhancedPrompt =
                        enhancedPromptForCache !== undefined &&
                        streamInput.systemPrompt === enhancedPromptForCache
                    let scopeInvalidated = false
                    warmer?.start(
                        {
                            sessionId,
                            streamInput,
                            ttlMs,
                        },
                        () => {
                            if (
                                controller.signal.aborted ||
                                this.disposed ||
                                isContextCurrent?.() === false
                            ) {
                                return false
                            }
                            // Once invalidated, the generation lease may already have been released.
                            if (replaysEnhancedPrompt && !scopeInvalidated) {
                                const enhancement =
                                    input.getRuntimeSettings?.()?.systemPromptEnhancement ??
                                    prepared.systemPromptEnhancement
                                scopeInvalidated = !isEnhancementAppliedToModel(
                                    enhancement,
                                    streamInput.model.id,
                                )
                            }
                            return !scopeInvalidated
                        },
                    )
                },
                onTurnCached: (ctx) => {
                    if (
                        controller.signal.aborted ||
                        this.disposed ||
                        !this.activeOps.has(token)
                    ) {
                        return
                    }
                    if (!ctx || prepared.fastContextCompaction) {
                        this.sessionCachedContexts.delete(sessionId)
                        return
                    }
                    const nowTime = ctx.lastCachedAt ?? this.now()
                    const expiresAt =
                        ctx.cacheExpiresAt ??
                        nowTime + resolveSessionCacheTtlMs(ctx.modelId)
                    this.pruneSessionCachedContexts(nowTime)
                    this.sessionCachedContexts.delete(sessionId)
                    this.sessionCachedContexts.set(sessionId, {
                        namespace,
                        protocolProviderId: effectiveProviderId,
                        enhancedSystemPrompt: enhancedPromptForCache,
                        context: {
                            ...ctx,
                            lastCachedAt: nowTime,
                            cacheExpiresAt: expiresAt,
                        },
                    })
                    this.pruneSessionCachedContexts(nowTime)
                },
            })

            // Attach loop/client for abort() while we still own active.
            const activeRecord = this.activeOps.get(token)
            if (activeRecord && activeRecord.kind === 'stream') {
                activeRecord.loop = loop
                activeRecord.client = client
            }

            const { effectiveTools, additionalContexts } =
                await this.resolveSessionPromptInputs({
                    prepared,
                    sessionId,
                    entries: input.entries,
                    signal: controller.signal,
                })

            const resolvePromptWithOptionalRetry = async (): Promise<{
                systemPrompt: string
                isEnhanced: boolean
            }> => {
                const retryDelays = prepared.retryOnAllErrors
                    ? (prepared.retryDelaysMs ?? [])
                    : []
                let attempt = 0
                while (true) {
                    try {
                        return await this.resolveEffectiveSessionSystemPrompt({
                            prepared,
                            sessionId,
                            client,
                            entries: input.entries,
                            isNewSession: input.isNewSession,
                            additionalContexts,
                            effectiveTools,
                            signal: controller.signal,
                            onBuildChange: input.onSystemPromptBuildChange,
                        })
                    } catch (error) {
                        const aborted =
                            controller.signal.aborted ||
                            (error instanceof AgentPreflightError && error.code === 'aborted') ||
                            (error instanceof Error && error.name === 'AbortError')
                        if (aborted || attempt >= retryDelays.length) {
                            throw error
                        }
                        const delayMs = retryDelays[attempt]!
                        attempt += 1
                        await this.delayFn(delayMs, controller.signal)
                        throwIfAborted(controller.signal)
                    }
                }
            }

            const { systemPrompt: effectiveSystemPrompt, isEnhanced } =
                await resolvePromptWithOptionalRetry()
            enhancedPromptForCache = isEnhanced ? effectiveSystemPrompt : undefined

            const runInput: AgentRunInput = {
                runId,
                sessionId,
                entries: expandUserSkillEntries(
                    input.entries,
                    prepared.skills,
                ),
                userEntry: input.userEntry
                    ? expandUserEntrySkills(input.userEntry, prepared.skills)
                    : input.userEntry,
                model: prepared.model,
                systemPrompt: effectiveSystemPrompt,
                ...(enhancedPromptForCache ? { enhancedSystemPrompt: enhancedPromptForCache } : {}),
                enhancementModelIds: prepared.systemPromptEnhancement?.appliedModelIds ?? undefined,
                tools: effectiveTools,
                requestApproval: prepared.requestApproval,
                requiredToolPolicy: prepared.requiredToolPolicy,
                reasoningEffort: prepared.reasoningEffort,
                speed: prepared.speed,
                signal: controller.signal,
                cwd: prepared.projectCwd,
                compactionSettings: prepared.compactionSettings,
                fastContextCompaction: prepared.fastContextCompaction,
                ...(prepared.retryDelaysMs ? { retryDelaysMs: prepared.retryDelaysMs } : {}),
                ...(prepared.retryOnAllErrors ? { retryOnAllErrors: true } : {}),
                ...(input.turnVisibility ? { turnVisibility: input.turnVisibility } : {}),
                ...(input.compactionVisibility
                    ? { compactionVisibility: input.compactionVisibility }
                    : {}),
                ...(prepared.claimToken ? { claimToken: prepared.claimToken } : {}),
                initialCachedContext: prepared.fastContextCompaction
                    ? undefined
                    : this.getValidCachedContext(
                          sessionId,
                          namespace,
                          effectiveProviderId,
                          enhancedPromptForCache,
                      ),
                getRuntimeSettings: (input as AgentStreamChatInput).getRuntimeSettings,
                consumeSteerEntry: (input as AgentStreamChatInput).consumeSteerEntry,
                consumeSteerEntries: (input as AgentStreamChatInput).consumeSteerEntries,
            }

            const iterable = throttleAssistantUpdates(
                loop.run(runInput),
                this.streamUpdateIntervalMs,
            )
            for await (const event of iterable) {
                // Sanitize after coalescing so skipped cumulative snapshots are never cloned.
                const sanitized = sanitizeStreamEvent(event, [prepared.apiKey], controller.signal)
                if (!(sanitized instanceof Promise)) {
                    yield sanitized
                    continue
                }
                // Only detached terminal work remains. A cancelled copy must not block a new owner.
                const release = () => this.releaseActive(token)
                controller.signal.addEventListener('abort', release, { once: true })
                try {
                    const terminal = await sanitized
                    if (controller.signal.aborted) return
                    yield terminal
                } catch (error) {
                    if (controller.signal.aborted) return
                    throw error
                } finally {
                    controller.signal.removeEventListener('abort', release)
                }
            }
        } catch (error) {
            const message = redactSecrets(
                error instanceof Error
                    ? error.message
                    : String(error ?? 'stream error'),
                [prepared.apiKey],
            )
            if (error instanceof Error) {
                error.message = message
                throw error
            }
            throw new Error(message)
        } finally {
            unlink()
            this.subAgents.clearParentContext(sessionId, runId)
            this.releaseActive(token)
            await modelInvoker?.close()
            agentRunSettled = true
            warmer?.onAgentSettled()
            if (warmer?.status.state === 'inactive') {
                await warmer.waitForDrained()
            }
            await maybeDisposeGenerationSnapshot()
        }
    }

    abort(runId?: string): void {
        if (this.disposed) return
        if (runId !== undefined) {
            let matched = false
            for (const active of this.activeOps.values()) {
                if (active.runId === runId) {
                    matched = true
                    if (active.kind === 'stream' && active.loop) {
                        active.loop.abort(active.runId)
                    }
                    this.subAgents.abortAllForParent(active.sessionId)
                    this.abortChildOps(active.sessionId)
                    active.controller.abort()
                    this.approvals.abortAll(active.runId)
                    void this.cancelSessionWarmers(active.sessionId)
                }
            }
            if (!matched) {
                void this.cancelSessionWarmers(runId)
            }
        } else {
            for (const active of this.activeOps.values()) {
                if (active.kind === 'stream' && active.loop) {
                    active.loop.abort(active.runId)
                }
                this.subAgents.abortAllForParent(active.sessionId)
                active.controller.abort()
                this.approvals.abortAll(active.runId)
            }
            void this.cancelSessionWarmers()
            this.abortChildOps()
        }
    }

    approve(runId: string, toolCallId: string): boolean {
        if (this.disposed) return false
        if (!runId || !toolCallId) return false
        return this.approvals.approve(runId, toolCallId)
    }

    reject(runId: string, toolCallId: string): boolean {
        if (this.disposed) return false
        if (!runId || !toolCallId) return false
        return this.approvals.reject(runId, toolCallId)
    }

    async compact(input: AgentCompactInput): Promise<AgentCompactResult> {
        this.assertNotDisposed()
        for (const active of this.activeOps.values()) {
            if (active.sessionId === input.sessionId || active.runId === input.runId) {
                return {
                    ok: false,
                    message: `Cannot compact while run ${active.runId} is active`,
                    code: 'run_active',
                }
            }
        }

        const { prepared, sessionId, runId } = input
        const controller = new AbortController()
        const unlink = linkAbortSignals(input.signal, controller)

        // Claim active before any await (including ensureConnectionManager).
        const token = this.claimActive({
            kind: 'compact',
            runId,
            sessionId,
            controller,
            baseUrl: prepared.baseUrl,
            apiKey: prepared.apiKey,
        })

        return this.withActiveOperation(token, unlink, async () => {
            await this.cancelSessionWarmers(sessionId)
            // Scoped terminal order (Task15): agent-start → body → error|aborted → agent-end.
            const events: AgentRunEvent[] = [
                { type: 'agent-start', runId, sessionId },
                { type: 'compaction-start', runId, sessionId },
            ]

            try {
                const { manager, namespace } = await this.ensureConnectionManager(
                    prepared,
                    controller.signal,
                )
                throwIfAborted(controller.signal)
                this.assertNotDisposed()

                const effectiveProviderId = this.resolveEffectiveProtocolProviderId(
                    prepared.protocolProviderId,
                )
                const client = this.createClientInstance({
                    bridge: this.bridge,
                    apiKey: prepared.apiKey,
                    baseUrl: prepared.baseUrl,
                    sessionId,
                    protocolProviderId: effectiveProviderId,
                    now: this.now,
                    generateRequestId: this.generateId,
                    connectionManager: manager ?? undefined,
                    connectionNamespace: namespace,
                })

                if (controller.signal.aborted) {
                    events.push({ type: 'aborted', runId, sessionId })
                    events.push({ type: 'agent-end', runId, sessionId })
                    return {
                        ok: false as const,
                        message: 'Compact aborted',
                        code: 'aborted',
                        events: events.map((e) =>
                            this.sanitizeOutgoing(e, prepared.apiKey),
                        ),
                    }
                }

                const preCompactOutcome = await HookProvider.execute(
                    'PreCompact',
                    {
                        event: 'PreCompact',
                        sessionId,
                        payload: {
                            hook_event_name: 'PreCompact',
                            session_id: sessionId,
                            trigger: 'manual',
                            cwd: prepared.projectCwd ?? '',
                        },
                        signal: controller.signal,
                    },
                    {
                        hooks: prepared.generationSnapshot?.hooks,
                        extensionRegistry: this.extensionRegistry,
                    },
                )
                if (!preCompactOutcome.continue) {
                    events.push({ type: 'agent-end', runId, sessionId })
                    return {
                        ok: false as const,
                        message:
                            preCompactOutcome.stopReason ??
                            'Compaction blocked by hook',
                        code: 'blocked',
                        events: events.map((e) =>
                            this.sanitizeOutgoing(e, prepared.apiKey),
                        ),
                    }
                }

                const appliesToModel = isEnhancementAppliedToModel(
                    prepared.systemPromptEnhancement,
                    prepared.model.id,
                )
                let persistedSessionPrompt = appliesToModel
                    ? await this.resolvePersistedEnhancedPrompt(sessionId, controller.signal)
                    : undefined
                if (
                    appliesToModel &&
                    !persistedSessionPrompt &&
                    prepared.systemPromptEnhancement?.enabled &&
                    prepared.systemPromptEnhancement.alwaysEnhance !== true
                ) {
                    const promptInputs = await this.resolveSessionPromptInputs({
                        prepared,
                        sessionId,
                        entries: input.entries,
                        signal: controller.signal,
                    })
                    const effectivePrompt = await this.resolveEffectiveSessionSystemPrompt({
                        prepared,
                        sessionId,
                        client,
                        entries: input.entries,
                        additionalContexts: promptInputs.additionalContexts,
                        effectiveTools: promptInputs.effectiveTools,
                        signal: controller.signal,
                        onBuildChange: input.onSystemPromptBuildChange,
                    })
                    persistedSessionPrompt = effectivePrompt.isEnhanced
                        ? effectivePrompt.systemPrompt
                        : undefined
                }
                const cachedContext = prepared.fastContextCompaction
                    ? undefined
                    : this.getValidCachedContext(
                          sessionId,
                          namespace,
                          effectiveProviderId,
                          persistedSessionPrompt,
                      )

                const result = await this.compactFn(
                    expandUserSkillEntries(input.entries, prepared.skills),
                    {
                        client,
                        model: prepared.model,
                        sessionId,
                        reasoningEffort: prepared.reasoningEffort,
                        speed: prepared.speed,
                        fastContextCompaction: prepared.fastContextCompaction,
                        trigger: 'manual',
                        ...(persistedSessionPrompt
                            ? { sessionSystemPrompt: persistedSessionPrompt }
                            : {}),
                        cachedContext,
                        signal: controller.signal,
                        customInstructions: input.customInstructions,
                        force: true,
                        now: this.now,
                        generateId: this.generateId,
                    },
                )
                this.sessionCachedContexts.delete(sessionId)

                if (controller.signal.aborted) {
                    events.push({ type: 'aborted', runId, sessionId })
                    events.push({ type: 'agent-end', runId, sessionId })
                    return {
                        ok: false as const,
                        message: 'Compact aborted',
                        code: 'aborted',
                        events: events.map((e) =>
                            this.sanitizeOutgoing(e, prepared.apiKey),
                        ),
                    }
                }

                const entry =
                    result.entry && input.compactionVisibility
                        ? { ...result.entry, visibility: input.compactionVisibility }
                        : result.entry
                const authoritative: readonly ConversationEntry[] = result.entries
                    ? result.entries.map((item) =>
                          entry && item.kind === 'compaction' && item.id === entry.id
                              ? entry
                              : item,
                      )
                    : [...input.entries, entry]

                if (entry) {
                    await HookProvider.execute(
                        'PostCompact',
                        {
                            event: 'PostCompact',
                            sessionId,
                            payload: {
                                hook_event_name: 'PostCompact',
                                session_id: sessionId,
                                trigger: 'manual',
                                cwd: prepared.projectCwd ?? '',
                            },
                            signal: controller.signal,
                        },
                        {
                            hooks: prepared.generationSnapshot?.hooks,
                            extensionRegistry: this.extensionRegistry,
                        },
                    )
                }

                events.push({
                    type: 'compaction-end',
                    runId,
                    sessionId,
                    entry,
                })
                events.push({
                    type: 'agent-end',
                    runId,
                    sessionId,
                    entries: authoritative,
                })

                return {
                    ok: true as const,
                    entry,
                    events: events.map((e) =>
                        this.sanitizeOutgoing(e, prepared.apiKey),
                    ),
                }
            } catch (error) {
                const aborted =
                    controller.signal.aborted ||
                    (error instanceof AgentPreflightError &&
                        error.code === 'aborted') ||
                    (error instanceof Error &&
                        (error.name === 'AbortError' ||
                            /abort/i.test(error.message)))
                if (aborted) {
                    events.push({ type: 'aborted', runId, sessionId })
                    events.push({ type: 'agent-end', runId, sessionId })
                    return {
                        ok: false as const,
                        message: 'Compact aborted',
                        code: 'aborted',
                        events: events.map((e) =>
                            this.sanitizeOutgoing(e, prepared.apiKey),
                        ),
                    }
                }
                const preflightCode =
                    error instanceof AgentPreflightError
                        ? error.code
                        : undefined
                const message = redactSecrets(
                    error instanceof Error
                        ? error.message
                        : String(error ?? 'compact failed'),
                    [prepared.apiKey],
                )
                events.push({
                    type: 'error',
                    runId,
                    sessionId,
                    message,
                    ...(preflightCode ? { preflightCode } : {}),
                })
                events.push({ type: 'agent-end', runId, sessionId })
                return {
                    ok: false as const,
                    message,
                    code: preflightCode ?? 'compact_failed',
                    events: events.map((e) =>
                        this.sanitizeOutgoing(e, prepared.apiKey),
                    ),
                }
            } finally {
                await disposeGenerationSnapshot(prepared.generationSnapshot)
            }
        })
    }

    private async *streamChildChat(
        request: SubAgentRunRequest,
    ): AsyncGenerator<AgentRunEvent> {
        this.assertNotDisposed()
        const prepared = request.prepared

        const controller = new AbortController()
        const unlink = linkAbortSignals(request.signal, controller)
        const effectiveProviderId = this.resolveEffectiveProtocolProviderId(
            prepared.protocolProviderId,
        )
        // Child runs must not reuse the parent's session socket / namespace.
        // A dedicated manager keeps the child's model on its own upstream connection.
        const manager = this.createConnectionManager(this.bridge, effectiveProviderId) ?? null
        const namespace = this.generateId()
        let modelInvoker: RunScopedModelInvoker | undefined
        const op = {
            runId: request.runId,
            sessionId: request.sessionId,
            parentSessionId: request.parentSessionId,
            controller,
            manager,
        }
        this.childOps.set(request.runId, op)
        try {
            throwIfAborted(controller.signal)
            this.assertNotDisposed()
            const client = this.createClientInstance({
                bridge: this.bridge,
                apiKey: prepared.apiKey,
                baseUrl: prepared.baseUrl,
                sessionId: request.sessionId,
                protocolProviderId: effectiveProviderId,
                isSubAgent: true,
                now: this.now,
                generateRequestId: this.generateId,
                connectionManager: manager ?? undefined,
                connectionNamespace: namespace,
            })
            modelInvoker = this.createRunModelInvoker(
                prepared,
                request.sessionId,
                controller.signal,
            )
            const loop = this.createLoop({
                client,
                approvals: this.approvals,
                now: this.now,
                generateId: this.generateId,
                compact: this.compactFn,
                extensionRegistry: this.extensionRegistry,
                middlewares: prepared.generationSnapshot?.middleware,
                hooks: prepared.generationSnapshot?.hooks,
                generationSnapshot: prepared.generationSnapshot,
                streamUpdateIntervalMs: this.streamUpdateIntervalMs,
                cloneStreamSnapshots: false,
                modelInvoker,
            })
            const tracked = this.childOps.get(request.runId)
            if (tracked) {
                tracked.loop = loop
            }

            const iterable = throttleAssistantUpdates(
                loop.run({
                    runId: request.runId,
                    sessionId: request.sessionId,
                    entries: request.entries,
                    userEntry: request.userEntry,
                    model: request.model,
                    systemPrompt: request.systemPrompt,
                    enhancedSystemPrompt: request.enhancedSystemPrompt,
                    enhancementModelIds: request.prepared.systemPromptEnhancement?.appliedModelIds ?? undefined,
                    developerPrompt: request.developerPrompt,
                    tools: request.tools as AgentTool[],
                    requestApproval: false,
                    requiredToolPolicy: prepared.requiredToolPolicy,
                    reasoningEffort:
                        request.reasoningEffort ??
                        resolveChildReasoning(
                            request.model,
                            prepared.reasoningEffort,
                        ),
                    speed: request.speed ?? prepared.speed,
                    signal: controller.signal,
                    cwd: prepared.projectCwd,
                    compactionSettings: prepared.compactionSettings,
                    fastContextCompaction: prepared.fastContextCompaction,
                    getRuntimeSettings: request.getRuntimeSettings,
                }),
                this.streamUpdateIntervalMs,
            )
            for await (const event of iterable) {
                const sanitized = sanitizeStreamEvent(event, [prepared.apiKey], controller.signal)
                if (!(sanitized instanceof Promise)) {
                    yield sanitized
                    continue
                }
                let terminal: AgentRunEvent
                try {
                    terminal = await sanitized
                } catch (error) {
                    if (controller.signal.aborted && event.type === 'agent-end') {
                        // Child runs have no separate idle broadcast. Close both adapters without a partial snapshot.
                        yield { type: 'agent-end', sessionId: request.sessionId, runId: request.runId }
                    }
                    throw error
                }
                yield terminal
            }
        } finally {
            unlink()
            this.childOps.delete(request.runId)
            await modelInvoker?.close()
            if (manager && typeof manager.dispose === 'function') {
                try {
                    await manager.dispose()
                } catch {
                    // observe dispose failures; never leave unhandled rejections
                }
            }
        }
    }

    private createRunModelInvoker(
        prepared: PreparedAgentRun,
        parentSessionId: string,
        runSignal: AbortSignal,
    ): RunScopedModelInvoker {
        const pinnedProvider = prepared.generationSnapshot?.protocolProvider
        const allowedModels = prepared.models ?? prepared.generationSnapshot?.models ?? [prepared.model]
        return new RunScopedModelInvoker({
            runSignal,
            sessionId: parentSessionId,
            allowedModels,
            generateId: this.generateId,
            now: this.now,
            sanitizeError: (error) => {
                // Plugin-facing invocation errors are credential-opaque. Do not
                // disclose arbitrary transport messages or account-specific URLs.
                const sanitized = new Error(error instanceof Error && error.name === 'AbortError'
                    ? 'Isolated model invocation aborted'
                    : 'Isolated model invocation failed')
                sanitized.name = error instanceof Error ? error.name : 'Error'
                return sanitized
            },
            createSession: async ({ invocationId }) => {
                this.assertNotDisposed()
                const providerId = prepared.protocolProviderId
                const manager = pinnedProvider && typeof (pinnedProvider as any).createConnectionManager === 'function'
                    ? (pinnedProvider as any).createConnectionManager(this.bridge) ?? null
                    : this.customCreateClient
                        ? this.createConnectionManager(this.bridge, providerId) ?? null
                        : null
                const options = {
                    bridge: this.bridge,
                    apiKey: prepared.apiKey,
                    baseUrl: prepared.baseUrl,
                    sessionId: `${parentSessionId}:isolated:${invocationId}`,
                    protocolProviderId: providerId,
                    isSubAgent: true,
                    now: this.now,
                    generateRequestId: this.generateId,
                    connectionManager: manager ?? undefined,
                    connectionNamespace: this.generateId(),
                }
                try {
                    let session: ProtocolSession
                    if (this.customCreateClient) {
                        session = this.createClientInstance(options)
                    } else if (pinnedProvider && typeof pinnedProvider.createSession === 'function') {
                        session = await pinnedProvider.createSession(options)
                    } else if (pinnedProvider && typeof pinnedProvider.createClient === 'function') {
                        session = await pinnedProvider.createClient(options) as unknown as ProtocolSession
                    } else {
                        throw new Error('Prepared protocol provider cannot create isolated session')
                    }
                    return {
                        session,
                        dispose: async () => {
                            if (manager && typeof manager.dispose === 'function') await manager.dispose()
                        },
                    }
                } catch (error) {
                    if (manager && typeof manager.dispose === 'function') {
                        try { await manager.dispose() } catch { /* preserve creation error */ }
                    }
                    throw error
                }
            },
        })
    }

    private resolveEffectiveProtocolProviderId(
        explicitProviderId?: string,
    ): string | undefined {
        if (explicitProviderId) return explicitProviderId
        const provider =
            this.extensionRegistry.getProtocolProvider(undefined) ??
            agentRegistry.getProtocolProvider(undefined)
        return provider?.id
    }

    private pruneSessionCachedContexts(nowTime = this.now()): void {
        for (const [sid, record] of this.sessionCachedContexts.entries()) {
            const expiresAt = record.context.cacheExpiresAt
            if (
                typeof expiresAt === 'number' &&
                Number.isFinite(expiresAt) &&
                nowTime >= expiresAt
            ) {
                this.sessionCachedContexts.delete(sid)
            }
        }
        while (
            this.sessionCachedContexts.size >
            CLIProxyAPIAgentService.MAX_CACHED_COMPACTION_SESSIONS
        ) {
            const oldestKey = this.sessionCachedContexts.keys().next().value
            if (oldestKey === undefined) break
            this.sessionCachedContexts.delete(oldestKey)
        }
    }

    private getValidCachedContext(
        sessionId: string,
        expectedNamespace: string,
        expectedProviderId: string | undefined,
        expectedEnhancedPrompt: string | undefined,
    ): CachedCompactionContext | undefined {
        const nowTime = this.now()
        this.pruneSessionCachedContexts(nowTime)
        const record = this.sessionCachedContexts.get(sessionId)
        if (!record) return undefined
        if (
            record.namespace !== expectedNamespace ||
            record.protocolProviderId !== expectedProviderId ||
            record.enhancedSystemPrompt !== expectedEnhancedPrompt ||
            (expectedEnhancedPrompt !== undefined && record.context.systemPrompt !== expectedEnhancedPrompt)
        ) {
            this.sessionCachedContexts.delete(sessionId)
            return undefined
        }
        return record.context
    }

    private trackChildPromptSession(parentSessionId: string, childSessionId: string): void {
        if (!parentSessionId || !childSessionId || parentSessionId === childSessionId) return
        let tracked = this.childPromptSessionsByParent.get(parentSessionId)
        if (!tracked) {
            tracked = new Set<string>()
            this.childPromptSessionsByParent.set(parentSessionId, tracked)
        }
        tracked.add(childSessionId)
    }

    private bumpSessionEvictionEpoch(sessionId: string): void {
        this.sessionEvictionEpochs.set(
            sessionId,
            (this.sessionEvictionEpochs.get(sessionId) ?? 0) + 1,
        )
    }

    prepareSubAgentResume(
        _sessionId: string,
        prepared: PreparedAgentRun,
    ): { config?: SubAgentHostConfig; release: () => void } {
        const config = this.subAgentConfigs.get(prepared)
        this.retainGenerationSnapshot(prepared.generationSnapshot)
        let released = false
        return {
            config,
            release: () => {
                if (released) return
                released = true
                void this.releaseGenerationSnapshot(prepared.generationSnapshot)
            },
        }
    }

    evictSessionCache(sessionId: string): void {
        if (!sessionId) return
        this.bumpSessionEvictionEpoch(sessionId)
        this.sessionSystemPrompts.delete(sessionId)
        this.sessionCachedContexts.delete(sessionId)
        const inFlight = this.inFlightPromptBuilds.get(sessionId)
        if (inFlight) {
            this.inFlightPromptBuilds.delete(sessionId)
            inFlight.controller.abort()
        }
        clearForkedSessionPromptState(sessionId)
        const childSessionIds = this.childPromptSessionsByParent.get(sessionId)
        if (childSessionIds) {
            this.childPromptSessionsByParent.delete(sessionId)
            for (const childId of childSessionIds) {
                this.bumpSessionEvictionEpoch(childId)
                this.sessionSystemPrompts.delete(childId)
                this.sessionCachedContexts.delete(childId)
                const childInFlight = this.inFlightPromptBuilds.get(childId)
                if (childInFlight) {
                    this.inFlightPromptBuilds.delete(childId)
                    childInFlight.controller.abort()
                }
            }
        }
    }

    private getActiveInFlightPromptBuild(
        sessionId: string,
    ): InFlightPromptBuild | undefined {
        const entry = this.inFlightPromptBuilds.get(sessionId)
        if (!entry) return undefined
        if (entry.controller.signal.aborted) {
            this.inFlightPromptBuilds.delete(sessionId)
            return undefined
        }
        return entry
    }

    private awaitInFlightPromptBuild(
        sessionId: string,
        entry: InFlightPromptBuild,
        signal?: AbortSignal,
    ): Promise<string> {
        if (signal?.aborted) {
            // Cancel orphaned single-flight builds when a pre-aborted caller leaves no active waiters.
            if (entry.activeWaiters.size === 0) {
                if (this.inFlightPromptBuilds.get(sessionId) === entry) {
                    this.inFlightPromptBuilds.delete(sessionId)
                }
                entry.controller.abort()
            }
            return Promise.reject(
                new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                ),
            )
        }
        const waiterToken = Symbol('prompt-build-waiter')
        entry.activeWaiters.add(waiterToken)

        return new Promise<string>((resolve, reject) => {
            let settled = false
            const releaseWaiter = (): void => {
                entry.activeWaiters.delete(waiterToken)
                signal?.removeEventListener('abort', onAbort)
            }
            const onAbort = (): void => {
                if (settled) return
                settled = true
                releaseWaiter()
                // Only cancel the shared synthesis controller when all active waiters have aborted.
                if (entry.activeWaiters.size === 0) {
                    if (this.inFlightPromptBuilds.get(sessionId) === entry) {
                        this.inFlightPromptBuilds.delete(sessionId)
                    }
                    entry.controller.abort()
                }
                reject(
                    new AgentPreflightError(
                        'aborted',
                        'System prompt enhancement aborted',
                        'agent.preflight.aborted',
                    ),
                )
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            entry.promise.then(
                (built) => {
                    if (settled) return
                    settled = true
                    releaseWaiter()
                    resolve(built)
                },
                (err: unknown) => {
                    if (settled) return
                    settled = true
                    releaseWaiter()
                    reject(err)
                },
            )
        })
    }

    private async resolveSessionPromptInputs(params: {
        prepared: PreparedAgentRun
        sessionId: string
        entries: readonly ConversationEntry[]
        signal?: AbortSignal
    }): Promise<{
        effectiveTools: AgentTool[]
        additionalContexts: string[]
    }> {
        const { prepared, sessionId, entries, signal } = params
        const baseTools = prepared.tools as AgentTool[]
        const hasSessionTitleTool = baseTools.some(
            (t) => t.name === SET_SESSION_TITLE_TOOL_NAME,
        )
        const titleAllowedByPolicy =
            !Array.isArray(prepared.allowedToolNames) ||
            prepared.allowedToolNames.includes(SET_SESSION_TITLE_TOOL_NAME)
        let effectiveTools: AgentTool[] = baseTools
        if (!hasSessionTitleTool && titleAllowedByPolicy) {
            const titleFactory =
                this.extensionRegistry.getToolFactory(
                    SET_SESSION_TITLE_TOOL_NAME,
                ) ??
                (this.extensionRegistry !== rendererRegistry
                    ? rendererRegistry.getToolFactory(SET_SESSION_TITLE_TOOL_NAME)
                    : undefined)
            if (titleFactory) {
                const dynamicTitleTool = await titleFactory.create({
                    platform: 'darwin',
                    services: {} as any,
                    sessionId,
                    ...(prepared.preserveTitle ? { preserveTitle: true } : {}),
                })
                if (dynamicTitleTool) {
                    effectiveTools = [dynamicTitleTool, ...baseTools]
                }
            }
        }
        const isResume = entries.some((entry) => entry.kind === 'assistant')
        const additionalContexts: string[] = []
        try {
            const sessionStartOutcome = await HookProvider.execute(
                'SessionStart',
                {
                    event: 'SessionStart',
                    sessionId,
                    payload: {
                        hook_event_name: 'SessionStart',
                        session_id: sessionId,
                        cwd: prepared.projectCwd ?? '',
                        model: prepared.model.id,
                        permission_mode: prepared.requestApproval ? 'default' : 'bypassPermissions',
                        source: isResume ? 'resume' : 'startup',
                    },
                    signal,
                },
                {
                    hooks: prepared.generationSnapshot?.hooks,
                    extensionRegistry: this.extensionRegistry,
                },
            )
            if (sessionStartOutcome.additionalContexts && sessionStartOutcome.additionalContexts.length > 0) {
                additionalContexts.push(...sessionStartOutcome.additionalContexts)
            }
        } catch {
            // Fail open on session-start hook error
        }
        return { effectiveTools, additionalContexts }
    }

    private async resolvePersistedEnhancedPrompt(
        sessionId: string,
        signal?: AbortSignal,
        isStale?: () => boolean,
    ): Promise<string | undefined> {
        if (signal?.aborted) {
            throw new AgentPreflightError(
                'aborted',
                'System prompt enhancement aborted',
                'agent.preflight.aborted',
            )
        }
        const startEpoch = this.sessionEvictionEpochs.get(sessionId) ?? 0
        const cached = this.sessionSystemPrompts.get(sessionId)
        if (cached) {
            return cached
        }
        const inFlight = this.getActiveInFlightPromptBuild(sessionId)
        if (inFlight) {
            return await this.awaitInFlightPromptBuild(sessionId, inFlight, signal)
        }
        try {
            await abortablePromise(waitForForkedSessionPrompt(sessionId), signal)
        } catch (error) {
            if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
                throw new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                )
            }
            throw new AgentPreflightError(
                'system_prompt_enhancement_failed',
                error instanceof Error ? error.message : String(error ?? 'Failed to copy forked system prompt'),
                'agent.preflight.system_prompt_enhancement_failed',
            )
        }
        if (
            (this.sessionEvictionEpochs.get(sessionId) ?? 0) !== startEpoch ||
            isStale?.()
        ) {
            throw new AgentPreflightError(
                'session_gone',
                'Session was evicted during system prompt resolution',
                'agent.preflight.session_gone',
            )
        }
        if (typeof this.bridge.SessionGetSystemPrompt === 'function') {
            let persisted: string | null | undefined
            try {
                persisted = await abortablePromise(
                    this.bridge.SessionGetSystemPrompt(sessionId),
                    signal,
                )
            } catch (error) {
                if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
                    throw new AgentPreflightError(
                        'aborted',
                        'System prompt enhancement aborted',
                        'agent.preflight.aborted',
                    )
                }
                throw new AgentPreflightError(
                    'system_prompt_enhancement_failed',
                    error instanceof Error ? error.message : String(error ?? 'Failed to load persisted session system prompt'),
                    'agent.preflight.system_prompt_enhancement_failed',
                )
            }
            if (
                (this.sessionEvictionEpochs.get(sessionId) ?? 0) !== startEpoch ||
                isStale?.()
            ) {
                throw new AgentPreflightError(
                    'session_gone',
                    'Session was evicted during system prompt resolution',
                    'agent.preflight.session_gone',
                )
            }
            if (typeof persisted === 'string' && persisted.length > 0) {
                this.sessionSystemPrompts.set(sessionId, persisted)
                return persisted
            }
        }
        return undefined
    }

    private async synthesizeAndPersistEnhancedPrompt(params: {
        prepared: PreparedAgentRun
        sessionId: string
        client: ProtocolClient
        entries?: readonly ConversationEntry[]
        additionalContexts: readonly string[]
        effectiveTools: readonly AgentTool[]
        signal: AbortSignal
        mutableCoreOverride?: string
        verbatimContextOverride?: string
        requiredToolNamesOverride?: readonly string[]
        targetModel?: ModelCatalogEntry
        targetReasoningEffort?: string
        skipDynamicTitleAugment?: boolean
        persistOptions?: SessionSetSystemPromptOptions
    }): Promise<string> {
        const {
            prepared,
            sessionId,
            client,
            entries = [],
            additionalContexts,
            effectiveTools,
            signal,
            mutableCoreOverride,
            verbatimContextOverride,
            requiredToolNamesOverride,
            targetModel,
            targetReasoningEffort,
            skipDynamicTitleAugment = false,
            persistOptions,
        } = params
        const startEpoch = this.sessionEvictionEpochs.get(sessionId) ?? 0
        try {
            const enhancement = prepared.systemPromptEnhancement!
            const builderModel = resolveEnhancementModel(
                prepared.models ?? [prepared.model],
                enhancement,
                prepared.defaultModelId ?? prepared.model.id,
                prepared.modelSettings,
            )
            if (!builderModel) {
                throw new AgentPreflightError(
                    'system_prompt_enhancement_no_model',
                    'No available model to build enhanced system prompt',
                    'agent.preflight.system_prompt_enhancement_no_model',
                )
            }

            const toolPreview = await previewToolSetForPrompt(effectiveTools, { sessionId })
            if (signal.aborted) {
                throw new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                )
            }

            let mutableCore =
                mutableCoreOverride ??
                prepared.snapshot.mutableCoreSystemPrompt ??
                prepared.systemPrompt
            if (!skipDynamicTitleAugment) {
                const hasTitleTool =
                    toolPreview.tools.some((tool) => tool.name === SET_SESSION_TITLE_TOOL_NAME) ||
                    toolPreview.nestedTools.some((tool) => tool.name === SET_SESSION_TITLE_TOOL_NAME)
                if (
                    hasTitleTool &&
                    !mutableCore.includes(CONDITIONAL_TITLE_GUIDELINE) &&
                    !mutableCore.includes('call the title tool')
                ) {
                    mutableCore += `\n\n${CONDITIONAL_TITLE_GUIDELINE}`
                }
            }
            if (additionalContexts.length > 0) {
                mutableCore += `\n\n${additionalContexts.join('\n\n')}`
            }

            const effectiveModel = targetModel ?? prepared.model
            const effectiveReasoningEffort =
                'targetReasoningEffort' in params
                    ? targetReasoningEffort
                    : prepared.reasoningEffort
            const middlewares =
                prepared.generationSnapshot?.middleware ??
                this.extensionRegistry.getProtocolMiddlewares()
            if (middlewares.some((mw) => typeof mw.onRequest === 'function')) {
                const pipeline = new ProtocolMiddlewarePipeline(middlewares)
                const probed = await pipeline.executeRequest(
                    {
                        model: effectiveModel,
                        systemPrompt: mutableCore,
                        entries: [...entries],
                        tools: toolPreview.tools.map((t) => ({
                            name: t.name,
                            description: t.description,
                            parameters: t.parameters,
                        })),
                        reasoningEffort: effectiveReasoningEffort,
                        speed: prepared.speed,
                        seed: {
                            id: this.generateId(),
                            sessionId,
                            createdAt: this.now(),
                            kind: 'assistant',
                            model: effectiveModel.id,
                            content: [],
                            status: 'streaming',
                            stopReason: 'pending',
                        },
                    },
                    { signal },
                )
                if (signal.aborted) {
                    throw new AgentPreflightError(
                        'aborted',
                        'System prompt enhancement aborted',
                        'agent.preflight.aborted',
                    )
                }
                if (typeof probed.systemPrompt === 'string' && probed.systemPrompt.length > 0) {
                    mutableCore = probed.systemPrompt
                }
            }

            let built = await synthesizeEnhancedSystemPrompt({
                client,
                model: builderModel,
                mutableCorePrompt: mutableCore,
                verbatimContextPrompt:
                    verbatimContextOverride ?? prepared.snapshot.verbatimContextPrompt ?? '',
                enhancement,
                requiredToolNames:
                    requiredToolNamesOverride ?? toolPreview.tools.map((tool) => tool.name),
                requiredCwd:
                    prepared.projectCwd && mutableCore.includes(prepared.projectCwd)
                        ? prepared.projectCwd
                        : undefined,
                hadGitSection: Boolean(prepared.gitSettings),
                sessionId,
                signal,
                generateId: this.generateId,
                now: this.now,
            })

            if (signal.aborted) {
                throw new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                )
            }

            try {
                if ((this.sessionEvictionEpochs.get(sessionId) ?? 0) !== startEpoch) {
                    throw new AgentPreflightError(
                        'session_gone',
                        'Session prompt cache was invalidated during synthesis',
                        'agent.preflight.session_gone',
                    )
                }
                if (typeof this.bridge.SessionSetSystemPrompt === 'function') {
                    if (signal.aborted) {
                        throw new AgentPreflightError(
                            'aborted',
                            'System prompt enhancement aborted',
                            'agent.preflight.aborted',
                        )
                    }
                    const effectivePersistOptions =
                        typeof prepared.expectedPromptRevision === 'number'
                            ? { ...persistOptions, expectedPromptRevision: prepared.expectedPromptRevision }
                            : persistOptions
                    const saved = effectivePersistOptions
                        ? await this.bridge.SessionSetSystemPrompt(sessionId, built, effectivePersistOptions)
                        : await this.bridge.SessionSetSystemPrompt(sessionId, built)
                    if (saved === false || signal.aborted) {
                        throw new AgentPreflightError(
                            signal.aborted ? 'aborted' : 'session_gone',
                            signal.aborted
                                ? 'System prompt enhancement aborted'
                                : 'Session was removed during system prompt enhancement',
                            signal.aborted ? 'agent.preflight.aborted' : 'agent.preflight.session_gone',
                        )
                    }
                    if (typeof this.bridge.SessionGetSystemPrompt === 'function') {
                        const authoritative = await this.bridge.SessionGetSystemPrompt(sessionId)
                        if (!authoritative) throw new Error('Persisted enhanced system prompt is unavailable')
                        built = authoritative
                    }
                }
            } catch (error) {
                if (error instanceof AgentPreflightError && (error.code === 'aborted' || error.code === 'session_gone')) throw error
                if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
                    throw new AgentPreflightError('aborted', 'System prompt enhancement aborted', 'agent.preflight.aborted')
                }
                throw new AgentPreflightError(
                    'system_prompt_enhancement_failed',
                    error instanceof Error ? error.message : String(error),
                    'agent.preflight.system_prompt_enhancement_failed',
                )
            }
            if (signal.aborted) {
                throw new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                )
            }
            if ((this.sessionEvictionEpochs.get(sessionId) ?? 0) !== startEpoch) {
                throw new AgentPreflightError(
                    'session_gone',
                    'Session prompt cache was invalidated during synthesis',
                    'agent.preflight.session_gone',
                )
            }
            this.sessionSystemPrompts.set(sessionId, built)
            return built
        } catch (error) {
            throw redactErrorWithSecrets(error, [prepared.apiKey])
        }
    }

    private async resolveSubAgentParentEnhancedPrompt(
        prepared: PreparedAgentRun,
        parentSessionId: string,
        getEntries?: (sessionId: string) => Promise<ConversationEntry[]> | ConversationEntry[],
        signal?: AbortSignal,
    ): Promise<string | undefined> {
        try {
            if (signal?.aborted) {
                throw new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                )
            }
            const existing = await this.resolvePersistedEnhancedPrompt(
                parentSessionId,
                signal,
            )
            if (existing) {
                return existing
            }
            if (!prepared.systemPromptEnhancement?.enabled) {
                return undefined
            }
            this.assertNotDisposed()
            if (signal?.aborted) {
                throw new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                )
            }

            const inFlight = this.getActiveInFlightPromptBuild(parentSessionId)
            if (inFlight) {
                return await this.awaitInFlightPromptBuild(
                    parentSessionId,
                    inFlight,
                    signal,
                )
            }

            const buildController = new AbortController()
            this.pendingSubAgentPromptControllers.add(buildController)
            const buildPromise = (async (): Promise<string> => {
                try {
                    const entries = getEntries ? await getEntries(parentSessionId) : []
                    throwIfAborted(buildController.signal)
                    this.assertNotDisposed()

                    const { manager, namespace } = await this.ensureConnectionManager(
                        prepared,
                        buildController.signal,
                    )
                    throwIfAborted(buildController.signal)
                    this.assertNotDisposed()

                    const effectiveProviderId = this.resolveEffectiveProtocolProviderId(
                        prepared.protocolProviderId,
                    )
                    const client = this.createClientInstance({
                        bridge: this.bridge,
                        apiKey: prepared.apiKey,
                        baseUrl: prepared.baseUrl,
                        sessionId: parentSessionId,
                        protocolProviderId: effectiveProviderId,
                        now: this.now,
                        generateRequestId: this.generateId,
                        connectionManager: manager ?? undefined,
                        connectionNamespace: namespace,
                    })

                    const { effectiveTools, additionalContexts } =
                        await this.resolveSessionPromptInputs({
                            prepared,
                            sessionId: parentSessionId,
                            entries,
                            signal: buildController.signal,
                        })
                    throwIfAborted(buildController.signal)

                    const built = await this.synthesizeAndPersistEnhancedPrompt({
                        prepared,
                        sessionId: parentSessionId,
                        client,
                        entries,
                        additionalContexts,
                        effectiveTools,
                        signal: buildController.signal,
                    })
                    if (!built.trim()) {
                        throw new AgentPreflightError(
                            'system_prompt_enhancement_failed',
                            'Enhanced system prompt is unavailable for sub-agent execution',
                            'agent.preflight.system_prompt_enhancement_failed',
                        )
                    }
                    return built
                } catch (error) {
                    throw redactErrorWithSecrets(error, [prepared.apiKey])
                }
            })()
            observePromise(buildPromise)

            const entry: InFlightPromptBuild = {
                promise: buildPromise,
                controller: buildController,
                activeWaiters: new Set(),
            }
            this.inFlightPromptBuilds.set(parentSessionId, entry)
            const cleanup = (): void => {
                this.pendingSubAgentPromptControllers.delete(buildController)
                if (this.inFlightPromptBuilds.get(parentSessionId) === entry) {
                    this.inFlightPromptBuilds.delete(parentSessionId)
                }
            }
            void buildPromise.then(cleanup, cleanup)

            return await this.awaitInFlightPromptBuild(parentSessionId, entry, signal)
        } catch (error) {
            throw redactErrorWithSecrets(error, [prepared.apiKey])
        }
    }

    private async resolveSubAgentIndependentEnhancedPrompt(
        prepared: PreparedAgentRun,
        request: SubAgentEnhancedPromptRequest,
        signal?: AbortSignal,
    ): Promise<string | undefined> {
        try {
            if (signal?.aborted) {
                throw new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                )
            }
            const parentEvictionEpoch =
                this.sessionEvictionEpochs.get(request.parentSessionId) ?? 0
            const childEvictionEpoch =
                this.sessionEvictionEpochs.get(request.childSessionId) ?? 0
            const isEvicted = (): boolean =>
                (this.sessionEvictionEpochs.get(request.parentSessionId) ?? 0) !==
                    parentEvictionEpoch ||
                (this.sessionEvictionEpochs.get(request.childSessionId) ?? 0) !==
                    childEvictionEpoch
            this.trackChildPromptSession(request.parentSessionId, request.childSessionId)

            const existingChild = await this.resolvePersistedEnhancedPrompt(
                request.childSessionId,
                signal,
                isEvicted,
            )
            if (isEvicted()) {
                throw new AgentPreflightError(
                    'session_gone',
                    'Parent session was evicted during sub-agent system prompt resolution',
                    'agent.preflight.session_gone',
                )
            }
            if (existingChild) {
                return existingChild
            }
            if (!request.isNewSession) {
                // Continuations (send_message / resumeSubAgent) never synthesize a new prompt;
                // fall back read-only to an already-persisted parent prompt for legacy sub-agents.
                return await this.resolvePersistedEnhancedPrompt(
                    request.parentSessionId,
                    signal,
                    isEvicted,
                )
            }
            if (!prepared.systemPromptEnhancement?.enabled) {
                return undefined
            }
            this.assertNotDisposed()
            if (signal?.aborted) {
                throw new AgentPreflightError(
                    'aborted',
                    'System prompt enhancement aborted',
                    'agent.preflight.aborted',
                )
            }

            const inFlight = this.getActiveInFlightPromptBuild(request.childSessionId)
            if (inFlight) {
                const waited = await this.awaitInFlightPromptBuild(
                    request.childSessionId,
                    inFlight,
                    signal,
                )
                this.trackChildPromptSession(request.parentSessionId, request.childSessionId)
                return waited
            }

            const buildController = new AbortController()
            this.pendingSubAgentPromptControllers.add(buildController)
            this.trackChildPromptSession(request.parentSessionId, request.childSessionId)
            const buildPromise = (async (): Promise<string> => {
                try {
                    const promptCtx = await request.buildPromptContext()
                    throwIfAborted(buildController.signal)
                    this.assertNotDisposed()

                    const { manager, namespace } = await this.ensureConnectionManager(
                        prepared,
                        buildController.signal,
                    )
                    throwIfAborted(buildController.signal)
                    this.assertNotDisposed()

                    const effectiveProviderId = this.resolveEffectiveProtocolProviderId(
                        prepared.protocolProviderId,
                    )
                    const client = this.createClientInstance({
                        bridge: this.bridge,
                        apiKey: prepared.apiKey,
                        baseUrl: prepared.baseUrl,
                        sessionId: request.childSessionId,
                        protocolProviderId: effectiveProviderId,
                        now: this.now,
                        generateRequestId: this.generateId,
                        connectionManager: manager ?? undefined,
                        connectionNamespace: namespace,
                    })

                    const built = await this.synthesizeAndPersistEnhancedPrompt({
                        prepared,
                        sessionId: request.childSessionId,
                        client,
                        entries: promptCtx.entries,
                        additionalContexts: [],
                        effectiveTools: promptCtx.effectiveTools,
                        signal: buildController.signal,
                        mutableCoreOverride: promptCtx.mutableCoreSystemPrompt,
                        verbatimContextOverride: promptCtx.verbatimContextPrompt,
                        requiredToolNamesOverride: promptCtx.requiredToolNames,
                        targetModel: request.model,
                        targetReasoningEffort: request.reasoningEffort,
                        skipDynamicTitleAugment: true,
                        persistOptions: {
                            isSubagent: true,
                            parentSessionId: request.parentSessionId,
                        },
                    })
                    if (!built.trim()) {
                        throw new AgentPreflightError(
                            'system_prompt_enhancement_failed',
                            'Enhanced system prompt is unavailable for sub-agent execution',
                            'agent.preflight.system_prompt_enhancement_failed',
                        )
                    }
                    return built
                } catch (error) {
                    throw redactErrorWithSecrets(error, [prepared.apiKey])
                }
            })()
            observePromise(buildPromise)

            const entry: InFlightPromptBuild = {
                promise: buildPromise,
                controller: buildController,
                activeWaiters: new Set(),
            }
            this.inFlightPromptBuilds.set(request.childSessionId, entry)
            const cleanup = (): void => {
                this.pendingSubAgentPromptControllers.delete(buildController)
                if (this.inFlightPromptBuilds.get(request.childSessionId) === entry) {
                    this.inFlightPromptBuilds.delete(request.childSessionId)
                }
            }
            void buildPromise.then(cleanup, cleanup)

            return await this.awaitInFlightPromptBuild(request.childSessionId, entry, signal)
        } catch (error) {
            throw redactErrorWithSecrets(error, [prepared.apiKey])
        }
    }

    private async resolveEffectiveSessionSystemPrompt(params: {
        prepared: PreparedAgentRun
        sessionId: string
        client: ProtocolClient
        entries?: readonly ConversationEntry[]
        isNewSession?: boolean
        additionalContexts: readonly string[]
        effectiveTools: readonly AgentTool[]
        signal: AbortSignal
        onBuildChange?: (active: boolean) => void
    }): Promise<{ systemPrompt: string; isEnhanced: boolean }> {
        const {
            prepared,
            sessionId,
            client,
            entries,
            isNewSession,
            additionalContexts,
            effectiveTools,
            signal,
        } = params

        const enhancement = prepared.systemPromptEnhancement
        const appliesToModel = isEnhancementAppliedToModel(enhancement, prepared.model.id)
        if (appliesToModel) {
            const existing = await this.resolvePersistedEnhancedPrompt(sessionId, signal)
            if (existing) {
                return { systemPrompt: existing, isEnhanced: true }
            }
        }
        if (signal.aborted) {
            throw new AgentPreflightError(
                'aborted',
                'System prompt enhancement aborted',
                'agent.preflight.aborted',
            )
        }

        const skipExistingSessionBuild =
            enhancement?.alwaysEnhance === true &&
            (isNewSession === false ||
                prepared.isNewSession === false ||
                isForkedSession(sessionId) ||
                hasPriorConversationHistory(entries))
        if (!appliesToModel || !enhancement?.enabled || skipExistingSessionBuild) {
            const titleAllowedByPolicy =
                !Array.isArray(prepared.allowedToolNames) ||
                prepared.allowedToolNames.includes(SET_SESSION_TITLE_TOOL_NAME)
            let fallback = titleAllowedByPolicy
                ? augmentSystemPromptForSessionTitle(prepared.systemPrompt)
                : prepared.systemPrompt
            if (additionalContexts.length > 0) {
                fallback += '\n\n' + additionalContexts.join('\n\n')
            }
            return { systemPrompt: fallback, isEnhanced: false }
        }

        const inFlight = this.getActiveInFlightPromptBuild(sessionId)
        if (inFlight) {
            const built = await this.awaitInFlightPromptBuild(
                sessionId,
                inFlight,
                signal,
            )
            return { systemPrompt: built, isEnhanced: true }
        }
        if (signal.aborted) {
            throw new AgentPreflightError(
                'aborted',
                'System prompt enhancement aborted',
                'agent.preflight.aborted',
            )
        }

        params.onBuildChange?.(true)
        try {
            throwIfAborted(signal)
            const buildController = new AbortController()
            const buildPromise = this.synthesizeAndPersistEnhancedPrompt({
                prepared,
                sessionId,
                client,
                entries,
                additionalContexts,
                effectiveTools,
                signal: buildController.signal,
            })
            observePromise(buildPromise)

            const entry: InFlightPromptBuild = {
                promise: buildPromise,
                controller: buildController,
                activeWaiters: new Set(),
            }
            this.inFlightPromptBuilds.set(sessionId, entry)
            const cleanup = (): void => {
                if (this.inFlightPromptBuilds.get(sessionId) === entry) {
                    this.inFlightPromptBuilds.delete(sessionId)
                }
            }
            void buildPromise.then(cleanup, cleanup)

            const built = await this.awaitInFlightPromptBuild(sessionId, entry, signal)
            return { systemPrompt: built, isEnhanced: true }
        } finally {
            params.onBuildChange?.(false)
        }
    }

    private abortChildOps(parentSessionId?: string): void {
        for (const child of this.childOps.values()) {
            if (parentSessionId !== undefined && child.parentSessionId !== parentSessionId) {
                continue
            }
            if (child.loop) {
                child.loop.abort(child.runId)
            }
            child.controller.abort()
            if (child.manager) {
                void this.trackBackgroundDispose(child.manager, [
                    this.latestSnapshot?.apiKey ?? '',
                ])
            }
        }
    }

    async dispose(): Promise<void> {
        if (this.disposed) return
        this.disposed = true
        // Abort queued rotation waiters so dispose cannot hang forever.
        this.configMutex.close(
            new AgentPreflightError(
                'disposed',
                'CLIProxyAPIAgentService has been disposed',
                'agent.preflight.disposed',
            ),
        )
        this.subAgents.abortAll()
        this.subAgents.setParentContext(null)
        for (const controller of this.pendingSubAgentPromptControllers) {
            controller.abort()
        }
        this.pendingSubAgentPromptControllers.clear()
        this.abortChildOps()
        for (const active of this.activeOps.values()) {
            if (active.kind === 'stream' && active.loop) {
                active.loop.abort(active.runId)
            }
            active.controller.abort()
            this.approvals.abortAll(active.runId)
        }
        this.activeOps.clear()
        this.approvals.abortAll()
        this.sessionCachedContexts.clear()
        this.sessionSystemPrompts.clear()
        this.sessionPromptRevisions.clear()
        this.childPromptSessionsByParent.clear()
        this.sessionEvictionEpochs.clear()
        for (const entry of this.inFlightPromptBuilds.values()) {
            entry.controller.abort()
        }
        this.inFlightPromptBuilds.clear()
        await this.cancelSessionWarmers()
        while (this.drainingWarmers.size > 0) {
            await Promise.allSettled(Array.from(this.drainingWarmers))
        }
        if (this.connectionManager || this.connectionManagersByProvider.size > 0) {
            const managersToDispose = new Set<ProtocolConnectionManager>(
                this.connectionManagersByProvider.values(),
            )
            if (this.connectionManager) {
                managersToDispose.add(this.connectionManager)
            }
            this.connectionManagersByProvider.clear()
            this.connectionManager = null
            this.connectionNamespace = null
            this.connectionAuth = null
            for (const manager of managersToDispose) {
                if (typeof manager.dispose === 'function') {
                    try {
                        await manager.dispose()
                    } catch {
                        // observe dispose failures; never leave unhandled rejections
                    }
                }
            }
        }
        this.latestSnapshot = null
        this.latestBaseSubagentsSettings = null
        this.runtimeInfo = null
    }

    getApprovalController(): ApprovalController {
        return this.approvals
    }

    getCacheWarmer(sessionId: string): CacheWarmer | undefined {
        return this.sessionWarmers.get(sessionId)
    }

    async cancelSessionWarmers(sessionId?: string): Promise<void> {
        if (typeof sessionId === 'string' && sessionId.length > 0) {
            const warmer = this.sessionWarmers.get(sessionId)
            if (warmer) {
                this.sessionWarmers.delete(sessionId)
                const drainPromise = warmer.cancel()
                this.drainingWarmers.add(drainPromise)
                try {
                    await drainPromise
                } finally {
                    this.drainingWarmers.delete(drainPromise)
                }
            }
        } else {
            const warmers = Array.from(this.sessionWarmers.values())
            this.sessionWarmers.clear()
            const drainPromises = warmers.map((w) => w.cancel())
            for (const p of drainPromises) {
                this.drainingWarmers.add(p)
            }
            try {
                await Promise.allSettled(drainPromises)
            } finally {
                for (const p of drainPromises) {
                    this.drainingWarmers.delete(p)
                }
            }
        }
    }

    /** Test helper: whether a run is currently active. */
    get isActive(): boolean {
        return this.activeOps.size > 0
    }

    /** Test helper: current active kind when present. */
    get activeKind(): 'stream' | 'compact' | null {
        const first = this.activeOps.values().next().value
        return first?.kind ?? null
    }

    private beginPrepare(): number {
        const gen = this.prepareGeneration + 1
        this.prepareGeneration = gen
        this.livePrepareGens.add(gen)
        return gen
    }

    private endPrepare(gen: number): void {
        this.livePrepareGens.delete(gen)
    }

    /**
     * A prepare is stale when a newer generation already committed, or a newer
     * prepare is still live (will take ownership of namespace commit).
     */
    private isStalePrepare(gen: number): boolean {
        if (gen < this.committedGeneration) {
            return true
        }
        for (const live of this.livePrepareGens) {
            if (live > gen) {
                return true
            }
        }
        return false
    }

    private authMatches(baseUrl: string, apiKey: string): boolean {
        return (
            this.connectionAuth !== null &&
            this.connectionAuth.baseUrl === baseUrl &&
            this.connectionAuth.apiKey === apiKey
        )
    }

    /**
     * Rotate/install the connection manager for exact (baseUrl, apiKey), isolated per providerId
     * so concurrent sessions on different protocol providers never dispose each other's sockets.
     * Must be called while holding configMutex.
     */
    private async ensureAuthNamespace(
        baseUrl: string,
        apiKey: string,
        signal?: AbortSignal,
        providerId?: string,
    ): Promise<{ manager: ProtocolConnectionManager | null; namespace: string }> {
        this.assertNotDisposed()
        throwIfAborted(signal)

        const authChanged = !this.authMatches(baseUrl, apiKey)
        const providerKey = providerId ?? ''

        // Same exact auth & already-created provider manager: reuse without disposing anything.
        if (
            !authChanged &&
            this.connectionNamespace &&
            this.connectionManagersByProvider.has(providerKey)
        ) {
            const existing = this.connectionManagersByProvider.get(providerKey) ?? null
            this.connectionManager = existing
            return {
                manager: existing,
                namespace: this.connectionNamespace,
            }
        }

        if (authChanged && (this.connectionManager || this.connectionManagersByProvider.size > 0)) {
            const previousManagers = new Set<ProtocolConnectionManager>(
                this.connectionManagersByProvider.values(),
            )
            if (this.connectionManager) {
                previousManagers.add(this.connectionManager)
            }
            const previousApiKey = this.connectionAuth?.apiKey ?? ''
            // Drop refs immediately so nothing reuses the disposing managers.
            this.connectionManagersByProvider.clear()
            this.connectionManager = null
            this.connectionNamespace = null
            this.connectionAuth = null

            const disposePromise = Promise.all(
                Array.from(previousManagers).map((mgr) =>
                    this.trackBackgroundDispose(mgr, [apiKey, previousApiKey]),
                ),
            ).then(() => undefined)

            // Abortable + bounded wait. On abort: throw (caller releases mutex);
            // disposal keeps running in the background. On timeout: proceed to
            // install a fresh manager without reusing `previous`.
            await this.waitForDisposeBounded(disposePromise, signal)
            throwIfAborted(signal)
            this.assertNotDisposed()
        }

        if (!this.connectionNamespace || authChanged) {
            // Opaque service-assigned token — never a hash of the API key.
            this.connectionNamespace = this.generateId()
            this.sessionCachedContexts.clear()
            this.connectionAuth = { baseUrl, apiKey }
        }

        let manager = this.connectionManagersByProvider.get(providerKey) ?? null
        if (!this.connectionManagersByProvider.has(providerKey)) {
            manager = this.createConnectionManager(this.bridge, providerId) ?? null
            if (manager) {
                this.connectionManagersByProvider.set(providerKey, manager)
            }
            if (!this.connectionAuth) {
                this.connectionAuth = { baseUrl, apiKey }
            }
        }
        this.connectionManager = manager
        return {
            manager,
            namespace: this.connectionNamespace,
        }
    }

    /**
     * Start manager.dispose in the background, redact failures, never unhandled.
     */
    private trackBackgroundDispose(
        manager: ProtocolConnectionManager | null | undefined,
        secrets: readonly string[],
    ): Promise<void> {
        if (!manager || typeof manager.dispose !== 'function') {
            return Promise.resolve()
        }
        const disposePromise = Promise.resolve()
            .then(() => manager.dispose())
            .then(
                () => undefined,
                (error: unknown) => {
                    const redacted = new AgentPreflightError(
                        'connection_dispose_failed',
                        redactSecrets(
                            error instanceof Error
                                ? error.message
                                : String(error ?? 'connection dispose failed'),
                            secrets,
                        ),
                        'agent.preflight.connection_dispose_failed',
                    )
                    this.lastConfigDisposeError = redacted
                },
            )
            .finally(() => {
                this.backgroundDisposals.delete(disposePromise)
            })
        this.backgroundDisposals.add(disposePromise)
        return disposePromise
    }

    /**
     * Wait for dispose up to disposeTimeoutMs, abortable via signal.
     * Returns when dispose completes or timeout elapses (caller may continue).
     * Abort rejects without cancelling the underlying dispose.
     */
    private async waitForDisposeBounded(
        disposePromise: Promise<void>,
        signal?: AbortSignal,
    ): Promise<'completed' | 'timeout'> {
        throwIfAborted(signal)

        return new Promise<'completed' | 'timeout'>((resolve, reject) => {
            let settled = false
            const finish = (result: 'completed' | 'timeout'): void => {
                if (settled) return
                settled = true
                cleanup()
                resolve(result)
            }
            const fail = (error: unknown): void => {
                if (settled) return
                settled = true
                cleanup()
                reject(error)
            }
            const onAbort = (): void => {
                fail(createAbortError())
            }
            const cleanup = (): void => {
                signal?.removeEventListener('abort', onAbort)
            }
            signal?.addEventListener('abort', onAbort)

            void disposePromise.then(
                () => finish('completed'),
                () => finish('completed'),
            )
            void this.delayFn(this.disposeTimeoutMs, signal).then(
                () => finish('timeout'),
                (error: unknown) => {
                    // Delay abort only matters if dispose has not finished.
                    fail(error)
                },
            )
        })
    }

    /**
     * Ensure a connection manager bound to the exact (baseUrl, apiKey) identity.
     * Mutex only wraps the rotation critical section.
     */
    private async ensureConnectionManager(
        prepared: PreparedAgentRun,
        signal?: AbortSignal,
    ): Promise<{ manager: ProtocolConnectionManager | null; namespace: string }> {
        const release = await this.configMutex.acquire(signal)
        try {
            return await this.ensureAuthNamespace(
                prepared.baseUrl,
                prepared.apiKey,
                signal,
                this.resolveEffectiveProtocolProviderId(prepared.protocolProviderId),
            )
        } finally {
            release()
        }
    }

    /** Test helper: last observed redacted config-dispose error. */
    get observedConfigDisposeError(): AgentPreflightError | null {
        return this.lastConfigDisposeError
    }

    /** Test helper: last committed prepared snapshot (null if none / disposed). */
    get committedSnapshot(): PreparedAgentRun | null {
        return this.latestSnapshot
    }

    /** Test helper: current opaque connection namespace (null when none). */
    get currentConnectionNamespace(): string | null {
        return this.connectionNamespace
    }

    /** Test helper: current committed auth identity (apiKey present for exact compare tests). */
    get currentConnectionAuth(): { baseUrl: string; apiKey: string } | null {
        return this.connectionAuth
    }

    private assertNotDisposed(): void {
        if (this.disposed) {
            throw new AgentPreflightError(
                'disposed',
                'CLIProxyAPIAgentService has been disposed',
                'agent.preflight.disposed',
            )
        }
    }

    /**
     * Atomically claim the single-active owner slot. Must run before any await
     * on stream/compact paths so concurrent prepare rotation / second ops see it.
     */
    private claimActive(
        op: Omit<ActiveStream, 'token' | 'loop' | 'client'> | Omit<ActiveCompact, 'token'>,
    ): ActiveOwnerToken {
        this.assertNotDisposed()
        for (const active of this.activeOps.values()) {
            if (active.sessionId === op.sessionId || active.runId === op.runId) {
                throw new AgentPreflightError(
                    'run_active',
                    `An agent run is already active (runId=${active.runId})`,
                    'agent.preflight.run_active',
                )
            }
        }
        this.assertActiveAllowsConfig(op.baseUrl, op.apiKey)
        const token: ActiveOwnerToken = Symbol(`active-${op.kind}`)
        if (op.kind === 'stream') {
            this.activeOps.set(token, {
                kind: 'stream',
                token,
                runId: op.runId,
                sessionId: op.sessionId,
                controller: op.controller,
                baseUrl: op.baseUrl,
                apiKey: op.apiKey,
            })
        } else {
            this.activeOps.set(token, {
                kind: 'compact',
                token,
                runId: op.runId,
                sessionId: op.sessionId,
                controller: op.controller,
                baseUrl: op.baseUrl,
                apiKey: op.apiKey,
            })
        }
        return token
    }

    /** Only the owning token may clear active (never a newer op). */
    private releaseActive(token: ActiveOwnerToken): void {
        this.activeOps.delete(token)
    }

    /**
     * Run an already-claimed active op body. All awaits after claim must live
     * inside this helper so ensure/iterator failures always release the owner.
     */
    private async withActiveOperation<T>(
        token: ActiveOwnerToken,
        unlink: () => void,
        run: () => Promise<T>,
    ): Promise<T> {
        try {
            return await run()
        } finally {
            unlink()
            this.releaseActive(token)
        }
    }

    /**
     * While an op owns active, only the same exact (baseUrl, apiKey) may prepare.
     * Compared against the active owner's intended auth (not connectionAuth),
     * so mid-ensure rotation still allows same-config prepare and rejects others.
     */
    private assertActiveAllowsConfig(baseUrl: string, apiKey: string): void {
        for (const active of this.activeOps.values()) {
            if (
                active.baseUrl !== baseUrl ||
                active.apiKey !== apiKey
            ) {
                throw new AgentPreflightError(
                    'config_change_during_run',
                    'Cannot change API configuration while a run is active',
                    'agent.preflight.config_change_during_run',
                )
            }
        }
    }

    private sanitizeOutgoing(
        event: AgentRunEvent,
        apiKey: string,
    ): AgentRunEvent {
        return sanitizeEvent(event, [apiKey])
    }

    private async ensureAgentResourceDirs(
        agentDir: string,
        diagnostics: ResourceDiagnostic[],
        signal?: AbortSignal,
    ): Promise<void> {
        for (const name of ['skills', 'prompts']) {
            const dir = joinPath(agentDir, name)
            try {
                await abortablePromise(this.bridge.mkdirAll(dir), signal)
            } catch (error) {
                throwIfAborted(signal)
                diagnostics.push({
                    type: 'warning',
                    message: `Could not create agent resource directory: ${error instanceof Error ? error.message : String(error)}`,
                    path: dir,
                    resourceType: name === 'skills' ? 'skill' : 'prompt',
                })
            }
        }
    }

    private async resolveProjectPaths(
        projectPath: string | null | undefined,
        projectPaths: readonly string[] | null | undefined,
        diagnostics: ResourceDiagnostic[],
    ): Promise<{ cwd?: string; paths: string[] }> {
        const requested: string[] = []
        const seen = new Set<string>()
        for (const path of [projectPath, ...(projectPaths ?? [])]) {
            if (typeof path !== 'string' || !path || seen.has(path)) continue
            seen.add(path)
            requested.push(path)
        }

        const paths: string[] = []
        for (const path of requested) {
            if (!isAbsolutePath(path)) {
                diagnostics.push({
                    type: 'warning',
                    message: `Project path is not absolute; path ignored: ${path}`,
                    path,
                    resourceType: 'system',
                })
                continue
            }

            try {
                const stat = await this.bridge.stat(path)
                if (!stat.isDir) {
                    diagnostics.push({
                        type: 'warning',
                        message: `Project path is not a directory; path ignored: ${path}`,
                        path,
                        resourceType: 'system',
                    })
                    continue
                }
                paths.push(path)
            } catch {
                diagnostics.push({
                    type: 'warning',
                    message: `Project path does not exist; path ignored: ${path}`,
                    path,
                    resourceType: 'system',
                })
            }
        }

        return {
            cwd: paths[0],
            paths,
        }
    }
}
