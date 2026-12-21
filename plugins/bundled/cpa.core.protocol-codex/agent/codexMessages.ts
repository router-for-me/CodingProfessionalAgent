/**
 * Convert canonical conversation entries into Codex Responses input items.
 */

import type {
    AssistantEntry,
    CompactionEntry,
    ContentBlock,
    ConversationEntry,
    ModelCatalogEntry,
    ToolResultContentBlock,
    ToolResultEntry,
    UserEntry,
} from '@cpa/plugin-api'
import {
    PersistentContextTracker,
    formatPersistentBoundaryKey,
    isPersistentReasoningEffort,
    isValidPersistentTimestampMs,
    modelSupportsPersistentReasoning,
    parsePersistentBoundaryKey,
    toCodexWireReasoningEffort,
    type PersistentSessionState,
} from './persistentMode'
import type {
    CodexAssistantMessageItem,
    CodexFunctionCallItem,
    CodexFunctionCallOutputItem,
    CodexInputItem,
    CodexReasoningContentPart,
    CodexReasoningItem,
    CodexReasoningStatus,
    CodexReasoningSummaryPart,
    CodexUserContentPart,
    CodexUserMessageItem,
} from './types'

const NON_VISION_USER_IMAGE_PLACEHOLDER =
    '(image omitted: model does not support images)'
const NON_VISION_TOOL_IMAGE_PLACEHOLDER =
    '(tool image omitted: model does not support images)'
const EMPTY_TOOL_OUTPUT = '(no tool output)'
const EMPTY_TOOL_ERROR_OUTPUT = '(tool execution error)'
const MISSING_TOOL_RESULT_OUTPUT =
    'Error: tool call completed without a matching tool result'

const COMPACTION_SUMMARY_PREFIX =
    'The conversation history before this point was compacted into the following summary:\n\n<summary>\n'
const COMPACTION_SUMMARY_SUFFIX = '\n</summary>'

/** Responses item ids are prefix + safe charset, max 64 chars. */
const RESPONSES_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const REASONING_STATUSES = new Set<CodexReasoningStatus>([
    'in_progress',
    'completed',
    'incomplete',
])

/**
 * Extract the Responses call_id from a composite tool id (`call_id|item_id`).
 *
 * Uses JS String#split(separator, limit): limit caps the number of returned
 * segments, so `id.split('|', 1)[0]` is the head before the first pipe.
 */
export function codexCallId(id: string): string {
    return id.split('|', 1)[0] ?? id
}

/** Selected replayable tool call after normalized call_id first-wins dedupe. */
interface SelectedToolCall {
    entryIndex: number
    blockIndex: number
    order: number
    rawId: string
    normalized: string
    name: string
    arguments: Record<string, unknown>
    entryModel: string | undefined
}

/** Prescan plan: one selected call per normalized id and result assignments. */
interface ConversionPlan {
    /** Selected calls keyed by entryIndex:blockIndex. */
    selectedByBlockKey: ReadonlyMap<string, SelectedToolCall>
    /** Selected calls keyed by normalized call_id. */
    selectedByNormalized: ReadonlyMap<string, SelectedToolCall>
    /** Assigned tool-result entry index per normalized call_id. */
    assignedResultByNormalized: ReadonlyMap<string, number>
    /** Entry indexes that own an assigned tool result. */
    assignedResultEntryIndexes: ReadonlySet<number>
}

function blockKey(entryIndex: number, blockIndex: number): string {
    return `${entryIndex}:${blockIndex}`
}

function isValidResponsesId(id: string, prefix: string): boolean {
    return id.startsWith(prefix) && RESPONSES_ID_RE.test(id)
}

function isValidMessageId(id: string): boolean {
    return isValidResponsesId(id, 'msg_')
}

function isValidReasoningId(id: string): boolean {
    return isValidResponsesId(id, 'rs_')
}

function isValidFunctionCallItemId(id: string): boolean {
    return isValidResponsesId(id, 'fc_')
}

/**
 * Item id is the segment after the first `|`. Multi-pipe or non-fc shapes are
 * treated as unavailable so callers omit `id` while keeping `call_id`.
 */
function codexItemId(id: string): string | undefined {
    const separator = id.indexOf('|')
    if (separator < 0) return undefined
    const itemId = id.slice(separator + 1)
    if (!itemId || itemId.includes('|')) return undefined
    if (!isValidFunctionCallItemId(itemId)) return undefined
    return itemId
}

function supportsImageInput(model: ModelCatalogEntry): boolean {
    return model.input.includes('image')
}

function buildDataUrl(mimeType: string, data: string): string {
    // If callers already stored a full data URL, keep it intact.
    if (data.startsWith('data:')) {
        return data
    }
    const mime = mimeType.trim() || 'application/octet-stream'
    return `data:${mime};base64,${data}`
}

function isReplayableAssistant(entry: AssistantEntry): boolean {
    if (entry.status === 'streaming' || entry.status === 'error' || entry.status === 'aborted') {
        return false
    }
    if (
        entry.stopReason === 'pending' ||
        entry.stopReason === 'error' ||
        entry.stopReason === 'aborted'
    ) {
        return false
    }
    return entry.status === 'done'
}

function parseTextSignature(
    signature: string | undefined,
): { id: string; phase?: 'commentary' | 'final_answer' } | undefined {
    if (!signature) return undefined

    if (signature.startsWith('{')) {
        try {
            const parsed: unknown = JSON.parse(signature)
            if (
                typeof parsed === 'object' &&
                parsed !== null &&
                !Array.isArray(parsed) &&
                (parsed as { v?: unknown }).v === 1 &&
                typeof (parsed as { id?: unknown }).id === 'string'
            ) {
                const id = (parsed as { id: string }).id
                // Empty restored ids are illegal; keep non-empty string ids (prefix optional).
                if (id.length === 0) {
                    return undefined
                }
                const phase = (parsed as { phase?: unknown }).phase
                if (phase === 'commentary' || phase === 'final_answer') {
                    return { id, phase }
                }
                if (phase === undefined) {
                    return { id }
                }
                // Unknown phase: keep id only.
                return { id }
            }
        } catch {
            // JSON-looking but illegal: fall through to stable fallback.
        }
        return undefined
    }

    // Legacy plain signature: only accept valid msg_* item ids.
    if (isValidMessageId(signature)) {
        return { id: signature }
    }
    return undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseReasoningSummary(value: unknown): CodexReasoningSummaryPart[] | undefined {
    if (!Array.isArray(value)) return undefined
    const summary: CodexReasoningSummaryPart[] = []
    for (const part of value) {
        if (!isPlainObject(part)) return undefined
        if (part.type !== 'summary_text' || typeof part.text !== 'string') {
            return undefined
        }
        summary.push({ type: 'summary_text', text: part.text })
    }
    return summary
}

function parseReasoningContent(value: unknown): CodexReasoningContentPart[] | undefined {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) return undefined
    const content: CodexReasoningContentPart[] = []
    for (const part of value) {
        if (!isPlainObject(part)) return undefined
        if (part.type !== 'reasoning_text' || typeof part.text !== 'string') {
            return undefined
        }
        content.push({ type: 'reasoning_text', text: part.text })
    }
    return content
}

/**
 * Strictly reconstruct a Responses reasoning item from a thinking signature.
 * Invalid or dangerous shapes are omitted without throwing.
 */
function tryParseReasoningSignature(signature: string): CodexReasoningItem | undefined {
    try {
        const parsed: unknown = JSON.parse(signature)
        if (!isPlainObject(parsed)) return undefined
        if (parsed.type !== 'reasoning') return undefined
        // Reject error envelopes and unknown dangerous shapes.
        if ('error' in parsed) return undefined

        if (typeof parsed.id !== 'string' || !isValidReasoningId(parsed.id)) {
            return undefined
        }

        const summary = parseReasoningSummary(parsed.summary)
        if (!summary) return undefined

        let encryptedContent: string | null | undefined
        if ('encrypted_content' in parsed) {
            const value = parsed.encrypted_content
            if (value !== null && typeof value !== 'string') {
                return undefined
            }
            encryptedContent = value
        }

        let status: CodexReasoningStatus | undefined
        if ('status' in parsed) {
            if (typeof parsed.status !== 'string' || !REASONING_STATUSES.has(parsed.status as CodexReasoningStatus)) {
                return undefined
            }
            status = parsed.status as CodexReasoningStatus
        }

        const content = parseReasoningContent(parsed.content)
        if ('content' in parsed && content === undefined) {
            return undefined
        }

        const item: CodexReasoningItem = {
            type: 'reasoning',
            id: parsed.id,
            summary,
        }
        if (encryptedContent !== undefined) {
            item.encrypted_content = encryptedContent
        }
        if (status !== undefined) {
            item.status = status
        }
        if (content !== undefined) {
            item.content = content
        }
        return item
    } catch {
        // Stable fallback: caller skips forged reasoning items.
    }
    return undefined
}

function convertUserContent(
    content: readonly ContentBlock[],
    model: ModelCatalogEntry,
): CodexUserContentPart[] {
    const parts: CodexUserContentPart[] = []
    let previousWasImagePlaceholder = false
    const allowImages = supportsImageInput(model)

    for (const block of content) {
        if (block.type === 'text') {
            parts.push({ type: 'input_text', text: block.text })
            previousWasImagePlaceholder = false
            continue
        }
        if (block.type === 'image') {
            if (allowImages) {
                parts.push({
                    type: 'input_image',
                    detail: 'auto',
                    image_url: buildDataUrl(block.mimeType, block.data),
                })
                previousWasImagePlaceholder = false
            } else if (!previousWasImagePlaceholder) {
                parts.push({
                    type: 'input_text',
                    text: NON_VISION_USER_IMAGE_PLACEHOLDER,
                })
                previousWasImagePlaceholder = true
            }
        }
    }

    return parts
}

function convertUserEntry(entry: UserEntry, model: ModelCatalogEntry): CodexUserMessageItem | undefined {
    const content = convertUserContent(entry.content, model)
    if (content.length === 0) return undefined
    return { role: 'user', content }
}

function convertCompactionEntry(entry: CompactionEntry): CodexUserMessageItem {
    return {
        role: 'user',
        content: [
            {
                type: 'input_text',
                text: COMPACTION_SUMMARY_PREFIX + entry.summary + COMPACTION_SUMMARY_SUFFIX,
            },
        ],
    }
}

/**
 * Build selected-call records and result assignments.
 *
 * Rules:
 * - Replayable assistant tool calls only; first normalized call_id wins.
 * - Conflicting later calls are skipped (their raw ids recorded).
 * - Results must appear after the selected call entry.
 * - Prefer exact raw-id match to the selected call.
 * - Results whose raw id belongs to a skipped conflicting call are never
 *   reassigned to the first selected call.
 * - Legacy results whose raw id equals the normalized call_id may match.
 * - First valid assigned result wins; later duplicates are ignored.
 */
function buildConversionPlan(entries: readonly ConversationEntry[]): ConversionPlan {
    const selectedByNormalized = new Map<string, SelectedToolCall>()
    const selectedByBlockKey = new Map<string, SelectedToolCall>()
    const skippedConflictingRawIds = new Set<string>()
    let order = 0

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
        const entry = entries[entryIndex]
        if (!entry || entry.kind !== 'assistant' || !isReplayableAssistant(entry)) {
            continue
        }

        for (let blockIndex = 0; blockIndex < entry.content.length; blockIndex += 1) {
            const block = entry.content[blockIndex]
            if (!block || block.type !== 'toolCall') {
                continue
            }

            const rawId = block.id
            const normalized = codexCallId(rawId)
            if (selectedByNormalized.has(normalized)) {
                // Deterministic first-wins: skip exact duplicates and conflicting composites.
                if (rawId !== selectedByNormalized.get(normalized)?.rawId) {
                    skippedConflictingRawIds.add(rawId)
                }
                continue
            }

            const selected: SelectedToolCall = {
                entryIndex,
                blockIndex,
                order,
                rawId,
                normalized,
                name: block.name,
                arguments: block.arguments ?? {},
                entryModel: entry.model,
            }
            order += 1
            selectedByNormalized.set(normalized, selected)
            selectedByBlockKey.set(blockKey(entryIndex, blockIndex), selected)
        }
    }

    const assignedResultByNormalized = new Map<string, number>()
    const assignedResultEntryIndexes = new Set<number>()

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
        const entry = entries[entryIndex]
        if (!entry || entry.kind !== 'toolResult') {
            continue
        }

        const rawId = entry.toolCallId
        const normalized = codexCallId(rawId)
        const selected = selectedByNormalized.get(normalized)
        if (!selected) {
            // Orphan result for a non-selected / non-replayable call.
            continue
        }
        if (assignedResultByNormalized.has(normalized)) {
            // Duplicate results: keep the first valid assignment only.
            continue
        }
        // Only results positioned after the selected call may pair.
        if (entryIndex <= selected.entryIndex) {
            continue
        }

        if (rawId === selected.rawId) {
            assignedResultByNormalized.set(normalized, entryIndex)
            assignedResultEntryIndexes.add(entryIndex)
            continue
        }

        // Never reassign a result that clearly belongs to a skipped conflicting raw id.
        if (skippedConflictingRawIds.has(rawId)) {
            continue
        }

        // Legacy results store only the normalized call_id.
        if (rawId === normalized) {
            assignedResultByNormalized.set(normalized, entryIndex)
            assignedResultEntryIndexes.add(entryIndex)
            continue
        }

        // Unknown composite for this normalized id: do not guess.
    }

    return {
        selectedByBlockKey,
        selectedByNormalized,
        assignedResultByNormalized,
        assignedResultEntryIndexes,
    }
}

function convertAssistantEntry(
    entry: AssistantEntry,
    entryIndex: number,
    model: ModelCatalogEntry,
    plan: ConversionPlan,
): CodexInputItem[] {
    // Replayable assistant items keep their original relative order.
    // Missing-result synthetics are collected separately and appended after
    // all of this assistant's output items so multiple function_calls stay contiguous.
    const output: CodexInputItem[] = []
    const missingSynthetics: CodexFunctionCallOutputItem[] = []
    let textBlockIndex = 0
    const sameModel = entry.model !== undefined && entry.model === model.id

    for (let blockIndex = 0; blockIndex < entry.content.length; blockIndex += 1) {
        const block = entry.content[blockIndex]
        if (!block) continue

        if (block.type === 'thinking') {
            if (!block.signature || !sameModel) {
                // Model-bound encrypted reasoning only; never fake thinking text as user content.
                continue
            }
            const reasoningItem = tryParseReasoningSignature(block.signature)
            if (reasoningItem) {
                output.push(reasoningItem)
            }
            continue
        }

        if (block.type === 'text') {
            const parsedSignature = parseTextSignature(block.signature)
            const fallbackId =
                textBlockIndex === 0
                    ? `msg_${entryIndex}`
                    : `msg_${entryIndex}_${textBlockIndex}`
            textBlockIndex += 1

            let msgId = parsedSignature?.id
            if (!msgId) {
                msgId = fallbackId
            } else if (msgId.length > 64) {
                // OpenAI Responses message ids are capped at 64 characters.
                msgId = `msg_${hashId(msgId)}`
            }

            const message: CodexAssistantMessageItem = {
                type: 'message',
                role: 'assistant',
                content: [
                    {
                        type: 'output_text',
                        text: block.text,
                        annotations: [],
                    },
                ],
                status: 'completed',
                id: msgId,
            }
            if (parsedSignature?.phase) {
                message.phase = parsedSignature.phase
            }
            output.push(message)
            continue
        }

        if (block.type === 'toolCall') {
            const selected = plan.selectedByBlockKey.get(blockKey(entryIndex, blockIndex))
            if (!selected) {
                // Skipped conflicting / duplicate normalized call_id.
                continue
            }

            const itemId = sameModel ? codexItemId(selected.rawId) : undefined
            const functionCall: CodexFunctionCallItem = {
                type: 'function_call',
                call_id: selected.normalized,
                name: selected.name,
                arguments: JSON.stringify(selected.arguments),
            }
            if (itemId !== undefined) {
                functionCall.id = itemId
            }
            output.push(functionCall)

            // Defer synthetic outputs until all assistant items are emitted.
            if (!plan.assignedResultByNormalized.has(selected.normalized)) {
                missingSynthetics.push({
                    type: 'function_call_output',
                    call_id: selected.normalized,
                    output: MISSING_TOOL_RESULT_OUTPUT,
                })
            }
        }
    }

    // Synthetic order matches the order of missing function_calls above.
    return [...output, ...missingSynthetics]
}

function convertToolResultEntry(
    entry: ToolResultEntry,
    model: ModelCatalogEntry,
    callId: string,
): CodexFunctionCallOutputItem {
    const textResult = entry.content
        .filter((block): block is Extract<ToolResultContentBlock, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
    const imageBlocks = entry.content.filter(
        (block): block is Extract<ToolResultContentBlock, { type: 'image' }> => block.type === 'image',
    )
    const hasImages = imageBlocks.length > 0
    const hasText = textResult.length > 0

    if (hasImages && supportsImageInput(model)) {
        const contentParts: CodexUserContentPart[] = []
        if (hasText) {
            contentParts.push({ type: 'input_text', text: textResult })
        }
        for (const block of imageBlocks) {
            contentParts.push({
                type: 'input_image',
                detail: 'auto',
                image_url: buildDataUrl(block.mimeType, block.data),
            })
        }
        return {
            type: 'function_call_output',
            call_id: callId,
            output: contentParts,
        }
    }

    let output: string
    if (hasText && hasImages) {
        // Non-vision: keep text and append one explicit placeholder per image.
        const placeholders = imageBlocks.map(() => NON_VISION_TOOL_IMAGE_PLACEHOLDER)
        output = [textResult, ...placeholders].join('\n')
    } else if (hasText) {
        output = textResult
    } else if (hasImages) {
        output = imageBlocks.map(() => NON_VISION_TOOL_IMAGE_PLACEHOLDER).join('\n')
    } else if (entry.isError) {
        output = EMPTY_TOOL_ERROR_OUTPUT
    } else {
        output = EMPTY_TOOL_OUTPUT
    }

    return {
        type: 'function_call_output',
        call_id: callId,
        output,
    }
}

/** Stable short id for oversized message signatures (no crypto dependency). */
function hashId(value: string): string {
    let hash = 2166136261
    for (let i = 0; i < value.length; i += 1) {
        hash ^= value.charCodeAt(i)
        hash = Math.imul(hash, 16777619)
    }
    return (hash >>> 0).toString(16).padStart(8, '0')
}

export interface ConvertConversationOptions {
    baseReasoningEffort?: string
    targetReasoningEffort?: string
    toolNames?: ReadonlySet<string>
    isSubAgent?: boolean
    isSummaryRequest?: boolean
    persistentSessionState?: PersistentSessionState
    persistentInstructionSnapshots?: Map<string, string | null>
    recordPersistentInstructionSnapshots?: boolean
}

export function supportsConfigurationUpdate(model: ModelCatalogEntry): boolean {
    return Array.isArray(model.reasoningLevels) && model.reasoningLevels.length > 0
}

export function mapEffortToRequestValue(
    effort: string | undefined,
    model: ModelCatalogEntry,
): string | undefined {
    const value = effort?.trim()
    if (!value) return undefined
    const levels = model.reasoningLevels
    const normalized = value.toLowerCase()
    if (!levels?.length) {
        return isPersistentReasoningEffort(normalized) ? undefined : value
    }
    return (levels.find((level) => level.id === value || level.requestValue === value) ??
        levels.find((level) =>
            level.id.toLowerCase() === normalized || level.requestValue.toLowerCase() === normalized,
        ))?.requestValue
}

function normalizeReasoningEffort(effort: string | undefined): string | undefined {
    return effort?.trim().toLowerCase() || undefined
}

function appendConfigurationUpdate(
    input: CodexInputItem[],
    effort: string,
    allowCoalesce = true,
): void {
    const wireEffort = toCodexWireReasoningEffort(effort) ?? effort
    const lastItem = allowCoalesce ? input[input.length - 1] : undefined
    if (lastItem && 'type' in lastItem && lastItem.type === 'configuration_update') {
        lastItem.reasoning.effort = wireEffort
        return
    }
    input.push({
        type: 'configuration_update',
        reasoning: { effort: wireEffort },
    })
}

/**
 * Convert canonical conversation history into Codex Responses `input` items.
 * System prompts must never appear as system-role input items.
 */
export function convertConversationToCodexInput(
    entries: readonly ConversationEntry[],
    model: ModelCatalogEntry,
    options?: ConvertConversationOptions,
): CodexInputItem[] {
    const input: CodexInputItem[] = []
    const plan = buildConversionPlan(entries)

    const canUpdateConfiguration = supportsConfigurationUpdate(model)
    const mappedBaseEffort = mapEffortToRequestValue(options?.baseReasoningEffort, model)
    const normalizedBaseEffort = normalizeReasoningEffort(mappedBaseEffort)
    const targetEffort = mapEffortToRequestValue(options?.targetReasoningEffort, model)

    let currentEffectiveEffort: string | undefined = normalizedBaseEffort
    let currentLogicalEffort: string | undefined = mappedBaseEffort
    let needsCompactionRefresh = false

    // If base effort is still unknown, infer it from the first recorded turn.
    if (!currentEffectiveEffort && canUpdateConfiguration) {
        for (const e of entries) {
            if (e.kind !== 'user' && e.kind !== 'assistant') continue
            const mappedEntryEffort = mapEffortToRequestValue(e.reasoningEffort, model)
            const entryEffort = normalizeReasoningEffort(mappedEntryEffort)
            if (entryEffort) {
                currentEffectiveEffort = entryEffort
                currentLogicalEffort = mappedEntryEffort
                break
            }
        }
    }

    const sessionState = options?.persistentSessionState
    const recordSnapshots =
        !options?.isSummaryRequest && options?.recordPersistentInstructionSnapshots !== false
    const supportsPersistent = modelSupportsPersistentReasoning(model)
    if (
        supportsPersistent &&
        sessionState &&
        recordSnapshots &&
        (sessionState.seenEntryIds.size > 0 ||
            sessionState.boundaries.size > 0 ||
            sessionState.turnBudgetAnchors.size > 0 ||
            sessionState.liveBoundaryEfforts.size > 0 ||
            sessionState.lastOpenTurn !== null ||
            Boolean(sessionState.lastTailEffort))
    ) {
        const sharesEntryIds = entries.some(
            (e) => Boolean(e?.id) && sessionState.seenEntryIds.has(e.id),
        )
        const sharesCompactedOpenTurn = entries.some(
            (e) =>
                e?.kind === 'compaction' &&
                typeof e.openTurnId === 'string' &&
                e.openTurnId.length > 0 &&
                (sessionState.turnBudgetAnchors.has(e.openTurnId) ||
                    sessionState.lastOpenTurn?.turnId === e.openTurnId),
        )
        if (!sharesEntryIds && !sharesCompactedOpenTurn) {
            // Conversation history for this sessionId was cleared, replaced, or fully compacted with no shared open turn.
            sessionState.boundaries.clear()
            sessionState.turnBudgetAnchors.clear()
            sessionState.seenEntryIds.clear()
            sessionState.liveBoundaryEfforts.clear()
            sessionState.lastOpenTurn = null
            sessionState.pendingLiveTurnAnchor = null
            sessionState.lastTailEffort = null
        }
    } else if (!supportsPersistent && sessionState && recordSnapshots) {
        sessionState.pendingLiveTurnAnchor = null
        sessionState.lastTailEffort = null
        sessionState.liveBoundaryEfforts.clear()
    }

    let lastCommittedEntryIndex = -1
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        const candidate = entries[i]
        if (
            (candidate?.kind === 'assistant' && isReplayableAssistant(candidate)) ||
            candidate?.kind === 'compaction'
        ) {
            lastCommittedEntryIndex = i
            break
        }
    }

    const resolveEntryCompactionLastKeptIndex = (
        compIndex: number,
        lastKeptId: string | undefined,
    ): number | undefined => {
        if (!lastKeptId) return undefined
        for (let k = compIndex + 1; k < entries.length; k += 1) {
            const candidate = entries[k]
            if (!candidate) continue
            if (candidate.kind === 'compaction') break
            if (candidate.id === lastKeptId) return k
        }
        return undefined
    }

    const checkEntryInPreCompactionTail = (
        entryIndex: number,
        entryTs: number | undefined,
        compTs: number | undefined,
        lastKeptIdx: number | undefined,
    ): boolean => {
        if (compTs === undefined && lastKeptIdx === undefined) return false
        if (lastKeptIdx !== undefined) {
            return entryIndex <= lastKeptIdx
        }
        return entryTs !== undefined && compTs !== undefined && entryTs < compTs
    }

    const hasCommittedPostCompactionResponse = (
        compIndex: number,
        compTs: number | undefined,
        lastKeptIdx: number | undefined,
    ): boolean => {
        for (let k = compIndex + 1; k < entries.length; k += 1) {
            const candidate = entries[k]
            if (!candidate) continue
            if (candidate.kind === 'compaction') return true
            if (candidate.kind === 'assistant' && isReplayableAssistant(candidate)) {
                const ts = isValidPersistentTimestampMs(candidate.createdAt)
                    ? Math.floor(candidate.createdAt)
                    : undefined
                if (!checkEntryInPreCompactionTail(k, ts, compTs, lastKeptIdx)) {
                    return true
                }
            }
        }
        return false
    }

    if (supportsPersistent && sessionState && recordSnapshots) {
        const pending = sessionState.pendingLiveTurnAnchor
        if (pending) {
            const anchorIdx = entries.findIndex((e) => e?.id === pending.anchorAfterEntryId)
            const compIdx =
                pending.compactionEpochId !== undefined
                    ? entries.findIndex(
                          (e) => e?.kind === 'compaction' && e.id === pending.compactionEpochId,
                      )
                    : -1
            let committedViaEntry = anchorIdx >= 0 && anchorIdx <= lastCommittedEntryIndex
            if (pending.compactionEpochId !== undefined) {
                if (compIdx < 0) {
                    committedViaEntry = false
                } else {
                    const compEntry = entries[compIdx] as CompactionEntry
                    const compTs = isValidPersistentTimestampMs(compEntry.createdAt)
                        ? Math.floor(compEntry.createdAt)
                        : undefined
                    const lastKeptIdx = resolveEntryCompactionLastKeptIndex(
                        compIdx,
                        compEntry.lastKeptEntryId,
                    )
                    const anchorRawTs =
                        anchorIdx >= 0 && isValidPersistentTimestampMs(entries[anchorIdx]?.createdAt)
                            ? Math.floor(entries[anchorIdx]!.createdAt)
                            : undefined
                    const anchorInPreCompTail =
                        anchorIdx <= compIdx ||
                        checkEntryInPreCompactionTail(anchorIdx, anchorRawTs, compTs, lastKeptIdx)
                    if (anchorInPreCompTail) {
                        committedViaEntry = hasCommittedPostCompactionResponse(
                            compIdx,
                            compTs,
                            lastKeptIdx,
                        )
                    }
                }
            }
            const committedViaCompaction =
                (anchorIdx < 0 || (pending.compactionEpochId !== undefined && compIdx < 0)) &&
                entries.some(
                    (e) =>
                        e?.kind === 'compaction' &&
                        e.openTurnId === pending.turnId &&
                        e.id !== pending.compactionEpochId &&
                        typeof e.openTurnStartedAt === 'number' &&
                        e.openTurnStartedAt >= pending.budgetAnchorMs,
                )
            if (committedViaEntry || committedViaCompaction) {
                const existing = sessionState.turnBudgetAnchors.get(pending.turnId)
                if (existing === undefined || pending.budgetAnchorMs > existing) {
                    sessionState.turnBudgetAnchors.set(pending.turnId, pending.budgetAnchorMs)
                }
                sessionState.lastOpenTurn = {
                    turnId: pending.turnId,
                    budgetAnchorMs:
                        sessionState.turnBudgetAnchors.get(pending.turnId) ??
                        pending.budgetAnchorMs,
                }
            }
            sessionState.pendingLiveTurnAnchor = null
        }
    }

    const persistentTracker = new PersistentContextTracker({
        model,
        toolNames: options?.toolNames,
        isSubAgent: options?.isSubAgent,
        sessionState,
        instructionSnapshots: options?.persistentInstructionSnapshots,
        recordSnapshots,
    })

    let hasPriorResponse = false
    let inOpenUserTurn = false
    let currentOpenTurnId: string | undefined
    let postCompactionTurnAnchor:
        | { turnId?: string; budgetAnchorMs?: number }
        | undefined
    const persistedKeptTurnAnchorByTurnId = new Map<string, number>()
    let lastBoundaryAnchorId = 'start'
    let activeCompactionId: string | undefined
    let activeCompactionTimestampMs: number | undefined
    let activeCompactionLastKeptIndex: number | undefined
    let activeCompactionHasCommittedResponse = true
    let activeCompactionRecoveryIsPersistent = true
    let lastPreCompactionStepTs: number | undefined
    let lastEmittedTimestampMs: number | undefined

    const resolveCompactionLastKeptIndex = resolveEntryCompactionLastKeptIndex

    const isSummaryReq = Boolean(options?.isSummaryRequest)
    const effectiveInputEnd =
        isSummaryReq && entries.length > 0 ? entries.length - 1 : entries.length

    const isEntryInPreCompactionTail = (
        entryIndex: number,
        entryTs: number | undefined,
        compTs: number | undefined = activeCompactionTimestampMs,
        lastKeptIdx: number | undefined = activeCompactionLastKeptIndex,
    ): boolean => checkEntryInPreCompactionTail(entryIndex, entryTs, compTs, lastKeptIdx)

    const hasPreCompactionAssistantAfter = (
        userIndex: number,
        compTs: number | undefined = activeCompactionTimestampMs,
        lastKeptIdx: number | undefined = activeCompactionLastKeptIndex,
    ): boolean => {
        if (compTs === undefined && lastKeptIdx === undefined) return false
        for (let m = userIndex + 1; m < effectiveInputEnd; m += 1) {
            const cand = entries[m]
            if (!cand || cand.kind === 'compaction') break
            const candTs = isValidPersistentTimestampMs(cand.createdAt)
                ? Math.floor(cand.createdAt)
                : undefined
            if (!checkEntryInPreCompactionTail(m, candTs, compTs, lastKeptIdx)) {
                break
            }
            if (cand.kind === 'assistant' && isReplayableAssistant(cand)) {
                return true
            }
        }
        return false
    }

    const scopedBoundaryKey = (rawKey: string): string =>
        formatPersistentBoundaryKey(rawKey, activeCompactionId)

    const resolveSummaryEpochWarmEffort = (
        compactionEpochId: string | undefined = activeCompactionId,
    ): string | undefined => {
        if (!isSummaryReq || !sessionState?.lastTailEffort) return undefined
        const parsed = parsePersistentBoundaryKey(sessionState.lastTailEffort.boundaryKey)
        if (parsed.compactionEpochId !== compactionEpochId) return undefined
        const mapped = mapEffortToRequestValue(sessionState.lastTailEffort.logicalEffort, model)
        if (isPersistentReasoningEffort(mapped) && !supportsPersistent) {
            return undefined
        }
        return mapped
    }
    let pendingToolBatchTimestampMs: number | undefined
    let pendingToolBatchLastId: string | undefined
    let pendingToolBatchIsLive = false

    const advanceEmittedTimestamp = (ts: number | undefined): number | undefined => {
        if (isValidPersistentTimestampMs(ts)) {
            const safeTs = Math.floor(ts)
            lastEmittedTimestampMs =
                lastEmittedTimestampMs === undefined
                    ? safeTs
                    : Math.max(lastEmittedTimestampMs, safeTs)
        }
        return lastEmittedTimestampMs
    }

    const clampSummaryEffort = (effort: string | undefined): string | undefined => {
        if (!options?.isSummaryRequest) return effort
        const mapped = mapEffortToRequestValue(effort, model) ?? effort
        return isPersistentReasoningEffort(mapped) || isPersistentReasoningEffort(effort)
            ? undefined
            : effort
    }

    const flushCompletedToolBatch = (
        forceLiveTail?: boolean,
        skipTrackerEmission = false,
    ): void => {
        if (pendingToolBatchTimestampMs === undefined) return
        const batchTs = pendingToolBatchTimestampMs
        const batchKey = pendingToolBatchLastId
            ? scopedBoundaryKey(`batch:${pendingToolBatchLastId}`)
            : undefined
        const isLiveBatch = forceLiveTail ?? pendingToolBatchIsLive
        pendingToolBatchTimestampMs = undefined
        pendingToolBatchLastId = undefined
        pendingToolBatchIsLive = false
        advanceEmittedTimestamp(batchTs)
        if (skipTrackerEmission) {
            persistentTracker.recordSkippedToolBatch(batchKey)
        } else {
            persistentTracker.applyCompletedToolBatch(input, batchTs, batchKey, isLiveBatch)
        }
    }

    /**
     * Reconstruct pre-compaction deadline renewals from retained turn entries when
     * in-memory PersistentSessionState is empty (e.g. after app restart or cache eviction).
     */
    const reconstructPreCompactionTurnAnchor = (
        scanStartIndex: number,
        initialAnchorMs: number,
        initialPersistent: boolean,
    ): number => {
        if (activeCompactionTimestampMs === undefined || initialAnchorMs >= activeCompactionTimestampMs) {
            return initialAnchorMs
        }
        const budget = persistentTracker.getEffectiveTurnBudget()
        if (!budget || budget.refreshIntervalSeconds <= 0) {
            return initialAnchorMs
        }
        const refreshMs = budget.refreshIntervalSeconds * 1000
        let anchorMs = initialAnchorMs
        let lastStepTs = initialAnchorMs
        let segmentPersistent = initialPersistent
        let batchTs: number | undefined
        let lastPreCompactionAssistantOpen = true

        const flushBatch = (skip: boolean): void => {
            if (batchTs === undefined) return
            lastStepTs = Math.max(lastStepTs, batchTs)
            if (!skip && segmentPersistent && batchTs - anchorMs >= refreshMs) {
                anchorMs = batchTs
            }
            batchTs = undefined
        }

        for (let k = scanStartIndex; k < effectiveInputEnd; k += 1) {
            const candidate = entries[k]
            if (!candidate || candidate.kind === 'compaction') {
                flushBatch(false)
                break
            }
            if (candidate.kind === 'toolResult') {
                if (!plan.assignedResultEntryIndexes.has(k)) continue
                const norm = codexCallId(candidate.toolCallId)
                if (plan.assignedResultByNormalized.get(norm) !== k) continue
                if (!lastPreCompactionAssistantOpen) break
                const ts = isValidPersistentTimestampMs(candidate.createdAt)
                    ? Math.floor(candidate.createdAt)
                    : undefined
                if (isEntryInPreCompactionTail(k, ts)) {
                    if (ts !== undefined) {
                        batchTs = batchTs === undefined ? ts : Math.max(batchTs, ts)
                    }
                } else {
                    flushBatch(false)
                    break
                }
                continue
            }
            if (candidate.kind === 'user') {
                const steerTs = isValidPersistentTimestampMs(candidate.createdAt)
                    ? Math.floor(candidate.createdAt)
                    : undefined
                const steerEffort =
                    effortForUser(candidate, k) ??
                    (segmentPersistent
                        ? 'persistent'
                        : (isSummaryReq ? currentLogicalEffort : targetEffort))
                const nextPersistent = isPersistentReasoningEffort(steerEffort)
                if (!isEntryInPreCompactionTail(k, steerTs) || !hasPreCompactionAssistantAfter(k)) {
                    flushBatch(!nextPersistent)
                    break
                }
                flushBatch(!nextPersistent)
                if (steerTs !== undefined) {
                    const effSteerTs = Math.max(lastStepTs, steerTs)
                    lastStepTs = effSteerTs
                    if (nextPersistent && effSteerTs - anchorMs >= refreshMs) {
                        anchorMs = effSteerTs
                    }
                }
                segmentPersistent = nextPersistent
                continue
            }
            if (candidate.kind === 'assistant') {
                if (!isReplayableAssistant(candidate)) {
                    if (
                        candidate.status === 'error' ||
                        candidate.status === 'aborted' ||
                        candidate.stopReason === 'error' ||
                        candidate.stopReason === 'aborted'
                    ) {
                        flushBatch(false)
                        break
                    }
                    continue
                }
                const asstTs = isValidPersistentTimestampMs(candidate.createdAt)
                    ? Math.floor(candidate.createdAt)
                    : undefined
                const asstEffort = mapEffortToRequestValue(candidate.reasoningEffort, model)
                const nextPersistent = asstEffort
                    ? isPersistentReasoningEffort(asstEffort)
                    : segmentPersistent
                if (!isEntryInPreCompactionTail(k, asstTs)) {
                    flushBatch(nextPersistent !== segmentPersistent)
                    break
                }
                const skipPreAssistantBatch = nextPersistent !== segmentPersistent
                flushBatch(skipPreAssistantBatch)
                const preAssistantTs = lastStepTs ?? asstTs
                if (
                    nextPersistent &&
                    preAssistantTs !== undefined &&
                    preAssistantTs - anchorMs >= refreshMs
                ) {
                    anchorMs = preAssistantTs
                }
                segmentPersistent = nextPersistent
                if (asstTs !== undefined) {
                    lastStepTs = Math.max(lastStepTs, asstTs)
                }
                const hasCalls = candidate.content.some((b) => b.type === 'toolCall')
                let missingRes = false
                if (hasCalls) {
                    for (let bi = 0; bi < candidate.content.length; bi += 1) {
                        const b = candidate.content[bi]
                        if (!b || b.type !== 'toolCall') continue
                        const sel = plan.selectedByBlockKey.get(blockKey(k, bi))
                        if (sel && !plan.assignedResultByNormalized.has(sel.normalized)) {
                            missingRes = true
                            break
                        }
                    }
                }
                const remainsOpen = hasCalls && !candidate.interrupted && !missingRes
                lastPreCompactionAssistantOpen = remainsOpen
                if (!remainsOpen) {
                    break
                }
            }
        }

        const effectiveTailEffort = isSummaryReq
            ? resolveSummaryEpochWarmEffort()
            : clampSummaryEffort(targetEffort)
        const tailPersistent =
            effectiveTailEffort !== undefined
                ? isPersistentReasoningEffort(effectiveTailEffort)
                : segmentPersistent
        flushBatch(tailPersistent !== segmentPersistent)
        return anchorMs
    }

    const resolvePostCompactionInheritance = (
        fallbackTurnId: string,
        scanStartIndex?: number,
        initialPersistent = false,
    ): { turnId: string; budgetAnchorMs?: number } | undefined => {
        if (inOpenUserTurn || !postCompactionTurnAnchor) return undefined
        const explicitTurnId = postCompactionTurnAnchor.turnId
        const inheritedTurnId =
            explicitTurnId ?? persistentTracker.getRecordedOpenTurnId() ?? fallbackTurnId
        const recordedAnchorMs = explicitTurnId
            ? persistentTracker.getRecordedTurnBudgetAnchor(explicitTurnId)
            : persistentTracker.getRecordedTurnBudgetAnchor(undefined)
        const persistedCompAnchorMs = postCompactionTurnAnchor.budgetAnchorMs
        const committedBaseAnchorMs =
            recordedAnchorMs !== undefined && persistedCompAnchorMs !== undefined
                ? Math.max(recordedAnchorMs, persistedCompAnchorMs)
                : (recordedAnchorMs ?? persistedCompAnchorMs)
        let inheritedAnchorMs = committedBaseAnchorMs
        if (inheritedAnchorMs !== undefined && scanStartIndex !== undefined) {
            inheritedAnchorMs = Math.max(
                inheritedAnchorMs,
                reconstructPreCompactionTurnAnchor(
                    scanStartIndex,
                    inheritedAnchorMs,
                    initialPersistent,
                ),
            )
        }
        persistentTracker.seedOpenTurnAnchor(inheritedTurnId, inheritedAnchorMs)
        const anchorToPersist =
            activeCompactionId === undefined || activeCompactionHasCommittedResponse
                ? inheritedAnchorMs
                : committedBaseAnchorMs
        if (supportsPersistent && sessionState && recordSnapshots && anchorToPersist !== undefined) {
            const existing = sessionState.turnBudgetAnchors.get(inheritedTurnId)
            if (existing === undefined || anchorToPersist > existing) {
                sessionState.turnBudgetAnchors.set(inheritedTurnId, anchorToPersist)
            }
            sessionState.lastOpenTurn = {
                turnId: inheritedTurnId,
                budgetAnchorMs:
                    sessionState.turnBudgetAnchors.get(inheritedTurnId) ?? anchorToPersist,
            }
        }
        return {
            turnId: inheritedTurnId,
            budgetAnchorMs: inheritedAnchorMs,
        }
    }

    const effortForUser = (entry: UserEntry, index: number): string | undefined => {
        const recordedEffort = mapEffortToRequestValue(entry.reasoningEffort, model)
        if (isSummaryReq && index === entries.length - 1) {
            return clampSummaryEffort(targetEffort ?? recordedEffort)
        }
        let hasLaterUser = false
        for (let nextIndex = index + 1; nextIndex < effectiveInputEnd; nextIndex += 1) {
            const next = entries[nextIndex]
            if (!next || next.kind === 'toolResult') continue
            if (next.kind === 'user') {
                hasLaterUser = true
                continue
            }
            if (next.kind === 'compaction') return recordedEffort
            if (isReplayableAssistant(next) && (hasPriorResponse || !hasLaterUser)) {
                // The response records the effort actually sent for this user batch.
                return mapEffortToRequestValue(next.reasoningEffort, model) ?? recordedEffort
            }
            return recordedEffort
        }
        if (isSummaryReq) {
            const recordedBoundaryEffort = mapEffortToRequestValue(
                persistentTracker.getRecordedBoundaryLogicalEffort(
                    scopedBoundaryKey(`user:${entry.id}`),
                ),
                model,
            )
            return recordedBoundaryEffort ?? recordedEffort
        }
        return hasPriorResponse || index === entries.length - 1
            ? targetEffort ?? recordedEffort
            : recordedEffort
    }

    const resolvePostCompactionRecoveryPersistent = (
        compIndex: number,
        compTs: number | undefined,
        lastKeptIdx: number | undefined,
    ): boolean => {
        let sawPreCompactionStep = false
        let lastPreCompactionPersistent = isPersistentReasoningEffort(currentLogicalEffort)
        let foundPostCompactionStep = false
        let firstPostCompactionPersistent = false

        for (let k = compIndex + 1; k < effectiveInputEnd; k += 1) {
            const candidate = entries[k]
            if (!candidate) continue
            if (candidate.kind === 'compaction') break
            if (candidate.kind === 'user') {
                const ts = isValidPersistentTimestampMs(candidate.createdAt)
                    ? Math.floor(candidate.createdAt)
                    : undefined
                const uEffort = effortForUser(candidate, k)
                const fallbackStepEffort =
                    sawPreCompactionStep && lastPreCompactionPersistent
                        ? 'persistent'
                        : (isSummaryReq
                              ? (resolveSummaryEpochWarmEffort() ?? currentLogicalEffort)
                              : clampSummaryEffort(targetEffort))
                const stepPersistent = isPersistentReasoningEffort(uEffort ?? fallbackStepEffort)
                if (
                    !foundPostCompactionStep &&
                    isEntryInPreCompactionTail(k, ts, compTs, lastKeptIdx) &&
                    hasPreCompactionAssistantAfter(k, compTs, lastKeptIdx)
                ) {
                    sawPreCompactionStep = true
                    lastPreCompactionPersistent = stepPersistent
                    continue
                }
                foundPostCompactionStep = true
                firstPostCompactionPersistent = stepPersistent
                break
            }
            if (candidate.kind === 'assistant') {
                if (!isReplayableAssistant(candidate)) continue
                const ts = isValidPersistentTimestampMs(candidate.createdAt)
                    ? Math.floor(candidate.createdAt)
                    : undefined
                const aEffort = mapEffortToRequestValue(candidate.reasoningEffort, model)
                const stepPersistent = aEffort
                    ? isPersistentReasoningEffort(aEffort)
                    : lastPreCompactionPersistent
                if (
                    !foundPostCompactionStep &&
                    isEntryInPreCompactionTail(k, ts, compTs, lastKeptIdx)
                ) {
                    sawPreCompactionStep = true
                    lastPreCompactionPersistent = stepPersistent
                    continue
                }
                foundPostCompactionStep = true
                firstPostCompactionPersistent = stepPersistent
                break
            }
        }

        const summaryWarmEffort = isSummaryReq ? resolveSummaryEpochWarmEffort() : undefined
        const postPersistent = foundPostCompactionStep
            ? firstPostCompactionPersistent
            : (isSummaryReq
                  ? (summaryWarmEffort !== undefined
                        ? isPersistentReasoningEffort(summaryWarmEffort)
                        : lastPreCompactionPersistent)
                  : isPersistentReasoningEffort(clampSummaryEffort(targetEffort)))
        return sawPreCompactionStep
            ? (lastPreCompactionPersistent && postPersistent)
            : postPersistent
    }

    const willReasoningEffortChange = (effort: string | undefined): boolean => {
        if (!effort) return false
        const normalizedEffort = normalizeReasoningEffort(effort)
        if (!normalizedEffort) return false
        if (!canUpdateConfiguration) {
            return normalizedEffort !== normalizeReasoningEffort(currentLogicalEffort)
        }
        if (currentEffectiveEffort === undefined) {
            return false
        }
        return normalizedEffort !== currentEffectiveEffort || needsCompactionRefresh
    }

    const applyReasoningEffort = (
        effort: string | undefined,
        allowCoalesce = true,
    ): boolean => {
        if (!effort) return false
        const normalizedEffort = normalizeReasoningEffort(effort)
        if (!normalizedEffort) return false
        if (!canUpdateConfiguration) {
            const changed = normalizedEffort !== normalizeReasoningEffort(currentLogicalEffort)
            currentLogicalEffort = effort
            return changed
        }
        if (currentEffectiveEffort === undefined) {
            currentEffectiveEffort = normalizedEffort
            currentLogicalEffort = effort
            return false
        }
        if (normalizedEffort !== currentEffectiveEffort || needsCompactionRefresh) {
            appendConfigurationUpdate(input, effort, allowCoalesce)
            currentEffectiveEffort = normalizedEffort
            currentLogicalEffort = effort
            needsCompactionRefresh = false
            return true
        }
        currentLogicalEffort = effort
        return false
    }

    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index]
        if (!entry) continue

        if (entry.kind === 'user') {
            const item = convertUserEntry(entry, model)
            if (!item) continue

            const isUncommittedCompactionUser =
                activeCompactionId !== undefined && !activeCompactionHasCommittedResponse
            const isLiveUserEntry = isSummaryReq
                ? index === entries.length - 1
                : (index > lastCommittedEntryIndex || isUncommittedCompactionUser)
            if (isLiveUserEntry) {
                persistentTracker.clearUncommittedBoundary(
                    scopedBoundaryKey(`after:${lastBoundaryAnchorId}`),
                )
            }
            const rawUserEffort = effortForUser(entry, index)
            const isTrailingSummaryTurn = isSummaryReq && index === entries.length - 1
            if (isTrailingSummaryTurn) {
                const priorTailKey = scopedBoundaryKey(`after:${lastBoundaryAnchorId}`)
                const priorTailSnap = persistentTracker.getRecordedBoundarySnapshot(priorTailKey)
                const priorTailEffort = mapEffortToRequestValue(
                    persistentTracker.getRecordedBoundaryLogicalEffort(priorTailKey),
                    model,
                )
                const priorEffectiveCandidate = priorTailEffort ?? currentLogicalEffort
                const priorWillChange = willReasoningEffortChange(priorTailEffort)
                const priorNeedsSync =
                    Boolean(priorTailSnap) ||
                    persistentTracker.needsSyncForEffort(priorEffectiveCandidate, priorTailKey)
                if (priorWillChange || priorNeedsSync) {
                    flushCompletedToolBatch(false, true)
                    const priorChanged = applyReasoningEffort(priorTailEffort)
                    if (priorChanged || priorNeedsSync) {
                        const inheritedPrior = resolvePostCompactionInheritance(priorTailKey)
                        if (inheritedPrior) {
                            currentOpenTurnId = inheritedPrior.turnId
                        }
                        persistentTracker.applyEffortBoundary(
                            input,
                            priorTailEffort ?? currentLogicalEffort,
                            lastEmittedTimestampMs,
                            {
                                isNewUserTurn: false,
                                turnId: currentOpenTurnId ?? priorTailKey,
                                boundaryKey: priorTailKey,
                                budgetAnchorTimestampMs: inheritedPrior?.budgetAnchorMs,
                                isLiveTail: false,
                            },
                        )
                    }
                }
            }
            const resolvedUserEffort = isTrailingSummaryTurn
                ? clampSummaryEffort(rawUserEffort)
                : rawUserEffort
            const clampedTargetEffort = clampSummaryEffort(targetEffort)
            const preFlushEffortCandidate = isTrailingSummaryTurn
                ? currentLogicalEffort
                : isSummaryReq
                  ? (resolvedUserEffort ?? currentLogicalEffort)
                  : (resolvedUserEffort ?? currentLogicalEffort ?? clampedTargetEffort)
            const skipBatchBeforeUser = !isPersistentReasoningEffort(preFlushEffortCandidate)
            flushCompletedToolBatch(
                !isSummaryReq && isLiveUserEntry ? true : undefined,
                skipBatchBeforeUser,
            )
            applyReasoningEffort(resolvedUserEffort, !isTrailingSummaryTurn)
            const effectiveTurnEffort = isTrailingSummaryTurn
                ? (resolvedUserEffort ?? clampedTargetEffort)
                : isSummaryReq
                  ? (resolvedUserEffort ?? currentLogicalEffort)
                  : (resolvedUserEffort ?? currentLogicalEffort ?? clampedTargetEffort)
            if (!isSummaryReq && isLiveUserEntry) {
                persistentTracker.recordLiveBoundaryEffort(
                    scopedBoundaryKey(`user:${entry.id}`),
                    effectiveTurnEffort,
                )
            }
            const inheritedPostCompaction = resolvePostCompactionInheritance(
                entry.id,
                index + 1,
                isPersistentReasoningEffort(effectiveTurnEffort),
            )
            const continuesPostCompactionOpenTurn = inheritedPostCompaction !== undefined
            const isNewUserTurn = !inOpenUserTurn && !continuesPostCompactionOpenTurn
            let budgetAnchorTimestampMs: number | undefined
            if (inheritedPostCompaction) {
                currentOpenTurnId = inheritedPostCompaction.turnId
                budgetAnchorTimestampMs = inheritedPostCompaction.budgetAnchorMs
                postCompactionTurnAnchor = undefined
            } else if (isNewUserTurn) {
                currentOpenTurnId = entry.id
                postCompactionTurnAnchor = undefined
                const rawTurnStartMs = isValidPersistentTimestampMs(entry.createdAt)
                    ? Math.floor(entry.createdAt)
                    : undefined
                const recordedTurnAnchor =
                    activeCompactionId !== undefined
                        ? persistentTracker.getRecordedTurnBudgetAnchor(entry.id)
                        : undefined
                const persistedKeptAnchor =
                    activeCompactionId !== undefined
                        ? persistedKeptTurnAnchorByTurnId.get(entry.id)
                        : undefined
                let baseAnchorMs = rawTurnStartMs
                if (recordedTurnAnchor !== undefined) {
                    baseAnchorMs =
                        baseAnchorMs !== undefined
                            ? Math.max(baseAnchorMs, recordedTurnAnchor)
                            : recordedTurnAnchor
                }
                if (persistedKeptAnchor !== undefined) {
                    baseAnchorMs =
                        baseAnchorMs !== undefined
                            ? Math.max(baseAnchorMs, persistedKeptAnchor)
                            : persistedKeptAnchor
                }
                const committedBaseAnchorMs = baseAnchorMs
                if (baseAnchorMs !== undefined) {
                    budgetAnchorTimestampMs =
                        activeCompactionId !== undefined
                            ? Math.max(
                                  baseAnchorMs,
                                  reconstructPreCompactionTurnAnchor(
                                      index + 1,
                                      baseAnchorMs,
                                      isPersistentReasoningEffort(effectiveTurnEffort),
                                  ),
                              )
                            : baseAnchorMs
                }
                persistentTracker.seedOpenTurnAnchor(currentOpenTurnId, budgetAnchorTimestampMs)
                const anchorToPersist =
                    activeCompactionId === undefined || activeCompactionHasCommittedResponse
                        ? budgetAnchorTimestampMs
                        : committedBaseAnchorMs
                if (
                    supportsPersistent &&
                    sessionState &&
                    recordSnapshots &&
                    index <= lastCommittedEntryIndex &&
                    anchorToPersist !== undefined
                ) {
                    const existing = sessionState.turnBudgetAnchors.get(currentOpenTurnId)
                    if (existing === undefined || anchorToPersist > existing) {
                        sessionState.turnBudgetAnchors.set(
                            currentOpenTurnId,
                            anchorToPersist,
                        )
                    }
                    sessionState.lastOpenTurn = {
                        turnId: currentOpenTurnId,
                        budgetAnchorMs:
                            sessionState.turnBudgetAnchors.get(currentOpenTurnId) ??
                            anchorToPersist,
                    }
                }
            }
            const userBoundaryKey = scopedBoundaryKey(`user:${entry.id}`)
            const rawUserTs = isValidPersistentTimestampMs(entry.createdAt)
                ? Math.floor(entry.createdAt)
                : undefined
            let userRenewalCheckTs: number | undefined
            if (
                isEntryInPreCompactionTail(index, rawUserTs) &&
                hasPreCompactionAssistantAfter(index)
            ) {
                if (rawUserTs !== undefined) {
                    lastPreCompactionStepTs =
                        lastPreCompactionStepTs === undefined
                            ? rawUserTs
                            : Math.max(lastPreCompactionStepTs, rawUserTs)
                }
                if (!activeCompactionRecoveryIsPersistent) {
                    userRenewalCheckTs = lastPreCompactionStepTs ?? budgetAnchorTimestampMs ?? rawUserTs
                }
            }
            const effectiveUserTimestampMs =
                advanceEmittedTimestamp(entry.createdAt) ??
                (isValidPersistentTimestampMs(entry.createdAt) ? entry.createdAt : undefined)
            persistentTracker.applyEffortBoundary(
                input,
                effectiveTurnEffort,
                effectiveUserTimestampMs,
                {
                    isNewUserTurn,
                    turnId: currentOpenTurnId ?? entry.id,
                    boundaryKey: userBoundaryKey,
                    budgetAnchorTimestampMs,
                    isLiveTail: isLiveUserEntry,
                    renewalCheckTimestampMs: userRenewalCheckTs,
                },
            )
            inOpenUserTurn = true
            input.push(item)
            lastBoundaryAnchorId = entry.id
            continue
        }

        if (entry.kind === 'assistant') {
            hasPriorResponse = true
            if (!isReplayableAssistant(entry)) {
                if (
                    entry.status === 'error' ||
                    entry.status === 'aborted' ||
                    entry.stopReason === 'error' ||
                    entry.stopReason === 'aborted'
                ) {
                    const closingTurnId = currentOpenTurnId
                    inOpenUserTurn = false
                    currentOpenTurnId = undefined
                    postCompactionTurnAnchor = undefined
                    persistentTracker.notifyOpenTurnClosed(closingTurnId)
                }
                continue
            }
            const items = convertAssistantEntry(entry, index, model, plan)
            const hasToolCalls = entry.content.some((block) => block.type === 'toolCall')
            let hasMissingToolResult = false
            if (hasToolCalls) {
                for (let blockIndex = 0; blockIndex < entry.content.length; blockIndex += 1) {
                    const block = entry.content[blockIndex]
                    if (!block || block.type !== 'toolCall') continue
                    const selected = plan.selectedByBlockKey.get(blockKey(index, blockIndex))
                    if (selected && !plan.assignedResultByNormalized.has(selected.normalized)) {
                        hasMissingToolResult = true
                        break
                    }
                }
            }
            const turnRemainsOpen =
                hasToolCalls && !entry.interrupted && !hasMissingToolResult

            if (items.length > 0) {
                const isUncommittedCompactionAssistant =
                    !isSummaryReq &&
                    activeCompactionId !== undefined &&
                    !activeCompactionHasCommittedResponse
                const boundaryKey = scopedBoundaryKey(`after:${lastBoundaryAnchorId}`)
                const assistantEffort = mapEffortToRequestValue(entry.reasoningEffort, model)
                const assistantEffectiveCandidate =
                    assistantEffort ?? currentLogicalEffort ?? targetEffort
                const assistantOverridesToolBatch =
                    persistentTracker.hasRecordedBoundarySnapshot(boundaryKey) ||
                    willReasoningEffortChange(assistantEffort) ||
                    persistentTracker.needsSyncForEffort(assistantEffectiveCandidate, boundaryKey)
                flushCompletedToolBatch(
                    isUncommittedCompactionAssistant ? true : false,
                    assistantOverridesToolBatch,
                )
                const inheritedPostCompaction = resolvePostCompactionInheritance(
                    `assistant:${entry.id}`,
                    index + 1,
                    isPersistentReasoningEffort(assistantEffectiveCandidate),
                )
                let budgetAnchorTimestampMs: number | undefined
                if (inheritedPostCompaction) {
                    currentOpenTurnId = inheritedPostCompaction.turnId
                    budgetAnchorTimestampMs = inheritedPostCompaction.budgetAnchorMs
                    postCompactionTurnAnchor = undefined
                } else if (!inOpenUserTurn) {
                    currentOpenTurnId = `assistant:${entry.id}`
                }
                // Rebuild the update sent at the boundary before this response.
                const rawAssistantTs = isValidPersistentTimestampMs(entry.createdAt)
                    ? Math.floor(entry.createdAt)
                    : undefined
                const isPreCompactionAssistant = isEntryInPreCompactionTail(index, rawAssistantTs)
                const assistantRenewalCheckTs =
                    !activeCompactionRecoveryIsPersistent && isPreCompactionAssistant
                        ? (lastPreCompactionStepTs ?? budgetAnchorTimestampMs ?? rawAssistantTs)
                        : undefined
                const changed = applyReasoningEffort(assistantEffort)
                const effectiveAssistantEffort =
                    assistantEffort ?? currentLogicalEffort ?? targetEffort
                if (
                    changed ||
                    persistentTracker.needsSyncForEffort(effectiveAssistantEffort, boundaryKey)
                ) {
                    persistentTracker.applyEffortBoundary(
                        input,
                        effectiveAssistantEffort,
                        lastEmittedTimestampMs ?? entry.createdAt,
                        {
                            isNewUserTurn: false,
                            turnId: currentOpenTurnId ?? `assistant:${entry.id}`,
                            boundaryKey,
                            budgetAnchorTimestampMs,
                            isLiveTail: isUncommittedCompactionAssistant,
                            renewalCheckTimestampMs: assistantRenewalCheckTs,
                        },
                    )
                }
                if (isPreCompactionAssistant && rawAssistantTs !== undefined) {
                    lastPreCompactionStepTs =
                        lastPreCompactionStepTs === undefined
                            ? rawAssistantTs
                            : Math.max(lastPreCompactionStepTs, rawAssistantTs)
                }
                input.push(...items)
                lastBoundaryAnchorId = entry.id
                advanceEmittedTimestamp(entry.createdAt)
            }
            inOpenUserTurn = turnRemainsOpen
            if (!turnRemainsOpen) {
                const closingTurnId = currentOpenTurnId
                currentOpenTurnId = undefined
                postCompactionTurnAnchor = undefined
                persistentTracker.notifyOpenTurnClosed(closingTurnId)
            }
            continue
        }

        if (entry.kind === 'toolResult') {
            // Emit only pre-assigned results (after-call, first valid, exact/legacy match).
            if (!plan.assignedResultEntryIndexes.has(index)) {
                continue
            }
            const normalized = codexCallId(entry.toolCallId)
            const assignedIndex = plan.assignedResultByNormalized.get(normalized)
            if (assignedIndex !== index) {
                continue
            }
            input.push(convertToolResultEntry(entry, model, normalized))
            lastBoundaryAnchorId = entry.id
            pendingToolBatchLastId = entry.id
            pendingToolBatchIsLive =
                !isSummaryReq &&
                (index > lastCommittedEntryIndex ||
                    (activeCompactionId !== undefined && !activeCompactionHasCommittedResponse))
            if (isValidPersistentTimestampMs(entry.createdAt)) {
                const safeToolTs = Math.floor(entry.createdAt)
                if (isEntryInPreCompactionTail(index, safeToolTs)) {
                    lastPreCompactionStepTs =
                        lastPreCompactionStepTs === undefined
                            ? safeToolTs
                            : Math.max(lastPreCompactionStepTs, safeToolTs)
                }
                advanceEmittedTimestamp(safeToolTs)
                pendingToolBatchTimestampMs =
                    pendingToolBatchTimestampMs === undefined
                        ? safeToolTs
                        : Math.max(pendingToolBatchTimestampMs, safeToolTs)
            }
            continue
        }

        if (entry.kind === 'compaction') {
            flushCompletedToolBatch()
            hasPriorResponse = true
            inOpenUserTurn = false
            currentOpenTurnId = undefined
            const validOpenTurnStartedAt = isValidPersistentTimestampMs(entry.openTurnStartedAt)
                ? Math.floor(entry.openTurnStartedAt)
                : undefined
            const openTurnUserKeptInTail =
                typeof entry.openTurnId === 'string' &&
                entry.openTurnId.length > 0 &&
                entries
                    .slice(index + 1)
                    .some(
                        (candidate) =>
                            candidate?.kind === 'user' && candidate.id === entry.openTurnId,
                    )
            if (openTurnUserKeptInTail && entry.openTurnId) {
                postCompactionTurnAnchor = undefined
                if (validOpenTurnStartedAt !== undefined) {
                    persistedKeptTurnAnchorByTurnId.set(entry.openTurnId, validOpenTurnStartedAt)
                }
            } else {
                postCompactionTurnAnchor =
                    entry.openTurnId || validOpenTurnStartedAt !== undefined
                        ? {
                              turnId: entry.openTurnId,
                              budgetAnchorMs: validOpenTurnStartedAt,
                          }
                        : undefined
            }
            input.push(convertCompactionEntry(entry))
            lastBoundaryAnchorId = entry.id
            activeCompactionId = entry.id
            activeCompactionTimestampMs = isValidPersistentTimestampMs(entry.createdAt)
                ? Math.floor(entry.createdAt)
                : lastEmittedTimestampMs
            activeCompactionLastKeptIndex = resolveCompactionLastKeptIndex(
                index,
                entry.lastKeptEntryId,
            )
            activeCompactionHasCommittedResponse = hasCommittedPostCompactionResponse(
                index,
                activeCompactionTimestampMs,
                activeCompactionLastKeptIndex,
            )
            if (!activeCompactionHasCommittedResponse) {
                persistentTracker.purgeUncommittedCompactionEpoch(entry.id)
            }
            lastPreCompactionStepTs = undefined
            activeCompactionRecoveryIsPersistent = resolvePostCompactionRecoveryPersistent(
                index,
                activeCompactionTimestampMs,
                activeCompactionLastKeptIndex,
            )
            advanceEmittedTimestamp(entry.createdAt)
            if (
                canUpdateConfiguration &&
                currentEffectiveEffort !== undefined &&
                normalizedBaseEffort !== undefined &&
                currentEffectiveEffort !== normalizedBaseEffort
            ) {
                // OpenAI Responses API specifies that after explicit compaction,
                // a fresh configuration_update must be added for the subsequent user turn.
                needsCompactionRefresh = true
            }
        }
    }

    // The active setting takes effect on this request, even without a new user turn.
    const isSummaryRequest = Boolean(options?.isSummaryRequest)
    const effectiveTargetEffort = clampSummaryEffort(targetEffort)
    const tailEffectiveEffortCandidate = isSummaryRequest
        ? effectiveTargetEffort
        : effectiveTargetEffort ?? currentLogicalEffort
    const tailBoundaryKey = scopedBoundaryKey(`after:${lastBoundaryAnchorId}`)
    const tailNeedsPersistentSync =
        input.length > 0 &&
        persistentTracker.needsLiveTailSync(tailEffectiveEffortCandidate, tailBoundaryKey)
    const tailWillChangeEffort = willReasoningEffortChange(effectiveTargetEffort)
    const tailOverridesToolBatch = tailWillChangeEffort || tailNeedsPersistentSync

    flushCompletedToolBatch(true, tailOverridesToolBatch)

    const tailChanged = applyReasoningEffort(effectiveTargetEffort)
    const tailEffectiveEffort = isSummaryRequest
        ? effectiveTargetEffort
        : effectiveTargetEffort ?? currentLogicalEffort
    if (
        tailChanged ||
        tailNeedsPersistentSync ||
        (input.length > 0 &&
            persistentTracker.needsLiveTailSync(tailEffectiveEffort, tailBoundaryKey))
    ) {
        const inheritedTail = resolvePostCompactionInheritance(tailBoundaryKey)
        if (inheritedTail) {
            currentOpenTurnId = inheritedTail.turnId
        }
        persistentTracker.recordLiveBoundaryEffort(tailBoundaryKey, tailEffectiveEffort, true)
        persistentTracker.applyEffortBoundary(
            input,
            tailEffectiveEffort,
            lastEmittedTimestampMs,
            {
                isNewUserTurn: false,
                turnId: currentOpenTurnId ?? tailBoundaryKey,
                boundaryKey: tailBoundaryKey,
                budgetAnchorTimestampMs: inheritedTail?.budgetAnchorMs,
                isLiveTail: true,
            },
        )
    } else {
        persistentTracker.clearUncommittedBoundary(tailBoundaryKey)
        if (!isSummaryReq && tailEffectiveEffort) {
            persistentTracker.recordLiveBoundaryEffort(tailBoundaryKey, tailEffectiveEffort, true)
        }
    }

    if (supportsPersistent && sessionState && recordSnapshots) {
        const entriesTouchPersistent =
            isPersistentReasoningEffort(mappedBaseEffort) ||
            isPersistentReasoningEffort(targetEffort) ||
            entries.some(
                (e) =>
                    (e?.kind === 'user' || e?.kind === 'assistant') &&
                    isPersistentReasoningEffort(
                        mapEffortToRequestValue(e.reasoningEffort, model) ?? e.reasoningEffort,
                    ),
            )
        const hasCorePersistentData =
            sessionState.boundaries.size > 0 ||
            sessionState.turnBudgetAnchors.size > 0 ||
            sessionState.lastOpenTurn !== null ||
            Boolean(sessionState.pendingLiveTurnAnchor)
        if (!hasCorePersistentData && !entriesTouchPersistent) {
            sessionState.liveBoundaryEfforts.clear()
            sessionState.lastTailEffort = null
            sessionState.seenEntryIds.clear()
        } else {
            const liveEntryIds = new Set<string>()
            for (const e of entries) {
                if (e?.id) liveEntryIds.add(e.id)
            }
            sessionState.seenEntryIds.clear()
            for (const id of liveEntryIds) {
                sessionState.seenEntryIds.add(id)
            }
            for (const key of Array.from(sessionState.boundaries.keys())) {
                const { compactionEpochId, refId } = parsePersistentBoundaryKey(key)
                if (
                    (compactionEpochId !== undefined && !liveEntryIds.has(compactionEpochId)) ||
                    (refId !== 'start' && !liveEntryIds.has(refId))
                ) {
                    sessionState.boundaries.delete(key)
                }
            }
            for (const key of Array.from(sessionState.liveBoundaryEfforts.keys())) {
                const { compactionEpochId, refId } = parsePersistentBoundaryKey(key)
                if (
                    (compactionEpochId !== undefined && !liveEntryIds.has(compactionEpochId)) ||
                    (refId !== 'start' && !liveEntryIds.has(refId))
                ) {
                    sessionState.liveBoundaryEfforts.delete(key)
                }
            }
            if (sessionState.lastTailEffort) {
                const { compactionEpochId, refId } = parsePersistentBoundaryKey(
                    sessionState.lastTailEffort.boundaryKey,
                )
                if (
                    (compactionEpochId !== undefined && !liveEntryIds.has(compactionEpochId)) ||
                    (refId !== 'start' && !liveEntryIds.has(refId))
                ) {
                    sessionState.lastTailEffort = null
                }
            }
            const activeOpenTurnId = sessionState.lastOpenTurn?.turnId
            for (const turnId of Array.from(sessionState.turnBudgetAnchors.keys())) {
                if (!liveEntryIds.has(turnId) && turnId !== activeOpenTurnId) {
                    sessionState.turnBudgetAnchors.delete(turnId)
                }
            }
        }
    }

    return input
}
