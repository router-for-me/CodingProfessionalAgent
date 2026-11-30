/**
 * Codex Responses event stream parser.
 * Maps wire events into AssistantStreamEvent updates and a final AssistantEntry.
 */

import type {
    AssistantEntry,
    AssistantStreamEvent,
    ContentBlock,
    StopReason,
    Usage,
} from '@cpa/plugin-api'
import { parseStreamingJson } from './streamingJson'
import { DegenerationDetector } from './degenerationDetector.js'

const CLOSED_BEFORE_COMPLETED = 'Codex stream closed before response.completed'

/** Default hard cap on streamed tool call argument JSON size (128 KB). */
export const DEFAULT_MAX_TOOL_ARGUMENT_CHARS = 131_072
/** Hard cap on streamed tool call argument JSON size for file-content tools (1 MB). */
export const FILE_CONTENT_MAX_TOOL_ARGUMENT_CHARS = 1_048_576
const FILE_CONTENT_TOOL_NAMES = new Set(['write', 'edit'])

export function resolveMaxToolArgumentChars(toolName: string): number {
    return FILE_CONTENT_TOOL_NAMES.has(toolName.toLowerCase())
        ? FILE_CONTENT_MAX_TOOL_ARGUMENT_CHARS
        : DEFAULT_MAX_TOOL_ARGUMENT_CHARS
}

function createDegenerationError(toolName?: string): Error {
    const suffix = toolName ? ` (tool: ${toolName})` : ''
    const error = new Error(
        `Model output degenerated into a repetition loop${suffix}`,
    ) as Error & { code: string }
    error.code = 'MODEL_DEGENERATION_ABORTED'
    return error
}

function createToolArgumentsTooLargeError(
    toolName: string,
    actualChars: number,
    maxChars: number,
): Error {
    const error = new Error(
        `Tool call arguments exceeded maximum size limit of ${maxChars} chars (got ${actualChars} chars, tool: ${toolName || 'unknown'})`,
    ) as Error & { code: string }
    error.code = 'TOOL_ARGUMENTS_TOO_LARGE'
    return error
}

function createInvalidToolArgumentsError(detail: string): Error {
    const error = new Error(`Invalid tool call arguments: ${detail}`) as Error & {
        code: string
    }
    error.code = 'INVALID_TOOL_CALL_ARGUMENTS'
    return error
}

function assertToolArgumentsWithinLimit(toolName: string, length: number): void {
    const maxChars = resolveMaxToolArgumentChars(toolName)
    if (length > maxChars) {
        throw createToolArgumentsTooLargeError(toolName, length, maxChars)
    }
}

type TextBlock = Extract<ContentBlock, { type: 'text' }>
type ThinkingBlock = Extract<ContentBlock, { type: 'thinking' }>
type ToolCallBlock = Extract<ContentBlock, { type: 'toolCall' }>

type OutputSlot =
    | {
          type: 'text'
          block: TextBlock
          contentIndex: number
          degenerationDetector: DegenerationDetector
      }
    | { type: 'thinking'; block: ThinkingBlock; contentIndex: number }
    | {
          type: 'toolCall'
          block: ToolCallBlock
          contentIndex: number
          /** Streaming scratch buffer — never persisted on content blocks. */
          partialJson: string
          /** True once arguments were strictly validated and finalized via output_item.done. */
          argumentsValidated: boolean
          degenerationDetector: DegenerationDetector
      }

interface WireUsage {
    input_tokens?: number
    output_tokens?: number
    total_tokens?: number
    input_tokens_details?: { cached_tokens?: number }
    output_tokens_details?: { reasoning_tokens?: number }
}

interface WireResponse {
    id?: string
    status?: string
    usage?: WireUsage
    error?: { code?: string; message?: string }
    incomplete_details?: { reason?: string }
    /** Wire response.output items when present on terminal events. */
    output?: unknown[]
}

export interface ParseCodexTerminalMeta {
    type: 'completed' | 'incomplete' | 'failed'
    responseId?: string
    /** Deep-cloned wire items for previous_response_id continuation. */
    responseOutput: unknown[]
}

export interface ParseCodexEventsOptions {
    /** Optional terminal metadata collector; does not change the public return type. */
    onTerminal?: (meta: ParseCodexTerminalMeta) => void
}

function deepCloneJson<T>(value: T): T {
    if (typeof globalThis.structuredClone === 'function') {
        return globalThis.structuredClone(value)
    }
    return JSON.parse(JSON.stringify(value)) as T
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined
}

function parseCompositeToolId(id: string): { callId: string; itemId: string } {
    const separator = id.indexOf('|')
    if (separator < 0) {
        return { callId: id, itemId: '' }
    }
    return {
        callId: id.slice(0, separator),
        itemId: id.slice(separator + 1),
    }
}

function matchesTerminalFunctionCall(
    slotId: string,
    candidate: Record<string, unknown>,
): boolean {
    if (!slotId || candidate.type !== 'function_call') {
        return false
    }
    const slotParsed = parseCompositeToolId(slotId)
    const candCallId = asString(candidate.call_id) ?? ''
    const candItemId = asString(candidate.id) ?? ''
    if (!candCallId && !candItemId) {
        return false
    }
    if (slotParsed.callId && candCallId && slotParsed.callId !== candCallId) {
        return false
    }
    if (slotParsed.itemId && candItemId && slotParsed.itemId !== candItemId) {
        return false
    }
    return (
        (slotParsed.callId.length > 0 && slotParsed.callId === candCallId) ||
        (slotParsed.itemId.length > 0 && slotParsed.itemId === candItemId)
    )
}

function encodeTextSignatureV1(id: string, phase?: string): string {
    const payload: { v: 1; id: string; phase?: string } = { v: 1, id }
    if (phase === 'commentary' || phase === 'final_answer') {
        payload.phase = phase
    }
    return JSON.stringify(payload)
}

function emptyUsage(): Usage {
    return {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        totalTokens: 0,
        costKnown: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
}

function mapUsage(wire: WireUsage | undefined): Usage {
    const usage = emptyUsage()
    if (!wire) return usage
    const cachedTokens = wire.input_tokens_details?.cached_tokens || 0
    usage.input = (wire.input_tokens || 0) - cachedTokens
    usage.output = wire.output_tokens || 0
    usage.cacheRead = cachedTokens
    usage.cacheWrite = 0
    usage.reasoning = wire.output_tokens_details?.reasoning_tokens || 0
    usage.totalTokens = wire.total_tokens || 0
    return usage
}

function mapStopReason(status: string | undefined): StopReason {
    switch (status) {
        case 'completed':
            return 'stop'
        case 'incomplete':
            return 'length'
        case 'failed':
        case 'cancelled':
            return 'error'
        case 'in_progress':
        case 'queued':
            return 'stop'
        default:
            return 'stop'
    }
}

function clearPartialState(output: AssistantEntry, slots: Map<number, OutputSlot>): void {
    slots.clear()
    for (const block of output.content) {
        if (block && typeof block === 'object' && 'partialJson' in block) {
            delete (block as { partialJson?: unknown }).partialJson
        }
    }
}

function parseFinalToolArguments(raw: string): Record<string, unknown> {
    let parsed: unknown
    try {
        parsed = JSON.parse(raw || '{}')
    } catch (cause) {
        const message =
            cause instanceof Error ? cause.message : 'expected strict JSON object'
        throw createInvalidToolArgumentsError(message)
    }
    if (!isRecord(parsed)) {
        throw createInvalidToolArgumentsError('expected strict JSON object')
    }
    return parsed
}

function markError(output: AssistantEntry, message: string): void {
    output.status = 'error'
    output.stopReason = 'error'
    output.errorMessage = message
}

function jsonIdentity(value: Record<string, unknown>): string {
    try {
        return JSON.stringify(value)
    } catch {
        return ''
    }
}

function appendAnnotation(output: AssistantEntry, value: Record<string, unknown>): void {
    const annotation = deepCloneJson(value)
    const identity = jsonIdentity(annotation)
    const existing = [...(output.annotations ?? [])]
    if (!existing.some((item) => jsonIdentity(item) === identity)) {
        if (existing.length >= 256) throw new Error('Response annotation limit exceeded')
        existing.push(annotation)
        output.annotations = existing
    }
}

const CITATION_TYPES = new Set([
    'citation',
    'url_citation',
    'web_search_result_location',
])

/** Collect citation records from OpenAI and Claude-compatible response shapes. */
function collectAnnotations(output: AssistantEntry, value: unknown, depth = 0): void {
    if (depth > 32) throw new Error('Response metadata nesting limit exceeded')
    if (Array.isArray(value)) {
        for (const item of value) collectAnnotations(output, item, depth + 1)
        return
    }
    if (!isRecord(value)) return

    if (Array.isArray(value.annotations)) {
        for (const annotation of value.annotations) {
            if (isRecord(annotation)) appendAnnotation(output, annotation)
        }
    }
    if (typeof value.type === 'string' && CITATION_TYPES.has(value.type)) {
        appendAnnotation(output, value)
    }
    for (const [key, nested] of Object.entries(value)) {
        if (key !== 'annotations' && key !== 'encrypted_content' && key !== 'encrypted_index') {
            collectAnnotations(output, nested, depth + 1)
        }
    }
}

function mergeReturnedItems(previous: unknown[], current: unknown[]): unknown[] {
    return [...new Map([...previous, ...current].map((value) => [JSON.stringify(value), value])).values()]
}

function upsertNativeToolCall(output: AssistantEntry, item: Record<string, unknown>): void {
    if (item.type !== 'web_search_call') return
    const cloned = deepCloneJson(item)
    const existing = [...(output.nativeToolCalls ?? [])]
    const id = asString(cloned.id)
    const index = id
        ? existing.findIndex((candidate) => candidate.type === cloned.type && candidate.id === id)
        : existing.findIndex((candidate) => jsonIdentity(candidate) === jsonIdentity(cloned))
    if (index >= 0) {
        const previous = existing[index]!
        // Terminal copies can be sparse. Do not discard already-returned search
        // results or errors when the final response repeats only the item ID/status.
        existing[index] = {
            ...previous,
            ...cloned,
            ...(isRecord(previous.action) && isRecord(cloned.action)
                ? { action: {
                    ...previous.action, ...cloned.action,
                    ...(Array.isArray(previous.action.sources) && Array.isArray(cloned.action.sources)
                        ? { sources: mergeReturnedItems(previous.action.sources, cloned.action.sources) }
                        : {}),
                } }
                : {}),
            ...(Array.isArray(previous.results) && Array.isArray(cloned.results)
                ? { results: mergeReturnedItems(previous.results, cloned.results) }
                : isRecord(previous.results) ? { results: previous.results } : {}),
            ...(previous.error ? { error: previous.error } : {}),
            ...(['failed', 'incomplete'].includes(String(previous.status))
                ? { status: previous.status }
                : {}),
        }
    } else {
        if (existing.length >= 64) throw new Error('Response native tool limit exceeded')
        existing.push(cloned)
    }
    output.nativeToolCalls = existing
}

function collectTerminalOutput(output: AssistantEntry, items: readonly unknown[]): void {
    for (const item of items) {
        if (!isRecord(item)) continue
        upsertNativeToolCall(output, item)
        collectAnnotations(output, item)
    }
}

/**
 * Parse Codex Responses websocket/SSE-shaped events into stream events.
 * Yields AssistantStreamEvent values and returns the finalized AssistantEntry.
 */
export async function* parseCodexEvents(
    events: AsyncIterable<unknown>,
    seed: AssistantEntry,
    options?: ParseCodexEventsOptions,
): AsyncGenerator<AssistantStreamEvent, AssistantEntry> {
    const output = seed
    output.status = 'streaming'
    if (output.stopReason === undefined) {
        output.stopReason = 'pending'
    }
    if (!Array.isArray(output.content)) {
        output.content = []
    }

    const outputSlots = new Map<number, OutputSlot>()
    const messageSlots = new Map<number, Extract<OutputSlot, { type: 'text' }>>()
    /** Exact copies of output_item.done raw items (fallback when response.output is absent). */
    const doneWireItems: unknown[] = []
    let sawTerminalResponseEvent = false
    let started = false

    const getSlot = <T extends OutputSlot['type']>(
        outputIndex: number,
        type: T,
    ): Extract<OutputSlot, { type: T }> | undefined => {
        const slot = outputSlots.get(outputIndex)
        return slot?.type === type ? (slot as Extract<OutputSlot, { type: T }>) : undefined
    }

    const createSlot = (outputIndex: number, item: Record<string, unknown>): OutputSlot | undefined => {
        const itemType = asString(item.type)
        if (itemType === 'reasoning') {
            const block: ThinkingBlock = { type: 'thinking', thinking: '' }
            output.content.push(block)
            const slot: OutputSlot = {
                type: 'thinking',
                block,
                contentIndex: output.content.length - 1,
            }
            outputSlots.set(outputIndex, slot)
            return slot
        }
        if (itemType === 'message') {
            const block: TextBlock = { type: 'text', text: '' }
            output.content.push(block)
            const slot: OutputSlot = {
                type: 'text',
                block,
                contentIndex: output.content.length - 1,
                degenerationDetector: new DegenerationDetector({
                    minChunks: 4,
                    singleChunkMinRunChars: 2048,
                }),
            }
            outputSlots.set(outputIndex, slot)
            messageSlots.set(outputIndex, slot)
            return slot
        }
        if (itemType === 'function_call') {
            const callId = asString(item.call_id) ?? ''
            const itemId = asString(item.id) ?? ''
            const name = asString(item.name) ?? ''
            const initialArgs = asString(item.arguments) ?? ''
            const block: ToolCallBlock = {
                type: 'toolCall',
                id: itemId ? `${callId}|${itemId}` : callId,
                name,
                arguments: {},
            }
            output.content.push(block)
            const slot: OutputSlot = {
                type: 'toolCall',
                block,
                contentIndex: output.content.length - 1,
                partialJson: initialArgs,
                argumentsValidated: false,
                degenerationDetector: new DegenerationDetector(),
            }
            if (initialArgs) {
                assertToolArgumentsWithinLimit(name, initialArgs.length)
                if (slot.degenerationDetector.push(initialArgs)) {
                    throw createDegenerationError(name)
                }
                block.arguments = parseStreamingJson(initialArgs)
            }
            outputSlots.set(outputIndex, slot)
            return slot
        }
        return undefined
    }

    const getOrCreateSlot = (
        outputIndex: number,
        item: Record<string, unknown>,
    ): OutputSlot | undefined => {
        return outputSlots.get(outputIndex) ?? createSlot(outputIndex, item)
    }

    const finalizeResponse = (response: WireResponse | undefined, terminalType: string): void => {
        sawTerminalResponseEvent = true
        if (response?.id) {
            output.responseId = response.id
        }
        if (response?.usage) {
            output.usage = mapUsage(response.usage)
        }
        const status =
            terminalType === 'response.incomplete'
                ? 'incomplete'
                : terminalType === 'response.failed'
                  ? 'failed'
                  : response?.status
        output.stopReason = mapStopReason(status)
        if (
            output.content.some((b) => b.type === 'toolCall') &&
            output.stopReason === 'stop'
        ) {
            output.stopReason = 'toolUse'
        }
        output.status = 'done'
    }

    try {
        for await (const rawEvent of events) {
            if (!isRecord(rawEvent)) {
                continue
            }

            let event = rawEvent
            let type = asString(event.type)
            if (!type) continue

            // Normalize Codex aliases.
            if (type === 'response.done') {
                type = 'response.completed'
                event = { ...event, type }
            }

            if (!started) {
                started = true
                yield { type: 'start', partial: output }
            }

            // Some Responses implementations stream annotations separately from
            // message/output-item terminal records.
            if (type.includes('annotation')) {
                if (isRecord(event.annotation)) appendAnnotation(output, event.annotation)
                if (Array.isArray(event.annotations)) {
                    collectAnnotations(output, { annotations: event.annotations })
                }
            }

            if (type === 'response.created') {
                const response = isRecord(event.response) ? (event.response as WireResponse) : undefined
                if (response?.id) {
                    output.responseId = response.id
                }
                continue
            }

            if (type === 'response.output_item.added') {
                const item = isRecord(event.item) ? event.item : undefined
                const outputIndex =
                    typeof event.output_index === 'number' ? event.output_index : undefined
                if (!item || outputIndex === undefined) continue
                const slot = createSlot(outputIndex, item)
                if (!slot) continue
                if (slot.type === 'thinking') {
                    yield {
                        type: 'thinking-start',
                        contentIndex: slot.contentIndex,
                        partial: output,
                    }
                } else if (slot.type === 'text') {
                    yield {
                        type: 'text-start',
                        contentIndex: slot.contentIndex,
                        partial: output,
                    }
                } else {
                    yield {
                        type: 'toolcall-start',
                        contentIndex: slot.contentIndex,
                        partial: output,
                    }
                }
                continue
            }

            if (type === 'response.reasoning_summary_text.delta') {
                const outputIndex =
                    typeof event.output_index === 'number' ? event.output_index : undefined
                const delta = asString(event.delta)
                if (outputIndex === undefined || delta === undefined) continue
                const slot = getSlot(outputIndex, 'thinking')
                if (!slot) continue
                slot.block.thinking += delta
                yield {
                    type: 'thinking-delta',
                    contentIndex: slot.contentIndex,
                    delta,
                    partial: output,
                }
                continue
            }

            if (type === 'response.reasoning_summary_part.done') {
                const outputIndex =
                    typeof event.output_index === 'number' ? event.output_index : undefined
                if (outputIndex === undefined) continue
                const slot = getSlot(outputIndex, 'thinking')
                if (!slot) continue
                slot.block.thinking += '\n\n'
                yield {
                    type: 'thinking-delta',
                    contentIndex: slot.contentIndex,
                    delta: '\n\n',
                    partial: output,
                }
                continue
            }

            if (type === 'response.reasoning_text.delta') {
                const outputIndex =
                    typeof event.output_index === 'number' ? event.output_index : undefined
                const delta = asString(event.delta)
                if (outputIndex === undefined || delta === undefined) continue
                const slot = getSlot(outputIndex, 'thinking')
                if (!slot) continue
                slot.block.thinking += delta
                yield {
                    type: 'thinking-delta',
                    contentIndex: slot.contentIndex,
                    delta,
                    partial: output,
                }
                continue
            }

            if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
                const outputIndex =
                    typeof event.output_index === 'number' ? event.output_index : undefined
                const delta = asString(event.delta)
                if (outputIndex === undefined || delta === undefined) continue
                const slot = getSlot(outputIndex, 'text')
                if (!slot) continue
                slot.block.text += delta
                if (slot.degenerationDetector.push(delta)) {
                    throw createDegenerationError()
                }
                yield {
                    type: 'text-delta',
                    contentIndex: slot.contentIndex,
                    delta,
                    partial: output,
                }
                continue
            }

            if (type === 'response.function_call_arguments.delta') {
                const outputIndex =
                    typeof event.output_index === 'number' ? event.output_index : undefined
                const delta = asString(event.delta)
                if (outputIndex === undefined || delta === undefined) continue
                const slot = getSlot(outputIndex, 'toolCall')
                if (!slot) continue
                slot.partialJson += delta
                assertToolArgumentsWithinLimit(slot.block.name, slot.partialJson.length)
                if (slot.degenerationDetector.push(delta)) {
                    throw createDegenerationError(slot.block.name)
                }
                // Parse-on-done: accumulate raw JSON during deltas and avoid O(n^2) reparsing.
                yield {
                    type: 'toolcall-delta',
                    contentIndex: slot.contentIndex,
                    delta,
                    partial: output,
                }
                continue
            }

            if (type === 'response.function_call_arguments.done') {
                const outputIndex =
                    typeof event.output_index === 'number' ? event.output_index : undefined
                const args = asString(event.arguments)
                if (outputIndex === undefined || args === undefined) continue
                const slot = getSlot(outputIndex, 'toolCall')
                if (!slot) continue
                assertToolArgumentsWithinLimit(slot.block.name, args.length)
                const previousPartialJson = slot.partialJson
                const trailingDelta = args.startsWith(previousPartialJson)
                    ? args.slice(previousPartialJson.length)
                    : previousPartialJson.length === 0
                      ? args
                      : ''
                if (trailingDelta.length > 0 && slot.degenerationDetector.push(trailingDelta)) {
                    throw createDegenerationError(slot.block.name)
                }
                slot.partialJson = args
                slot.block.arguments = parseStreamingJson(slot.partialJson)
                if (args.startsWith(previousPartialJson)) {
                    const delta = args.slice(previousPartialJson.length)
                    if (delta.length > 0) {
                        yield {
                            type: 'toolcall-delta',
                            contentIndex: slot.contentIndex,
                            delta,
                            partial: output,
                        }
                    }
                }
                continue
            }

            if (type === 'response.output_item.done') {
                const item = isRecord(event.item) ? event.item : undefined
                const outputIndex =
                    typeof event.output_index === 'number' ? event.output_index : undefined
                if (!item) continue
                // Native items do not need an output slot, even when a backend omits its index.
                doneWireItems.push(deepCloneJson(item))
                collectTerminalOutput(output, [item])
                if (outputIndex === undefined) continue
                const itemType = asString(item.type)
                const slot = getOrCreateSlot(outputIndex, item)

                if (itemType === 'reasoning' && slot?.type === 'thinking') {
                    const summary = Array.isArray(item.summary) ? item.summary : []
                    const content = Array.isArray(item.content) ? item.content : []
                    const summaryText = summary
                        .map((part) => (isRecord(part) ? asString(part.text) : undefined))
                        .filter((text): text is string => typeof text === 'string')
                        .join('\n\n')
                    const contentText = content
                        .map((part) => (isRecord(part) ? asString(part.text) : undefined))
                        .filter((text): text is string => typeof text === 'string')
                        .join('\n\n')
                    slot.block.thinking = summaryText || contentText || slot.block.thinking
                    slot.block.signature = JSON.stringify(item)
                    yield {
                        type: 'thinking-end',
                        contentIndex: slot.contentIndex,
                        content: slot.block.thinking,
                        partial: output,
                    }
                    outputSlots.delete(outputIndex)
                    continue
                }

                if (itemType === 'message' && slot?.type === 'text') {
                    // Missing content must preserve delta-accumulated text; never overwrite with ''.
                    if (Array.isArray(item.content)) {
                        slot.block.text = item.content
                            .map((part) => {
                                if (!isRecord(part)) return ''
                                if (part.type === 'output_text') return asString(part.text) ?? ''
                                if (part.type === 'refusal') return asString(part.refusal) ?? ''
                                return ''
                            })
                            .join('')
                    }
                    const id = asString(item.id) ?? `msg_${slot.contentIndex}`
                    const phase = asString(item.phase)
                    slot.block.signature = encodeTextSignatureV1(id, phase)
                    yield {
                        type: 'text-end',
                        contentIndex: slot.contentIndex,
                        content: slot.block.text,
                        partial: output,
                    }
                    outputSlots.delete(outputIndex)
                    continue
                }

                if (itemType === 'function_call' && slot?.type === 'toolCall') {
                    // Empty final arguments string must fall back to accumulated partialJson.
                    // Only a non-empty final string overrides the streaming buffer.
                    const finalArgs = asString(item.arguments)
                    const rawArgs =
                        finalArgs !== undefined && finalArgs.length > 0
                            ? finalArgs
                            : slot.partialJson.length > 0
                              ? slot.partialJson
                              : '{}'
                    const effectiveToolName = asString(item.name) ?? slot.block.name
                    assertToolArgumentsWithinLimit(effectiveToolName, rawArgs.length)
                    try {
                        slot.block.arguments = parseFinalToolArguments(rawArgs)
                    } catch (error) {
                        clearPartialState(output, outputSlots)
                        const normalizedError =
                            error instanceof Error
                                ? error
                                : createInvalidToolArgumentsError('expected strict JSON object')
                        markError(output, normalizedError.message)
                        throw normalizedError
                    }
                    // Ensure call id is composite when item id is present.
                    const callId = asString(item.call_id)
                    const itemId = asString(item.id)
                    if (callId) {
                        slot.block.id = itemId ? `${callId}|${itemId}` : callId
                    }
                    if (asString(item.name)) {
                        slot.block.name = asString(item.name)!
                    }
                    slot.argumentsValidated = true
                    slot.partialJson = ''
                    yield {
                        type: 'toolcall-end',
                        contentIndex: slot.contentIndex,
                        toolCall: {
                            type: 'toolCall',
                            id: slot.block.id,
                            name: slot.block.name,
                            arguments: slot.block.arguments,
                        },
                        partial: output,
                    }
                    outputSlots.delete(outputIndex)
                    continue
                }
                continue
            }

            if (type === 'response.completed' || type === 'response.incomplete') {
                const response = isRecord(event.response)
                    ? (event.response as WireResponse)
                    : undefined
                const responseOutput = Array.isArray(response?.output)
                    ? response.output
                    : undefined
                // Validate and finalize any toolCall slots that were not closed via output_item.done.
                // Never allow an unclosed tool call to silently execute with empty {} arguments.
                const unclosedToolSlots = [...outputSlots.entries()].filter(
                    (
                        entry,
                    ): entry is [number, Extract<OutputSlot, { type: 'toolCall' }>] =>
                        entry[1].type === 'toolCall' && !entry[1].argumentsValidated,
                )
                const usedTerminalIndices = new Set<number>()
                const matchedTerminalByOutputIndex = new Map<
                    number,
                    Record<string, unknown>
                >()

                if (responseOutput && unclosedToolSlots.length > 0) {
                    // Pass 1: Match by call identity (call_id / item id) first so each
                    // terminal function_call item is consumed at most once.
                    for (const [outputIndex, slot] of unclosedToolSlots) {
                        if (!slot.block.id) continue
                        const indexed = responseOutput[outputIndex]
                        if (
                            !usedTerminalIndices.has(outputIndex) &&
                            isRecord(indexed) &&
                            matchesTerminalFunctionCall(slot.block.id, indexed)
                        ) {
                            usedTerminalIndices.add(outputIndex)
                            matchedTerminalByOutputIndex.set(outputIndex, indexed)
                            continue
                        }
                        for (let i = 0; i < responseOutput.length; i += 1) {
                            if (usedTerminalIndices.has(i)) continue
                            const candidate = responseOutput[i]
                            if (
                                isRecord(candidate) &&
                                matchesTerminalFunctionCall(slot.block.id, candidate)
                            ) {
                                usedTerminalIndices.add(i)
                                matchedTerminalByOutputIndex.set(outputIndex, candidate)
                                break
                            }
                        }
                    }

                    // Pass 2: For id-less unclosed slots, only bind to unconsumed terminal
                    // function_call items when a unique, unambiguous 1-to-1 correspondence
                    // can be established. Never guess by position when mapping is ambiguous.
                    const unmatchedIdlessSlots = unclosedToolSlots.filter(
                        ([outputIndex, slot]) =>
                            !slot.block.id && !matchedTerminalByOutputIndex.has(outputIndex),
                    )
                    if (unmatchedIdlessSlots.length > 0) {
                        const unconsumedTerminalCalls: Array<{
                            index: number
                            item: Record<string, unknown>
                            name: string
                        }> = []
                        for (let i = 0; i < responseOutput.length; i += 1) {
                            if (usedTerminalIndices.has(i)) continue
                            const candidate = responseOutput[i]
                            if (!isRecord(candidate) || candidate.type !== 'function_call') {
                                continue
                            }
                            const belongsToOtherBlock = output.content.some(
                                (block) =>
                                    block.type === 'toolCall' &&
                                    block.id.length > 0 &&
                                    matchesTerminalFunctionCall(block.id, candidate),
                            )
                            if (belongsToOtherBlock) continue
                            unconsumedTerminalCalls.push({
                                index: i,
                                item: candidate,
                                name: asString(candidate.name) ?? '',
                            })
                        }

                        if (unconsumedTerminalCalls.length === 0 && responseOutput.length > 0) {
                            throw createInvalidToolArgumentsError(
                                'missing terminal function_call binding for id-less unclosed tool call',
                            )
                        }
                        if (unconsumedTerminalCalls.length > 0) {
                            if (
                                unmatchedIdlessSlots.length === 1 &&
                                unconsumedTerminalCalls.length === 1
                            ) {
                                const [outputIndex, slot] = unmatchedIdlessSlots[0]!
                                const candidate = unconsumedTerminalCalls[0]!
                                if (
                                    slot.block.name &&
                                    candidate.name &&
                                    slot.block.name !== candidate.name
                                ) {
                                    throw createInvalidToolArgumentsError(
                                        `ambiguous terminal function_call binding: streamed "${slot.block.name}" does not match terminal "${candidate.name}"`,
                                    )
                                }
                                usedTerminalIndices.add(candidate.index)
                                matchedTerminalByOutputIndex.set(outputIndex, candidate.item)
                            } else if (
                                unmatchedIdlessSlots.length === unconsumedTerminalCalls.length
                            ) {
                                // Require a strict, unique name-based 1-to-1 bijection across all id-less slots.
                                const terminalByName = new Map<
                                    string,
                                    { index: number; item: Record<string, unknown> }
                                >()
                                let hasDuplicateTerminalName = false
                                for (const candidate of unconsumedTerminalCalls) {
                                    if (!candidate.name || terminalByName.has(candidate.name)) {
                                        hasDuplicateTerminalName = true
                                        break
                                    }
                                    terminalByName.set(candidate.name, candidate)
                                }
                                const seenSlotNames = new Set<string>()
                                let hasAmbiguousSlot = hasDuplicateTerminalName
                                if (!hasAmbiguousSlot) {
                                    for (const [, slot] of unmatchedIdlessSlots) {
                                        if (
                                            !slot.block.name ||
                                            seenSlotNames.has(slot.block.name) ||
                                            !terminalByName.has(slot.block.name)
                                        ) {
                                            hasAmbiguousSlot = true
                                            break
                                        }
                                        seenSlotNames.add(slot.block.name)
                                    }
                                }
                                if (hasAmbiguousSlot) {
                                    throw createInvalidToolArgumentsError(
                                        'ambiguous terminal function_call binding for id-less unclosed tool calls',
                                    )
                                }
                                for (const [outputIndex, slot] of unmatchedIdlessSlots) {
                                    const candidate = terminalByName.get(slot.block.name)!
                                    usedTerminalIndices.add(candidate.index)
                                    matchedTerminalByOutputIndex.set(outputIndex, candidate.item)
                                }
                            } else {
                                throw createInvalidToolArgumentsError(
                                    'ambiguous terminal function_call binding for id-less unclosed tool calls',
                                )
                            }
                        }
                    }
                }

                const finalizedUnclosedToolCalls: Array<{
                    block: ToolCallBlock
                    canonicalRawArgs: string
                }> = []

                for (const [outputIndex, slot] of unclosedToolSlots) {
                    const terminalItem = matchedTerminalByOutputIndex.get(outputIndex)
                    const terminalName = terminalItem
                        ? asString(terminalItem.name)
                        : undefined
                    const effectiveToolName = terminalName || slot.block.name
                    const terminalArgs = terminalItem
                        ? asString(terminalItem.arguments)
                        : undefined
                    const hasTerminalArgs =
                        terminalArgs !== undefined && terminalArgs.trim().length > 0

                    let rawArgs: string
                    if (hasTerminalArgs) {
                        rawArgs = terminalArgs
                        assertToolArgumentsWithinLimit(effectiveToolName, rawArgs.length)
                        slot.degenerationDetector.reset()
                        if (
                            slot.degenerationDetector.push(rawArgs) ||
                            slot.degenerationDetector.check()
                        ) {
                            throw createDegenerationError(effectiveToolName)
                        }
                    } else if (slot.partialJson.trim().length > 0) {
                        rawArgs = slot.partialJson
                        assertToolArgumentsWithinLimit(effectiveToolName, rawArgs.length)
                        if (slot.degenerationDetector.check()) {
                            throw createDegenerationError(effectiveToolName)
                        }
                    } else {
                        throw createInvalidToolArgumentsError(
                            'unclosed tool call has empty arguments',
                        )
                    }

                    slot.block.arguments = parseFinalToolArguments(rawArgs)
                    if (terminalItem) {
                        const existingId = parseCompositeToolId(slot.block.id)
                        const terminalCallId = asString(terminalItem.call_id) ?? ''
                        const terminalItemId = asString(terminalItem.id) ?? ''
                        // Never overwrite an existing non-empty call_id/item_id; only fill missing parts.
                        const mergedCallId = existingId.callId || terminalCallId
                        const mergedItemId = existingId.itemId || terminalItemId
                        if (mergedCallId || mergedItemId) {
                            slot.block.id = mergedItemId
                                ? `${mergedCallId}|${mergedItemId}`
                                : mergedCallId
                        }
                        if (terminalName) {
                            slot.block.name = terminalName
                        }
                    }
                    slot.argumentsValidated = true
                    slot.partialJson = ''
                    finalizedUnclosedToolCalls.push({
                        block: slot.block,
                        canonicalRawArgs: JSON.stringify(slot.block.arguments),
                    })
                    yield {
                        type: 'toolcall-end',
                        contentIndex: slot.contentIndex,
                        toolCall: {
                            type: 'toolCall',
                            id: slot.block.id,
                            name: slot.block.name,
                            arguments: slot.block.arguments,
                        },
                        partial: output,
                    }
                    outputSlots.delete(outputIndex)
                }

                const terminalItems =
                    responseOutput && responseOutput.length > 0
                        ? responseOutput
                        : doneWireItems
                collectTerminalOutput(output, terminalItems)
                // Some backends return text only in the terminal response. Reconcile
                // by wire output index rather than duplicating earlier text deltas.
                if (responseOutput) {
                    responseOutput.forEach((item, index) => {
                        if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) return
                        const slot = messageSlots.get(index) ?? getOrCreateSlot(index, item)
                        if (slot?.type !== 'text') return
                        slot.block.text = item.content.map((part) => {
                            if (!isRecord(part)) return ''
                            if (part.type === 'output_text') return asString(part.text) ?? ''
                            if (part.type === 'refusal') return asString(part.refusal) ?? ''
                            return ''
                        }).join('')
                        slot.block.signature = encodeTextSignatureV1(asString(item.id) ?? `msg_${slot.contentIndex}`, asString(item.phase))
                    })
                }
                finalizeResponse(response, type)
                clearPartialState(output, outputSlots)
                const wireOutput: unknown[] = deepCloneJson(terminalItems)
                // When terminal response.output is partial, merge completed wire items
                // already finalized via output_item.done so continuation baseline never drops them.
                if (responseOutput && responseOutput.length > 0 && doneWireItems.length > 0) {
                    for (const doneItem of doneWireItems) {
                        if (!isRecord(doneItem) || doneItem.type !== 'function_call') continue
                        const doneCallId = asString(doneItem.call_id) ?? ''
                        const doneItemId = asString(doneItem.id) ?? ''
                        const compositeDoneId =
                            doneCallId && doneItemId
                                ? `${doneCallId}|${doneItemId}`
                                : doneCallId || doneItemId
                        if (!compositeDoneId) continue
                        const existingWire = wireOutput.find(
                            (item): item is Record<string, unknown> =>
                                isRecord(item) &&
                                matchesTerminalFunctionCall(compositeDoneId, item),
                        )
                        if (!existingWire) {
                            wireOutput.push(deepCloneJson(doneItem))
                        } else {
                            if (!asString(existingWire.call_id) && doneCallId) {
                                existingWire.call_id = doneCallId
                            }
                            if (!asString(existingWire.id) && doneItemId) {
                                existingWire.id = doneItemId
                            }
                            const doneName = asString(doneItem.name)
                            if (!asString(existingWire.name) && doneName) {
                                existingWire.name = doneName
                            }
                            const existingArgs = asString(existingWire.arguments)
                            const doneArgs = asString(doneItem.arguments)
                            if ((!existingArgs || existingArgs.trim().length === 0) && doneArgs && doneArgs.trim().length > 0) {
                                existingWire.arguments = doneArgs
                            }
                        }
                    }
                }
                let continuationOutputComplete = true
                for (const { block, canonicalRawArgs } of finalizedUnclosedToolCalls) {
                    const existingWireItem = wireOutput.find(
                        (item): item is Record<string, unknown> =>
                            isRecord(item) &&
                            matchesTerminalFunctionCall(block.id, item),
                    )
                    if (existingWireItem) {
                        const existingArgs = asString(existingWireItem.arguments)
                        if (existingArgs === undefined || existingArgs.trim().length === 0) {
                            existingWireItem.arguments = canonicalRawArgs
                        }
                        continue
                    }
                    const { callId, itemId } = parseCompositeToolId(block.id)
                    if (!callId || !block.name) {
                        continuationOutputComplete = false
                        continue
                    }
                    const synthesized: Record<string, unknown> = {
                        type: 'function_call',
                        call_id: callId,
                        name: block.name,
                        arguments: canonicalRawArgs,
                    }
                    if (itemId) {
                        synthesized.id = itemId
                    }
                    wireOutput.push(synthesized)
                }
                // Verify every emitted toolCall block is completely represented in the
                // continuation baseline; otherwise disable continuation commit for this turn.
                if (continuationOutputComplete) {
                    for (const block of output.content) {
                        if (block.type !== 'toolCall') continue
                        const { callId } = parseCompositeToolId(block.id)
                        if (!callId || !block.name) {
                            continuationOutputComplete = false
                            break
                        }
                        const matchedWire = wireOutput.find(
                            (item): item is Record<string, unknown> =>
                                isRecord(item) &&
                                matchesTerminalFunctionCall(block.id, item),
                        )
                        const matchedCallId = matchedWire ? asString(matchedWire.call_id) : undefined
                        const matchedName = matchedWire ? asString(matchedWire.name) : undefined
                        const matchedArgs = matchedWire ? asString(matchedWire.arguments) : undefined
                        if (
                            !matchedWire ||
                            !matchedCallId ||
                            !matchedName ||
                            !matchedArgs ||
                            matchedArgs.trim().length === 0
                        ) {
                            continuationOutputComplete = false
                            break
                        }
                    }
                }
                if (continuationOutputComplete) {
                    options?.onTerminal?.({
                        type: type === 'response.incomplete' ? 'incomplete' : 'completed',
                        responseId: response?.id ?? output.responseId,
                        responseOutput: wireOutput,
                    })
                }
                const reason =
                    output.stopReason === 'length' || output.stopReason === 'toolUse'
                        ? output.stopReason
                        : 'stop'
                yield {
                    type: 'done',
                    reason,
                    message: output,
                }
                return output
            }

            if (type === 'response.failed') {
                sawTerminalResponseEvent = true
                const response = isRecord(event.response)
                    ? (event.response as WireResponse)
                    : undefined
                if (response?.id) {
                    output.responseId = response.id
                }
                const failureItems =
                    Array.isArray(response?.output) && response.output.length > 0
                        ? response.output
                        : doneWireItems
                collectTerminalOutput(output, failureItems)
                if (response?.usage) output.usage = mapUsage(response.usage)
                const error = response?.error
                const details = response?.incomplete_details
                const msg = error
                    ? `${error.code || 'unknown'}: ${error.message || 'no message'}`
                    : details?.reason
                      ? `incomplete: ${details.reason}`
                      : 'Unknown error (no error details in response)'
                clearPartialState(output, outputSlots)
                markError(output, msg)
                options?.onTerminal?.({
                    type: 'failed',
                    responseId: response?.id ?? output.responseId,
                    responseOutput: deepCloneJson(failureItems),
                })
                throw new Error(msg)
            }

            if (type === 'error') {
                const nested = isRecord(event.error) ? event.error : undefined
                const code =
                    asString(event.code) ?? (nested ? asString(nested.code) : undefined)
                const message =
                    asString(event.message) ?? (nested ? asString(nested.message) : undefined)
                const msg = `Codex error: ${message || code || JSON.stringify(event)}`
                clearPartialState(output, outputSlots)
                markError(output, msg)
                throw new Error(msg)
            }
        }

        if (!sawTerminalResponseEvent) {
            clearPartialState(output, outputSlots)
            markError(output, CLOSED_BEFORE_COMPLETED)
            throw new Error(CLOSED_BEFORE_COMPLETED)
        }

        return output
    } catch (error) {
        clearPartialState(output, outputSlots)
        if (output.status === 'streaming') {
            markError(
                output,
                error instanceof Error ? error.message : String(error),
            )
        }
        throw error
    }
}

export const CODEX_STREAM_CLOSED_BEFORE_COMPLETED = CLOSED_BEFORE_COMPLETED
