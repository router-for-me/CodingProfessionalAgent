import { extractMemoryCitations } from '@cpa/plugin-sdk'
import type {
    AssistantEntry,
    CompactionEntry,
    ContentBlock,
    ConversationEntry,
    DisplayChatMessage,
    DisplayCompaction,
    DisplayMessage,
    DisplayMessageImage,
    DisplayMessagePart,
    DisplayToolStatus,
    ToolResultEntry,
    UserEntry,
} from './types'

const INTERNAL_VISIBLE_TOOL_NAMES = new Set<string>([
    'bot_notify_user',
    'ask',
])
const INTERACTIVE_VISIBLE_TOOL_NAMES = new Set<string>(['ask'])

export function isBotInternalVisibleToolName(toolName: string): boolean {
    return INTERNAL_VISIBLE_TOOL_NAMES.has(toolName)
}

/**
 * Returns true for user-facing Bot tools that block waiting for user interaction
 * (so remote mirrors should surface unread immediately when execution begins).
 */
export function isBotInteractiveVisibleToolName(toolName: string): boolean {
    return INTERACTIVE_VISIBLE_TOOL_NAMES.has(toolName)
}

function extractNonEmptyString(record: Record<string, unknown> | undefined, keys: readonly string[]): string {
    if (!record) return ''
    for (const key of keys) {
        const value = record[key]
        if (typeof value === 'string') {
            const trimmed = value.trim()
            if (trimmed.length > 0) return trimmed
        }
    }
    return ''
}

export function extractVisibleBotToolDisplayText(
    toolName: string,
    args: unknown,
    details?: unknown,
): string {
    if (!INTERNAL_VISIBLE_TOOL_NAMES.has(toolName)) return ''
    const detailsRecord =
        details && typeof details === 'object' && !Array.isArray(details)
            ? (details as Record<string, unknown>)
            : undefined
    const argsRecord =
        args && typeof args === 'object' && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : undefined
    if (toolName === 'bot_notify_user') {
        return (
            extractNonEmptyString(detailsRecord, ['message']) ||
            extractNonEmptyString(argsRecord, ['message'])
        )
    }
    if (toolName === 'ask') {
        const questionKeys = ['question', 'prompt', 'query', 'text'] as const
        return (
            extractNonEmptyString(detailsRecord, questionKeys) ||
            extractNonEmptyString(argsRecord, questionKeys)
        )
    }
    return ''
}

export function hasRenderableVisibleBotToolArgs(
    toolName: string,
    args: unknown,
    details?: unknown,
): boolean {
    return extractVisibleBotToolDisplayText(toolName, args, details).length > 0
}

/**
 * Returns true when an assistant entry produces directly rendered visible text
 * or visible error text (excluding unexecuted tool calls).
 */
export function hasVisibleBotAssistantTextOrError(entry: AssistantEntry): boolean {
    if (entry.visibility === 'internal') return false
    if (typeof entry.errorMessage === 'string' && entry.errorMessage.trim().length > 0) {
        return true
    }
    return entry.content.some(
        (block) => block.type === 'text' && block.text.trim().length > 0,
    )
}

/**
 * Returns true when an assistant entry produces user-visible content in a Bot session:
 * non-empty visible text, visible error text, or a renderable user-facing tool call
 * (bot_notify_user / ask). Purely internal or tool-only background activity returns false.
 */
export function hasVisibleBotAssistantEntryContent(entry: AssistantEntry): boolean {
    if (hasVisibleBotAssistantTextOrError(entry)) return true
    const allowToolCalls = entry.status !== 'aborted' && entry.status !== 'error'
    if (!allowToolCalls) return false
    return entry.content.some(
        (block) =>
            block.type === 'toolCall' &&
            hasRenderableVisibleBotToolArgs(block.name, block.arguments),
    )
}

/**
 * Captures a stable signature map of user-visible Bot assistant messages so callers
 * can detect whether a run actually sent new dialog content to the user.
 */
export function snapshotVisibleBotReplies(
    entries: readonly ConversationEntry[],
): Map<string, string> {
    const projected = projectConversation([...entries], { isBotSession: true })
    const snapshot = new Map<string, string>()
    for (const item of projected) {
        if (item.kind !== 'message' || item.role !== 'assistant') continue
        const visibleParts: string[] = []
        for (const part of item.parts ?? []) {
            if (part.type === 'text') {
                const trimmed = part.text.trim()
                if (trimmed.length > 0) {
                    visibleParts.push(`t:${trimmed}`)
                }
            } else if (
                part.type === 'tool_call' &&
                part.status !== 'error' &&
                part.status !== 'aborted' &&
                part.status !== 'rejected'
            ) {
                const displayText = extractVisibleBotToolDisplayText(
                    part.name,
                    part.args,
                    part.details,
                )
                if (displayText.length > 0) {
                    visibleParts.push(`c:${part.id}:${part.name}:${displayText}`)
                }
            }
        }
        const fallbackText =
            visibleParts.length === 0 && typeof item.content === 'string'
                ? item.content.trim()
                : ''
        const errorText =
            typeof item.errorMessage === 'string' ? item.errorMessage.trim() : ''
        if (visibleParts.length === 0 && !fallbackText && !errorText) {
            continue
        }
        snapshot.set(
            item.id,
            JSON.stringify({ parts: visibleParts, fallbackText, errorText }),
        )
    }
    return snapshot
}

/**
 * Returns true when `entries` contain any newly added or updated user-visible Bot
 * assistant reply compared against a pre-run `before` snapshot.
 */
export function hasNewVisibleBotReply(
    before: ReadonlyMap<string, string>,
    entries: readonly ConversationEntry[],
): boolean {
    const after = snapshotVisibleBotReplies(entries)
    for (const [id, signature] of after) {
        if (before.get(id) !== signature) {
            return true
        }
    }
    return false
}

// Canonical opening sentences for legacy Bot wakeup prompts that lost visibility metadata on earlier reloads.
const LEGACY_BOT_WAKEUP_OPENINGS = [
    '[CPA Bot Initial Wakeup] You have been started or resumed.',
    '[CPA Bot Self-Trigger Wakeup] Your scheduled self-trigger timer has fired.',
    '[CPA Bot 3-Minute Fallback Reminder] Your previous run finished without scheduling a valid future self-trigger timer.',
] as const

const SYSTEM_NOTICE_USER_PREFIX = '[System notice] '
const LEGACY_SYSTEM_CONTEXT_PREFIX = '[Legacy system context]\n'

export interface ProjectConversationOptions {
    isBotSession?: boolean
}

function getSingleTextBlock(entry: UserEntry): string | null {
    if (entry.content.length !== 1 || entry.content[0]?.type !== 'text') {
        return null
    }
    return entry.content[0].text
}

function isLegacyBotWakeupUserEntry(entry: UserEntry): boolean {
    const text = getSingleTextBlock(entry)
    if (text === null) return false
    const trimmed = text.trimStart()
    return LEGACY_BOT_WAKEUP_OPENINGS.some((prefix) => trimmed.startsWith(prefix))
}

function isSystemNoticeUserEntry(entry: UserEntry): boolean {
    const text = getSingleTextBlock(entry)
    if (text === null) return false
    return text.trimStart().startsWith(SYSTEM_NOTICE_USER_PREFIX)
}

function isLegacySystemContextUserEntry(entry: UserEntry): boolean {
    const text = getSingleTextBlock(entry)
    if (text === null) return false
    return text.startsWith(LEGACY_SYSTEM_CONTEXT_PREFIX)
}

/**
 * Project canonical conversation entries into UI-consumable display messages.
 * Tool results are attached to adjacent assistant tool cards and never emitted
 * as standalone bubbles. Compaction becomes a separator item only.
 * Internal and system-triggered entries are suppressed except for
 * explicit user-facing tool calls (bot_notify_user, ask).
 */
export function projectConversation(
    entries: ConversationEntry[],
    options?: ProjectConversationOptions,
): DisplayMessage[] {
    const display: DisplayMessage[] = []
    const isBotSession = options?.isBotSession === true
    let index = 0
    // Tracks previously persisted Bot wakeup turns that lost visibility='internal' on hydrate.
    let inLegacyInternalBotTurn = false
    // Distinguishes consecutive assistant turns separated only by hidden internal user triggers.
    let suppressedTurnBoundaryId: string | undefined

    while (index < entries.length) {
        const entry = entries[index]

        if (entry.kind === 'user') {
            // Explicit visibility metadata always takes precedence over legacy text heuristics.
            if (entry.visibility === 'visible') {
                inLegacyInternalBotTurn = false
                suppressedTurnBoundaryId = undefined
                display.push(projectUser(entry))
                index += 1
                continue
            }

            const isSystemNotice = isSystemNoticeUserEntry(entry)
            const isLegacySystemContext =
                entry.visibility === undefined && isLegacySystemContextUserEntry(entry)
            const isLegacyBotWakeup =
                isBotSession &&
                entry.visibility === undefined &&
                isLegacyBotWakeupUserEntry(entry)
            const isInternalUser =
                entry.visibility === 'internal' ||
                isLegacyBotWakeup ||
                isLegacySystemContext ||
                (entry.visibility === undefined && isSystemNotice)

            if (!isInternalUser) {
                inLegacyInternalBotTurn = false
                suppressedTurnBoundaryId = undefined
                display.push(projectUser(entry))
            } else if (isLegacyBotWakeup) {
                inLegacyInternalBotTurn = true
                suppressedTurnBoundaryId = entry.id
            } else if (
                entry.visibility === 'internal' &&
                !isSystemNotice &&
                !isLegacySystemContext
            ) {
                inLegacyInternalBotTurn = false
                suppressedTurnBoundaryId = entry.id
            }
            index += 1
            continue
        }

        if (entry.kind === 'assistant') {
            const toolResults: ToolResultEntry[] = []
            let cursor = index + 1
            while (
                cursor < entries.length &&
                entries[cursor].kind === 'toolResult'
            ) {
                toolResults.push(entries[cursor] as ToolResultEntry)
                cursor += 1
            }
            // Explicit visible assistant entries (such as standalone alerts) following a hidden
            // internal turn bypass legacy internal suppression and occupy their own turn boundary.
            const isExplicitVisibleStandalone =
                entry.visibility === 'visible' &&
                (suppressedTurnBoundaryId !== undefined || inLegacyInternalBotTurn)
            const forceInternal =
                entry.visibility === undefined && inLegacyInternalBotTurn
            const turnBoundaryId = isExplicitVisibleStandalone
                ? entry.id
                : suppressedTurnBoundaryId
            const projected = projectAssistant(
                entry,
                toolResults,
                forceInternal,
                turnBoundaryId,
            )
            if (projected !== null) {
                display.push(projected)
            }
            index = cursor
            continue
        }

        if (entry.kind === 'compaction') {
            // Bot session compaction runs strictly in the background with no frontend divider.
            const isInternalCompaction =
                isBotSession ||
                entry.visibility === 'internal' ||
                (entry.visibility === undefined && inLegacyInternalBotTurn)
            if (!isInternalCompaction) {
                display.push(projectCompaction(entry))
            }
            index += 1
            continue
        }

        // Orphan tool results are not shown as fallback bubbles.
        index += 1
    }

    return display
}

function projectUser(entry: UserEntry): DisplayChatMessage {
    const text = joinTextBlocks(entry.content)
    const parts = contentToDisplayParts(entry.content, new Map())
    const images = extractUserImages(entry)
    const pausedMs =
        typeof entry.pausedMs === 'number' && Number.isFinite(entry.pausedMs) && entry.pausedMs > 0
            ? entry.pausedMs
            : undefined
    return {
        kind: 'message',
        id: entry.id,
        sessionId: entry.sessionId,
        role: 'user',
        content: text,
        ...(entry.skillReferences ? { skillReferences: entry.skillReferences } : {}),
        ...(images ? { images } : {}),
        parts: parts.length > 0 ? parts : [{ type: 'text', text }],
        createdAt: entry.createdAt,
        ...(entry.pendingStatus ? { pendingStatus: entry.pendingStatus } : {}),
        ...(pausedMs !== undefined ? { pausedMs } : {}),
    }
}

function projectAssistant(
    entry: AssistantEntry,
    toolResults: ToolResultEntry[],
    forceInternal = false,
    turnBoundaryId?: string,
): DisplayChatMessage | null {
    const isInternal = forceInternal || entry.visibility === 'internal'
    const effectiveContent = isInternal
        ? entry.content.filter(
              (block) =>
                  block.type === 'toolCall' &&
                  INTERNAL_VISIBLE_TOOL_NAMES.has(block.name),
          )
        : entry.content

    if (isInternal && effectiveContent.length === 0) {
        return null
    }

    const byCallId = new Map<string, ToolResultEntry>()
    for (const result of toolResults) {
        // Strict normalized first-wins: only the first result per normalized
        // call_id is kept. Raw ids must not create alternate lookup keys that
        // would let a later result win over an earlier normalized match.
        const normalized = normalizeCallId(result.toolCallId)
        if (!byCallId.has(normalized)) {
            byCallId.set(normalized, result)
        }
    }

    const parts = contentToDisplayParts(effectiveContent, byCallId, entry.status)
    if (isInternal && parts.length === 0) {
        return null
    }
    const rawText = isInternal ? '' : joinTextBlocks(effectiveContent)
    const { cleanText: text, citations: extractedCitations } = extractMemoryCitations(rawText)
    const effectiveCitations = isInternal
        ? undefined
        : entry.citations && entry.citations.length > 0
          ? { entries: entry.citations.flatMap(c => c.entries), rolloutIds: entry.citations.flatMap(c => c.rolloutIds ?? []) }
          : extractedCitations
    const pausedMs =
        typeof entry.pausedMs === 'number' && Number.isFinite(entry.pausedMs) && entry.pausedMs > 0
            ? entry.pausedMs
            : undefined

    const assistantCompletedAt =
        typeof entry.completedAt === 'number' && Number.isFinite(entry.completedAt)
            ? entry.completedAt
            : undefined

    let effectiveCompletedAt = assistantCompletedAt

    for (const result of toolResults) {
        if (typeof result.createdAt === 'number' && Number.isFinite(result.createdAt)) {
            effectiveCompletedAt =
                effectiveCompletedAt === undefined
                    ? result.createdAt
                    : Math.max(effectiveCompletedAt, result.createdAt)
        }
    }

    return {
        kind: 'message',
        id: entry.id,
        sessionId: entry.sessionId,
        role: 'assistant',
        content: text,
        parts,
        status: entry.status,
        ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
        createdAt: entry.createdAt,
        ...(effectiveCitations !== undefined ? { citations: effectiveCitations } : {}),
        ...(effectiveCompletedAt !== undefined
            ? { completedAt: effectiveCompletedAt }
            : {}),
        ...(assistantCompletedAt !== undefined
            ? { assistantCompletedAt }
            : {}),
        ...(pausedMs !== undefined ? { pausedMs } : {}),
        ...(turnBoundaryId !== undefined ? { turnBoundaryId } : {}),
    }
}

function projectCompaction(entry: CompactionEntry): DisplayCompaction {
    return {
        kind: 'compaction',
        id: entry.id,
        sessionId: entry.sessionId,
        createdAt: entry.createdAt,
        firstKeptEntryId: entry.firstKeptEntryId || undefined,
    }
}

function contentToDisplayParts(
    content: ContentBlock[],
    toolResults: Map<string, ToolResultEntry>,
    assistantStatus?: AssistantEntry['status'],
): DisplayMessagePart[] {
    const parts: DisplayMessagePart[] = []

    for (const block of content) {
        if (block.type === 'text') {
            const { cleanText } = extractMemoryCitations(block.text)
            parts.push({ type: 'text', text: cleanText })
            continue
        }

        if (block.type === 'thinking') {
            parts.push({ type: 'thinking', thinking: block.thinking })
            continue
        }

        if (block.type === 'toolCall') {
            // Lookup only by normalized key so raw exact keys cannot bypass first-wins.
            const result = toolResults.get(normalizeCallId(block.id))
            const status = resolveToolStatus(result, assistantStatus)
            const part: DisplayMessagePart = {
                type: 'tool_call',
                id: block.id,
                name: block.name,
                // Defensive clone so UI mutation cannot touch store state.
                args: deepCloneJson(block.arguments ?? {}),
                status,
            }
            if (result) {
                if (result.displayMetadata) part.details = deepCloneJson(result.displayMetadata)
                const resultText = joinToolResultText(result)
                if (resultText !== undefined) part.result = resultText
                if (result.isError) part.isError = true
                if (
                    typeof result.durationMs === 'number' &&
                    Number.isFinite(result.durationMs) &&
                    result.durationMs >= 0
                ) {
                    part.durationMs = result.durationMs
                }
                const resultImages = extractToolResultImages(result)
                if (resultImages) part.resultImages = resultImages
            }
            parts.push(part)
            continue
        }

        // Images in assistant content are not yet first-class DisplayMessagePart.
        // They remain available on the canonical entry for later UI work.
    }

    return parts
}

function normalizeCallId(id: string): string {
    return id.split('|', 1)[0] ?? id
}

function deepCloneJson<T>(value: T): T {
    return deepCloneValue(value) as T
}

function deepCloneValue(
    value: unknown,
    seen = new WeakMap<object, unknown>(),
): unknown {
    if (value === null || typeof value !== 'object') return value
    if (seen.has(value as object)) return seen.get(value as object)
    if (Array.isArray(value)) {
        const arr: unknown[] = []
        seen.set(value as object, arr)
        for (const item of value) arr.push(deepCloneValue(item, seen))
        return arr
    }
    const out: Record<string, unknown> = {}
    seen.set(value as object, out)
    for (const [key, nested] of Object.entries(
        value as Record<string, unknown>,
    )) {
        out[key] = deepCloneValue(nested, seen)
    }
    return out
}

function resolveToolStatus(
    result: ToolResultEntry | undefined,
    assistantStatus?: AssistantEntry['status'],
): DisplayToolStatus {
    if (result) {
        if (result.isError) return 'error'
        return 'done'
    }
    // Live status (awaiting_approval/running/rejected/aborted) comes from the
    // ephemeral overlay store. Projection only encodes what canonical entries know.
    if (assistantStatus === 'streaming') return 'running'
    if (assistantStatus === 'aborted') return 'aborted'
    if (assistantStatus === 'error') return 'error'
    // No result yet and assistant is stable → queued until tool-start overlay.
    return 'queued'
}

function extractToolResultImages(
    result: ToolResultEntry,
): { data: string; mimeType: string }[] | undefined {
    const images: { data: string; mimeType: string }[] = []
    for (const block of result.content) {
        if (block.type !== 'image') continue
        if (typeof block.data !== 'string' || typeof block.mimeType !== 'string') {
            continue
        }
        // Defensive copy so UI mutation cannot touch store image buffers.
        images.push({ data: block.data, mimeType: block.mimeType })
    }
    return images.length > 0 ? images : undefined
}

function extractUserImages(entry: UserEntry): DisplayMessageImage[] | undefined {
    const images: DisplayMessageImage[] = []
    for (const block of entry.content) {
        if (block.type !== 'image') continue
        if (typeof block.data !== 'string' || typeof block.mimeType !== 'string') {
            continue
        }
        // Fresh objects so UI mutation cannot touch store entries.
        images.push({ data: block.data, mimeType: block.mimeType })
    }
    return images.length > 0 ? images : undefined
}

function joinTextBlocks(content: ContentBlock[]): string {
    const chunks: string[] = []
    for (const block of content) {
        if (block.type === 'text' && block.text) chunks.push(block.text)
    }
    return chunks.join('')
}

function joinToolResultText(result: ToolResultEntry): string | undefined {
    const chunks: string[] = []
    for (const block of result.content) {
        if (block.type === 'text') chunks.push(block.text)
    }
    if (chunks.length === 0) return undefined
    return chunks.join('')
}
