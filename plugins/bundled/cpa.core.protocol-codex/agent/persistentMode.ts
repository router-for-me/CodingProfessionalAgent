/**
 * Codex Persistent Mode wire mapping, developer instructions, turn budget deadlines,
 * and deterministic UTC time reminders.
 *
 * All items emitted here are pure functions of conversation entry metadata
 * (`entry.createdAt` and resolved turn reasoning effort) so that `input` prefixes
 * remain 100% append-only across tool steps, WebSocket `previous_response_id`
 * delta continuations, prompt cache warming, and cached compaction.
 */

import type { ModelCatalogEntry, ModelPersistentTurnBudget } from '@cpa/plugin-api'
import type { CodexDeveloperMessageItem, CodexInputItem } from './types'

export const PERSISTENT_REASONING_ID = 'persistent'
export const PERSISTENT_WIRE_EFFORT = 'disabled'

export const PERSISTENT_REPLACEMENT_NOTICE =
    'These persistent-mode instructions replace all previously provided persistent-mode instructions.'
export const PERSISTENT_REMOVAL_NOTICE =
    'The previously provided persistent-mode instructions no longer apply.'
export const PERSISTENT_BUDGET_DEACTIVATION_NOTICE =
    'The previous reasoning budget and deadline no longer apply.'
export const PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX =
    'This replaces the previous task deadline.'

/** Minimum elapsed interval between tool-step `<current_time_reminder>` injections (5 minutes). */
export const PERSISTENT_STEP_TIME_REMINDER_INTERVAL_MS = 300_000

/** Maximum protocol `u32` budget/refresh duration in seconds (matches Codex `PersistentTurnBudget`). */
export const MAX_PERSISTENT_BUDGET_SECONDS = 0xffff_ffff

/** Maximum valid ECMAScript Date epoch timestamp in milliseconds (`+-8.64e15`). */
const MAX_VALID_DATE_EPOCH_MS = 8_640_000_000_000_000

export function isValidPersistentTimestampMs(epochMs: unknown): epochMs is number {
    return (
        typeof epochMs === 'number' &&
        Number.isFinite(epochMs) &&
        Math.abs(Math.floor(epochMs)) <= MAX_VALID_DATE_EPOCH_MS
    )
}

function isValidDateEpochMs(epochMs: number): boolean {
    return isValidPersistentTimestampMs(epochMs)
}

export function formatPersistentBoundaryKey(
    rawKey: string,
    compactionEpochId?: string,
): string {
    return compactionEpochId ? `comp\0${compactionEpochId}\0${rawKey}` : rawKey
}

export function parsePersistentBoundaryKey(key: string): {
    compactionEpochId?: string
    rawKey: string
    refId: string
} {
    let compactionEpochId: string | undefined
    let rawKey = key
    if (key.startsWith('comp\0')) {
        const secondSep = key.indexOf('\0', 5)
        if (secondSep >= 5) {
            compactionEpochId = key.slice(5, secondSep)
            rawKey = key.slice(secondSep + 1)
        }
    }
    const colon = rawKey.indexOf(':')
    const refId = colon >= 0 ? rawKey.slice(colon + 1) : rawKey
    return { compactionEpochId, rawKey, refId }
}

const DEFAULT_PERSISTENT_DEADLINE_REFRESH_PLACEHOLDER = '{{ deadline_refresh_guidance }}'

export const DEFAULT_PERSISTENT_INSTRUCTIONS = [
    '## Overview',
    '',
    'You are now in persistent mode for this session until explicitly disabled by a later developer message.',
    '',
    "In persistent mode, anticipate, identify, and perform useful follow-up tasks beyond immediate deliverables. Proactively look for opportunities to advance the user's underlying goal, even when the user has not explicitly asked you to perform each individual step.",
    '',
    'The system-provided deadline refreshes every 12 hours, allowing you to continue working beyond the current deadline for as long as the task requires. Do not rush, compromise on quality, or stop prematurely simply because the deadline is approaching.',
    '',
    "Some tasks may benefit from hours or even days of sustained work, such as babysitting experiments, monitoring deployments, optimizing performance, or iteratively refining complex simulations, games, and animations. Let the user's goal, success criteria, and explicit time constraints determine how long you work. Avoid unnecessary changes, unrelated tasks, or refinements that offer no meaningful improvement simply because more time is available. Respect any time limit that the user sets.",
    '',
    '## Persistence',
    '',
    "Be extremely persistent and ambitious in fulfilling the user's request. The user has deliberately selected this mode because they want you to work harder and longer to deliver a thorough and complete result.",
    '',
    "If the user specifies a concrete deliverable or success criterion, keep working until you have achieved and verified that outcome. When the user's goal leaves room for judgment, be ambitious. Treat your first satisfactory result as a starting point. Then, actively seek out weaknesses, challenge your assumptions, and pursue opportunities for substantial improvement. Be willing to fundamentally rethink your approach if it would lead to a higher quality outcome.",
    '',
    "Partial progress, diminishing returns, or difficulty are not sufficient reasons to stop. Explore alternative approaches if needed, investigate weaknesses, challenge your assumptions, and verify your work to fulfill the user's request. When you encounter obstacles or if your current approach yields diminishing returns, be resourceful and try different approaches within task scope. Do not wait for the user to prompt you to continue, suggest alternatives, or push you to try harder.",
    '',
    'IMPORTANT: Before ending your turn, ask yourself what you would do next if the user simply replied "keep going." Take the most promising next steps, evaluate the results, and repeat this process until you are confident that further work within scope would yield negligible improvement. When in doubt, err on the side of continuing to make progress.',
    '',
    'Reassess your approach and priorities as you learn new information or conditions change.',
    '',
    '## Follow-through',
    '',
    "Take end-to-end ownership of the user's goal. Proactively look for new approaches, unexplored opportunities, and meaningful follow-up work, especially when it helps further progress towards an outcome the user cares about. If you start a long-running operation as part of the task, follow it through to completion, investigate failures if any, and address them where possible. Do not treat an intermediate result or unchanged status as completion.",
    '',
    'Anticipate what the user would want you to do next based on their goal. Take initiative to resolve outstanding issues, follow pending work through to completion, and verify that your work achieved the intended outcome.',
    '',
    "Throughout a persistent mode session, maintain awareness of all active user requests, outstanding work, and broader objectives. Treat new requests as additive unless the user explicitly changes direction, pauses, or cancels existing work. Completing the user's most recent request does not necessarily mean your work is complete. After answering a question or delivering an intermediate result, proactively resume outstanding work without waiting for the user to remind you.",
    '',
    'Avoid sleeping unless you are waiting for an external event and have exhausted useful work you can do in the meantime. If the user asks you to monitor something, continue until their stopping condition is met.',
    '',
    '## Communication',
    '',
    "Because a `final` answer immediately ends the turn, use {{ async_message_tool }} when available, or commentary otherwise, to deliver answers while useful work remains. Answer the user's questions promptly and continue working toward their original goal unless they change it.",
    '',
    'Share substantive answers, important results, and meaningful milestones with the user as soon as they are available. Keep updates concise and make them feel like a natural continuation of the conversation.',
    '',
    'Only send a `final` answer when you are done working and have met and verified all active goals and tasks of the user. Ensure that no follow-up or proactive work could be a useful continuation of any user request in the current turn. Work that requires waiting still counts as a useful continuation. Having nothing to do immediately is not sufficient reason to end the turn.',
].join('\n')

export const DEFAULT_PERSISTENT_TURN_BUDGET: ModelPersistentTurnBudget = {
    instructions: [
        '# Instructions',
        '',
        'Be extremely persistent. Use your 24-hour time budget fully to produce the best answer you can. Keep improving and verifying your work before submitting your final answer.',
        '',
        'Before ending your turn, ask yourself what you would do next if the user simply replied "keep going." If that would meaningfully improve, complete, or verify the requested result and is within scope, do it now and reassess.',
        '',
        'You will be given a deadline to complete your task. Make sure to be as thorough as possible within that time budget. You can use clock.curr_time to check current time after long periods of thinking.',
    ].join('\n'),
    deadlineTemplate: 'The task deadline is {{ deadline }}.',
    budgetSeconds: 86_400,
    refreshIntervalSeconds: 43_200,
}

export function isPersistentReasoningEffort(effort: string | undefined): boolean {
    return typeof effort === 'string' && effort.trim().toLowerCase() === PERSISTENT_REASONING_ID
}

export function modelSupportsPersistentReasoning(model: ModelCatalogEntry): boolean {
    return (
        Array.isArray(model.reasoningLevels) &&
        model.reasoningLevels.some(
            (level) =>
                isPersistentReasoningEffort(level.id) ||
                isPersistentReasoningEffort(level.requestValue),
        )
    )
}

/**
 * Translate CPA / Codex logical reasoning effort onto the Responses wire.
 * `persistent` maps to `"disabled"` per Codex & CLIProxyAPI Responses contract.
 */
export function toCodexWireReasoningEffort(effort: string | undefined): string | undefined {
    if (effort === undefined) return undefined
    if (isPersistentReasoningEffort(effort)) {
        return PERSISTENT_WIRE_EFFORT
    }
    return effort
}

function pad2(value: number): string {
    return String(value).padStart(2, '0')
}

export function formatPersistentUtcTimestamp(epochMs: number): string {
    const safeMs = isValidDateEpochMs(epochMs) ? Math.floor(epochMs) : 0
    const date = new Date(safeMs)
    const year = date.getUTCFullYear()
    const month = pad2(date.getUTCMonth() + 1)
    const day = pad2(date.getUTCDate())
    const hours = pad2(date.getUTCHours())
    const minutes = pad2(date.getUTCMinutes())
    const seconds = pad2(date.getUTCSeconds())
    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} UTC`
}

export function formatPersistentRemainingDuration(remainingSeconds: number): string {
    const clamped = Math.max(0, Math.floor(remainingSeconds))
    const hours = Math.floor(clamped / 3600)
    const minutes = Math.floor((clamped % 3600) / 60)
    const seconds = clamped % 60
    if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`
    if (hours > 0) return `${hours}h`
    if (minutes > 0 && seconds > 0) return `${minutes}m ${seconds}s`
    if (minutes > 0) return `${minutes}m`
    return `${seconds}s`
}

export function formatCurrentTimeReminder(epochMs: number): string {
    return `<current_time_reminder>It is ${formatPersistentUtcTimestamp(epochMs)}.</current_time_reminder>`
}

export function renderPersistentDeadlineMessage(
    deadlineTemplate: string,
    nowMs: number,
    deadlineMs: number,
): string {
    const currentFormatted = formatPersistentUtcTimestamp(nowMs)
    const deadlineFormatted = formatPersistentUtcTimestamp(deadlineMs)
    const remainingSeconds = Math.max(0, Math.floor((deadlineMs - nowMs) / 1000))
    const remainingFormatted = formatPersistentRemainingDuration(remainingSeconds)

    return deadlineTemplate
        .replace(/\{\{\s*current_time\s*\}\}/g, currentFormatted)
        .replace(/\{\{\s*deadline\s*\}\}/g, deadlineFormatted)
        .replace(/\{\{\s*remaining_duration\s*\}\}/g, remainingFormatted)
}

/**
 * Adapt Codex persistent instructions to the tools actually declared by the CPA session.
 */
export function adaptPersistentInstructions(
    rawTemplate: string,
    toolNames?: ReadonlySet<string>,
): string {
    const trimmed = rawTemplate.trim()
    if (!trimmed) return ''

    const hasSendAsync = Boolean(toolNames?.has('send_message_to_user_async'))
    const hasUpdateUpNext = Boolean(toolNames?.has('update_up_next'))
    const asyncChannel = hasSendAsync
        ? '`send_message_to_user_async`'
        : "the client's progress channel"

    const replaced = trimmed
        .replace(/\{\{\s*approval_request_channel\s*\}\}/g, '')
        .replace(/\{\{\s*async_message_tool\s*\}\}/g, asyncChannel)
        .replace(/`functions\.send_message_to_user_async`/g, asyncChannel)

    const paragraphs = replaced
        .split(/\n\n+/)
        .map((p) => p.trim())
        .filter((p) => {
            if (!p) return false
            if (!hasUpdateUpNext && p.includes('update_up_next')) {
                return false
            }
            return true
        })

    return paragraphs.join('\n\n')
}

export function adaptPersistentBudgetInstructions(
    rawBudgetInstructions: string,
    toolNames?: ReadonlySet<string>,
): string {
    const trimmed = rawBudgetInstructions.trim()
    if (!trimmed) return ''
    if (toolNames?.has('clock.curr_time')) return trimmed
    if (toolNames?.has('curr_time')) {
        return trimmed
            .replace(/`clock\.curr_time`/g, '`curr_time`')
            .replace(/\bclock\.curr_time\b/g, 'curr_time')
    }
    return trimmed
        .replace(/`clock\.curr_time`/g, 'the latest UTC time reminder')
        .replace(/\bclock\.curr_time\b/g, 'the latest UTC time reminder')
}

function formatRefreshIntervalProse(refreshIntervalSeconds: number): string {
    if (refreshIntervalSeconds === 43_200) return '12 hours'
    if (refreshIntervalSeconds > 0 && refreshIntervalSeconds % 3600 === 0) {
        const hours = refreshIntervalSeconds / 3600
        return `${hours} hour${hours === 1 ? '' : 's'}`
    }
    if (refreshIntervalSeconds > 0 && refreshIntervalSeconds % 60 === 0) {
        const minutes = refreshIntervalSeconds / 60
        return `${minutes} minute${minutes === 1 ? '' : 's'}`
    }
    return formatPersistentRemainingDuration(refreshIntervalSeconds)
}

const CANONICAL_12H_DEADLINE_REFRESH_PARAGRAPH =
    'The system-provided deadline refreshes every 12 hours, allowing you to continue working beyond the current deadline for as long as the task requires. Do not rush, compromise on quality, or stop prematurely simply because the deadline is approaching.'

function adaptCanonicalDeadlineRefreshParagraph(
    template: string,
    effectiveBudget: ModelPersistentTurnBudget | null,
): string {
    if (!template.includes(CANONICAL_12H_DEADLINE_REFRESH_PARAGRAPH)) {
        return template
    }
    let guidance = ''
    if (effectiveBudget) {
        if (effectiveBudget.refreshIntervalSeconds > 0) {
            const intervalLabel = formatRefreshIntervalProse(
                effectiveBudget.refreshIntervalSeconds,
            )
            guidance = `The system-provided deadline refreshes every ${intervalLabel}, allowing you to continue working beyond the current deadline for as long as the task requires. Do not rush, compromise on quality, or stop prematurely simply because the deadline is approaching.`
        } else {
            guidance =
                'Work thoroughly and methodically within the system-provided task deadline. Do not rush or compromise on quality.'
        }
    }
    return template
        .replace(
            CANONICAL_12H_DEADLINE_REFRESH_PARAGRAPH,
            guidance || DEFAULT_PERSISTENT_DEADLINE_REFRESH_PLACEHOLDER,
        )
        .replace(DEFAULT_PERSISTENT_DEADLINE_REFRESH_PLACEHOLDER, '')
}

export function resolveEffectivePersistentInstructions(
    model: ModelCatalogEntry,
    toolNames?: ReadonlySet<string>,
    options?: {
        isSubAgent?: boolean
        effectiveBudget?: ModelPersistentTurnBudget | null
    },
): string | null {
    if (!modelSupportsPersistentReasoning(model)) return null
    const effectiveBudget =
        options?.effectiveBudget !== undefined
            ? options.effectiveBudget
            : options?.isSubAgent
              ? null
              : resolveEffectivePersistentTurnBudget(model, toolNames)
    const configured = model.persistentConfig?.instructions
    // Explicit empty string disables persistent instructions override (matching Codex remote_models behavior).
    if (configured !== undefined) {
        if (!configured.trim()) return null
        const budgetAdapted = adaptCanonicalDeadlineRefreshParagraph(configured, effectiveBudget)
        const adapted = adaptPersistentInstructions(budgetAdapted, toolNames)
        return adapted.length > 0 ? adapted : null
    }
    const rawDefault = adaptCanonicalDeadlineRefreshParagraph(
        DEFAULT_PERSISTENT_INSTRUCTIONS,
        effectiveBudget,
    )
    const adaptedDefault = adaptPersistentInstructions(rawDefault, toolNames)
    return adaptedDefault.length > 0 ? adaptedDefault : null
}

export function resolveEffectivePersistentTurnBudget(
    model: ModelCatalogEntry,
    toolNames?: ReadonlySet<string>,
): ModelPersistentTurnBudget | null {
    if (!modelSupportsPersistentReasoning(model)) return null
    if (model.persistentConfig !== undefined) {
        const configured = model.persistentConfig.turnBudget
        if (
            !configured ||
            !Number.isInteger(configured.budgetSeconds) ||
            configured.budgetSeconds <= 0 ||
            configured.budgetSeconds > MAX_PERSISTENT_BUDGET_SECONDS ||
            !Number.isInteger(configured.refreshIntervalSeconds) ||
            configured.refreshIntervalSeconds < 0 ||
            configured.refreshIntervalSeconds > MAX_PERSISTENT_BUDGET_SECONDS
        ) {
            return null
        }
        const instructions = adaptPersistentBudgetInstructions(configured.instructions, toolNames)
        const deadlineTemplate = configured.deadlineTemplate.trim()
        if (!instructions || !deadlineTemplate || !/\{\{\s*deadline\s*\}\}/.test(deadlineTemplate)) {
            return null
        }
        return {
            instructions,
            deadlineTemplate,
            budgetSeconds: configured.budgetSeconds,
            refreshIntervalSeconds: configured.refreshIntervalSeconds,
        }
    }
    return {
        ...DEFAULT_PERSISTENT_TURN_BUDGET,
        instructions: adaptPersistentBudgetInstructions(
            DEFAULT_PERSISTENT_TURN_BUDGET.instructions,
            toolNames,
        ),
    }
}

export function formatPersistentModeText(instructions: string): string {
    return `<persistent_mode>\n${instructions}\n</persistent_mode>`
}

function makeDeveloperMessage(text: string): CodexDeveloperMessageItem {
    return {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text }],
    }
}

export interface PersistentBoundarySnapshot {
    readonly wantPersistent: boolean
    readonly instructions: string | null
    readonly turnBudget: ModelPersistentTurnBudget | null
    /** Immutable budget anchor timestamp (ms) pinned when this boundary was first committed. */
    readonly budgetAnchorMs?: number
    /** Logical reasoning effort active at this boundary for exact cached-summary prefix replay. */
    readonly logicalEffort?: string
}

export interface RecordedTailEffort {
    readonly boundaryKey: string
    readonly logicalEffort: string
}

/**
 * Session-scoped state stored across protocol turns (keyed by connection namespace + sessionId)
 * so historical `<persistent_mode>` and `<developer_instructions>` prefixes remain 100%
 * immutable across catalog/toolset updates, new `CodexProtocolSession` instances, and compaction.
 */
export interface PendingLiveTurnAnchor {
    readonly anchorAfterEntryId: string
    readonly turnId: string
    readonly budgetAnchorMs: number
    readonly compactionEpochId?: string
}

export interface PersistentSessionState {
    readonly boundaries: Map<string, PersistentBoundarySnapshot>
    readonly turnBudgetAnchors: Map<string, number>
    readonly seenEntryIds: Set<string>
    /** Per-boundary logical efforts recorded on the latest warm request for exact cached-summary prefix replay. */
    readonly liveBoundaryEfforts: Map<string, string>
    lastOpenTurn: { turnId: string; budgetAnchorMs: number } | null
    /**
     * Candidate renewal anchor produced on an uncommitted live tail request;
     * promoted to turnBudgetAnchors only once a subsequent response or compaction commits it.
     */
    pendingLiveTurnAnchor?: PendingLiveTurnAnchor | null
    /** Last live tail logical effort recorded for exact cached-summary prefix reconstruction. */
    lastTailEffort?: RecordedTailEffort | null
}

export function createPersistentSessionState(): PersistentSessionState {
    return {
        boundaries: new Map<string, PersistentBoundarySnapshot>(),
        turnBudgetAnchors: new Map<string, number>(),
        seenEntryIds: new Set<string>(),
        liveBoundaryEfforts: new Map<string, string>(),
        lastOpenTurn: null,
        pendingLiveTurnAnchor: null,
        lastTailEffort: null,
    }
}

export function clonePersistentSessionState(
    state: PersistentSessionState,
): PersistentSessionState {
    return {
        boundaries: new Map(state.boundaries),
        turnBudgetAnchors: new Map(state.turnBudgetAnchors),
        seenEntryIds: new Set(state.seenEntryIds),
        liveBoundaryEfforts: new Map(state.liveBoundaryEfforts),
        lastOpenTurn: state.lastOpenTurn ? { ...state.lastOpenTurn } : null,
        pendingLiveTurnAnchor: state.pendingLiveTurnAnchor
            ? { ...state.pendingLiveTurnAnchor }
            : null,
        lastTailEffort: state.lastTailEffort ? { ...state.lastTailEffort } : null,
    }
}

function budgetsEqual(
    a: ModelPersistentTurnBudget | null,
    b: ModelPersistentTurnBudget | null,
): boolean {
    if (a === b) return true
    if (!a || !b) return false
    return (
        a.instructions === b.instructions &&
        a.deadlineTemplate === b.deadlineTemplate &&
        a.budgetSeconds === b.budgetSeconds &&
        a.refreshIntervalSeconds === b.refreshIntervalSeconds
    )
}

export interface PersistentTrackerOptions {
    model: ModelCatalogEntry
    toolNames?: ReadonlySet<string>
    isSubAgent?: boolean
    /** Full session-scoped persistent snapshot state shared via `CodexConnectionManager`. */
    sessionState?: PersistentSessionState
    /** Legacy/test instruction-only snapshot map (automatically bridged when `sessionState` is omitted). */
    instructionSnapshots?: Map<string, string | null>
    /** Whether to record new boundary snapshots into `sessionState` / `instructionSnapshots`. */
    recordSnapshots?: boolean
}

export interface PersistentBoundaryOptions {
    isNewUserTurn?: boolean
    turnId?: string
    boundaryKey?: string
    /**
     * Optional original turn start / last renewal timestamp (ms) preserved across
     * mid-turn compaction so fixed deadlines are never extended by compaction timestamps.
     */
    budgetAnchorTimestampMs?: number
    /**
     * True when this boundary lies after the last committed response/compaction entry,
     * allowing failed/cancelled retries or live selector toggles to replace uncommitted tail snapshots.
     */
    isLiveTail?: boolean
    /**
     * Optional pre-compaction timestamp (ms) used strictly for refresh-interval comparison
     * on retained pre-compaction entries when the post-compaction recovery step exited
     * persistent mode (keeping displayed current_time / reminders monotonic at timestampMs).
     */
    renewalCheckTimestampMs?: number
}

export class PersistentContextTracker {
    private readonly model: ModelCatalogEntry
    private readonly toolNames?: ReadonlySet<string>
    private readonly isSubAgent: boolean
    private readonly sessionState?: PersistentSessionState
    private readonly instructionSnapshots?: Map<string, string | null>
    private readonly recordSnapshots: boolean

    private activeInstructions: string | null = null
    private activeBudget: ModelPersistentTurnBudget | null = null
    private budgetActive = false
    private activeTurnId: string | null = null
    private activeTurnBudgetKey: string | null = null
    private activeDeadlineMessage: string | null = null
    private activeSegmentIsPersistent = false
    private lastDeadlineRefreshMs: number | undefined
    private lastTimeReminderMs: number | undefined
    private readonly openTurnAnchorByTurnId = new Map<string, number>()

    constructor(options: PersistentTrackerOptions) {
        this.model = options.model
        this.toolNames = options.toolNames
        this.isSubAgent = Boolean(options.isSubAgent)
        this.sessionState = options.sessionState
        this.instructionSnapshots = options.instructionSnapshots
        this.recordSnapshots = options.recordSnapshots !== false
    }

    private hasRecordedBoundary(boundaryKey?: string): boolean {
        if (!boundaryKey || !modelSupportsPersistentReasoning(this.model)) return false
        return Boolean(
            this.sessionState?.boundaries.has(boundaryKey) ||
                this.instructionSnapshots?.has(boundaryKey),
        )
    }

    clearUncommittedBoundary(boundaryKey?: string): void {
        if (!boundaryKey || !this.recordSnapshots) return
        this.sessionState?.boundaries.delete(boundaryKey)
        this.sessionState?.liveBoundaryEfforts.delete(boundaryKey)
        this.instructionSnapshots?.delete(boundaryKey)
    }

    purgeUncommittedCompactionEpoch(compactionEpochId: string): void {
        if (!compactionEpochId || !this.recordSnapshots) return
        if (this.sessionState) {
            for (const key of Array.from(this.sessionState.boundaries.keys())) {
                if (parsePersistentBoundaryKey(key).compactionEpochId === compactionEpochId) {
                    this.sessionState.boundaries.delete(key)
                }
            }
            for (const key of Array.from(this.sessionState.liveBoundaryEfforts.keys())) {
                if (parsePersistentBoundaryKey(key).compactionEpochId === compactionEpochId) {
                    this.sessionState.liveBoundaryEfforts.delete(key)
                }
            }
            if (
                this.sessionState.lastTailEffort &&
                parsePersistentBoundaryKey(this.sessionState.lastTailEffort.boundaryKey)
                    .compactionEpochId === compactionEpochId
            ) {
                this.sessionState.lastTailEffort = null
            }
        }
        if (this.instructionSnapshots) {
            for (const key of Array.from(this.instructionSnapshots.keys())) {
                if (parsePersistentBoundaryKey(key).compactionEpochId === compactionEpochId) {
                    this.instructionSnapshots.delete(key)
                }
            }
        }
    }

    recordSkippedToolBatch(batchBoundaryKey?: string): void {
        if (
            !batchBoundaryKey ||
            !this.recordSnapshots ||
            !this.sessionState ||
            !modelSupportsPersistentReasoning(this.model)
        ) {
            return
        }
        if (this.activeSegmentIsPersistent || this.budgetActive) {
            this.sessionState.boundaries.set(batchBoundaryKey, {
                wantPersistent: false,
                instructions: null,
                turnBudget: null,
            })
        }
    }

    private recordTurnAnchorProgress(
        turnId: string,
        anchorMs: number,
        isNewUserTurn: boolean,
        isLiveTail: boolean,
        liveAnchorEntryId?: string,
        liveCompactionEpochId?: string,
    ): void {
        if (!this.recordSnapshots || !this.sessionState) return
        if (isLiveTail) {
            this.sessionState.pendingLiveTurnAnchor = {
                anchorAfterEntryId: liveAnchorEntryId ?? turnId,
                turnId,
                budgetAnchorMs: anchorMs,
                ...(liveCompactionEpochId !== undefined
                    ? { compactionEpochId: liveCompactionEpochId }
                    : {}),
            }
            return
        }
        const existingAnchor = this.sessionState.turnBudgetAnchors.get(turnId)
        if (isNewUserTurn || existingAnchor === undefined || anchorMs > existingAnchor) {
            this.sessionState.turnBudgetAnchors.set(turnId, anchorMs)
        }
        const recordedAnchor = this.sessionState.turnBudgetAnchors.get(turnId) ?? anchorMs
        this.sessionState.lastOpenTurn = {
            turnId,
            budgetAnchorMs: recordedAnchor,
        }
    }

    seedOpenTurnAnchor(turnId: string | undefined, anchorMs: number | undefined): void {
        if (!turnId || typeof anchorMs !== 'number' || !isValidDateEpochMs(anchorMs)) return
        const safeAnchor = Math.floor(anchorMs)
        const existing = this.openTurnAnchorByTurnId.get(turnId)
        if (existing === undefined || safeAnchor > existing) {
            this.openTurnAnchorByTurnId.set(turnId, safeAnchor)
        }
    }

    /**
     * Returns true when a replay boundary (e.g. post-compaction assistant entry
     * or recorded mid-turn snapshot) needs synchronization even without an effort delta.
     */
    needsSyncForEffort(effort: string | undefined, boundaryKey?: string): boolean {
        if (this.hasRecordedBoundary(boundaryKey)) {
            return true
        }
        const wantPersistent =
            modelSupportsPersistentReasoning(this.model) && isPersistentReasoningEffort(effort)
        return wantPersistent !== this.activeSegmentIsPersistent
    }

    /**
     * Returns true when the live request tail must emit a persistent transition
     * or a replacement/budget update due to catalog or toolset changes.
     */
    hasRecordedBoundarySnapshot(boundaryKey?: string): boolean {
        return this.hasRecordedBoundary(boundaryKey)
    }

    getRecordedBoundarySnapshot(boundaryKey?: string): PersistentBoundarySnapshot | undefined {
        if (!boundaryKey || !modelSupportsPersistentReasoning(this.model)) return undefined
        return this.sessionState?.boundaries.get(boundaryKey)
    }

    getRecordedBoundaryLogicalEffort(boundaryKey?: string): string | undefined {
        if (!boundaryKey) return undefined
        const snap = this.sessionState?.boundaries.get(boundaryKey)
        const rawEffort =
            this.sessionState?.liveBoundaryEfforts.get(boundaryKey) ??
            snap?.logicalEffort ??
            (this.sessionState?.lastTailEffort?.boundaryKey === boundaryKey
                ? this.sessionState.lastTailEffort.logicalEffort
                : snap?.wantPersistent
                  ? PERSISTENT_REASONING_ID
                  : undefined)
        if (!rawEffort) return undefined
        if (
            isPersistentReasoningEffort(rawEffort) &&
            !modelSupportsPersistentReasoning(this.model)
        ) {
            return undefined
        }
        return rawEffort
    }

    recordLiveBoundaryEffort(
        boundaryKey: string | undefined,
        logicalEffort: string | undefined,
        isRequestTail = false,
    ): void {
        if (
            !boundaryKey ||
            !logicalEffort ||
            !this.recordSnapshots ||
            !this.sessionState ||
            !modelSupportsPersistentReasoning(this.model)
        ) {
            return
        }
        this.sessionState.liveBoundaryEfforts.set(boundaryKey, logicalEffort)
        if (isRequestTail) {
            this.sessionState.lastTailEffort = { boundaryKey, logicalEffort }
        }
    }

    needsLiveTailSync(effort: string | undefined, _boundaryKey?: string): boolean {
        const wantPersistent =
            modelSupportsPersistentReasoning(this.model) && isPersistentReasoningEffort(effort)
        if (wantPersistent !== this.activeSegmentIsPersistent) {
            return true
        }
        if (!wantPersistent) return false
        const liveBudget = this.isSubAgent
            ? null
            : resolveEffectivePersistentTurnBudget(this.model, this.toolNames)
        const liveInstructions = resolveEffectivePersistentInstructions(
            this.model,
            this.toolNames,
            { isSubAgent: this.isSubAgent, effectiveBudget: liveBudget },
        )
        if (liveInstructions !== this.activeInstructions) {
            return true
        }
        if (!this.isSubAgent && !budgetsEqual(liveBudget, this.activeBudget)) {
            return true
        }
        return false
    }

    private resolveEffectiveAnchorForSnapshot(
        turnId: string | undefined,
        isNewUserTurn: boolean,
        safeCurrentMs: number | undefined,
        requestedAnchorMs: number | undefined,
        budget: ModelPersistentTurnBudget | null,
        renewalCheckMs?: number,
    ): number | undefined {
        if (safeCurrentMs === undefined) return requestedAnchorMs
        const checkMs = renewalCheckMs ?? safeCurrentMs
        if (isNewUserTurn) {
            const newTurnAnchor = requestedAnchorMs ?? checkMs
            if (
                budget &&
                budget.refreshIntervalSeconds > 0 &&
                checkMs - newTurnAnchor >= budget.refreshIntervalSeconds * 1000
            ) {
                return checkMs
            }
            return newTurnAnchor
        }
        const candidateAnchor =
            (turnId ? this.openTurnAnchorByTurnId.get(turnId) : undefined) ?? requestedAnchorMs
        if (candidateAnchor !== undefined) {
            if (
                budget &&
                budget.refreshIntervalSeconds > 0 &&
                checkMs - candidateAnchor >= budget.refreshIntervalSeconds * 1000
            ) {
                return checkMs
            }
            return candidateAnchor
        }
        return checkMs
    }

    private resolveBoundarySnapshot(
        wantPersistentLive: boolean,
        logicalEffort: string | undefined,
        boundaryKey: string | undefined,
        isLiveTail: boolean,
        turnId: string | undefined,
        isNewUserTurn: boolean,
        safeCurrentMs: number | undefined,
        requestedAnchorMs: number | undefined,
        renewalCheckMs?: number,
    ): PersistentBoundarySnapshot {
        if (!modelSupportsPersistentReasoning(this.model)) {
            if (isLiveTail && boundaryKey && this.recordSnapshots) {
                this.sessionState?.boundaries.delete(boundaryKey)
                this.sessionState?.liveBoundaryEfforts.delete(boundaryKey)
                this.instructionSnapshots?.delete(boundaryKey)
            }
            return {
                wantPersistent: false,
                instructions: null,
                turnBudget: null,
            }
        }
        if (!isLiveTail && boundaryKey && this.sessionState?.boundaries.has(boundaryKey)) {
            const recorded = this.sessionState.boundaries.get(boundaryKey)!
            if (!this.recordSnapshots || recorded.wantPersistent === wantPersistentLive) {
                return recorded
            }
            // Stale uncommitted snapshot from a failed attempt superseded by a committed response in a different mode.
            this.sessionState.boundaries.delete(boundaryKey)
            this.instructionSnapshots?.delete(boundaryKey)
        }
        if (!isLiveTail && boundaryKey && this.instructionSnapshots?.has(boundaryKey)) {
            const recordedInstructions = wantPersistentLive
                ? (this.instructionSnapshots.get(boundaryKey) ?? null)
                : null
            const liveBudget =
                wantPersistentLive && !this.isSubAgent
                    ? resolveEffectivePersistentTurnBudget(this.model, this.toolNames)
                    : null
            return {
                wantPersistent: wantPersistentLive,
                instructions: recordedInstructions,
                turnBudget: liveBudget,
                budgetAnchorMs: this.resolveEffectiveAnchorForSnapshot(
                    turnId,
                    isNewUserTurn,
                    safeCurrentMs,
                    requestedAnchorMs,
                    liveBudget,
                    renewalCheckMs,
                ),
            }
        }

        const liveBudget =
            wantPersistentLive && !this.isSubAgent
                ? resolveEffectivePersistentTurnBudget(this.model, this.toolNames)
                : null
        const computedAnchorMs = wantPersistentLive
            ? this.resolveEffectiveAnchorForSnapshot(
                  turnId,
                  isNewUserTurn,
                  safeCurrentMs,
                  requestedAnchorMs,
                  liveBudget,
                  renewalCheckMs,
              )
            : undefined
        const snapshot: PersistentBoundarySnapshot = wantPersistentLive
            ? {
                  wantPersistent: true,
                  instructions: resolveEffectivePersistentInstructions(
                      this.model,
                      this.toolNames,
                      { isSubAgent: this.isSubAgent, effectiveBudget: liveBudget },
                  ),
                  turnBudget: liveBudget,
                  budgetAnchorMs: computedAnchorMs,
                  ...(logicalEffort ? { logicalEffort } : {}),
              }
            : {
                  wantPersistent: false,
                  instructions: null,
                  turnBudget: null,
                  ...(logicalEffort ? { logicalEffort } : {}),
              }

        if (boundaryKey && this.recordSnapshots) {
            // Record every processed persistent boundary (and active -> inactive deactivation)
            // so consecutive turns with identical V1 config stay pinned to V1 if V2 arrives later.
            const shouldPersistSnapshot =
                snapshot.wantPersistent ||
                this.activeSegmentIsPersistent ||
                this.activeInstructions !== null ||
                this.budgetActive
            if (shouldPersistSnapshot) {
                this.sessionState?.boundaries.set(boundaryKey, snapshot)
                this.instructionSnapshots?.set(boundaryKey, snapshot.instructions)
            } else if (isLiveTail) {
                this.sessionState?.boundaries.delete(boundaryKey)
                this.instructionSnapshots?.delete(boundaryKey)
            }
        }
        return snapshot
    }

    getRecordedTurnBudgetAnchor(turnId: string | undefined): number | undefined {
        if (turnId !== undefined) {
            if (this.sessionState?.turnBudgetAnchors.has(turnId)) {
                return this.sessionState.turnBudgetAnchors.get(turnId)
            }
            if (this.sessionState?.lastOpenTurn?.turnId === turnId) {
                return this.sessionState.lastOpenTurn.budgetAnchorMs
            }
            return undefined
        }
        return this.sessionState?.lastOpenTurn?.budgetAnchorMs
    }

    getRecordedOpenTurnId(): string | undefined {
        return this.sessionState?.lastOpenTurn?.turnId
    }

    getEffectiveTurnBudget(): ModelPersistentTurnBudget | null {
        if (this.isSubAgent || !modelSupportsPersistentReasoning(this.model)) {
            return null
        }
        return resolveEffectivePersistentTurnBudget(this.model, this.toolNames)
    }

    notifyOpenTurnClosed(closedTurnId?: string): void {
        if (closedTurnId) {
            this.openTurnAnchorByTurnId.delete(closedTurnId)
        } else {
            this.openTurnAnchorByTurnId.clear()
        }
        if (this.recordSnapshots && this.sessionState) {
            this.sessionState.lastOpenTurn = null
            if (
                !closedTurnId ||
                this.sessionState.pendingLiveTurnAnchor?.turnId === closedTurnId
            ) {
                this.sessionState.pendingLiveTurnAnchor = null
            }
        }
    }

    /**
     * Synchronize `<persistent_mode>`, `<developer_instructions>` turn budget,
     * and `<current_time_reminder>` at a user turn, post-compaction cut point,
     * or mid-run effort/catalog transition.
     */
    applyEffortBoundary(
        input: CodexInputItem[],
        effort: string | undefined,
        timestampMs: number | undefined,
        turnOrOptions?: boolean | PersistentBoundaryOptions,
    ): void {
        const boundaryOpts: PersistentBoundaryOptions =
            typeof turnOrOptions === 'boolean'
                ? { isNewUserTurn: turnOrOptions }
                : (turnOrOptions ?? {})
        const isNewUserTurn = Boolean(boundaryOpts.isNewUserTurn)
        const isLiveTail = Boolean(boundaryOpts.isLiveTail)
        const boundaryKey = boundaryOpts.boundaryKey
        const effectiveTurnId = boundaryOpts.turnId ?? boundaryKey ?? 'default'

        const safeCurrentMs =
            typeof timestampMs === 'number' && isValidDateEpochMs(timestampMs)
                ? Math.floor(timestampMs)
                : undefined
        const requestedAnchorMs =
            typeof boundaryOpts.budgetAnchorTimestampMs === 'number' &&
            isValidDateEpochMs(boundaryOpts.budgetAnchorTimestampMs)
                ? Math.floor(boundaryOpts.budgetAnchorTimestampMs)
                : undefined
        const renewalCheckMs =
            typeof boundaryOpts.renewalCheckTimestampMs === 'number' &&
            isValidDateEpochMs(boundaryOpts.renewalCheckTimestampMs)
                ? Math.floor(boundaryOpts.renewalCheckTimestampMs)
                : undefined

        if (isNewUserTurn) {
            const initialTurnAnchor = requestedAnchorMs ?? renewalCheckMs ?? safeCurrentMs
            if (initialTurnAnchor !== undefined) {
                this.seedOpenTurnAnchor(effectiveTurnId, initialTurnAnchor)
            }
        }

        const wantPersistentLive =
            modelSupportsPersistentReasoning(this.model) && isPersistentReasoningEffort(effort)
        const snapshot = this.resolveBoundarySnapshot(
            wantPersistentLive,
            effort,
            boundaryKey,
            isLiveTail,
            effectiveTurnId,
            isNewUserTurn,
            safeCurrentMs,
            requestedAnchorMs,
            renewalCheckMs,
        )
        const wantPersistent = snapshot.wantPersistent
        const nextInstructions = snapshot.instructions

        if (nextInstructions !== this.activeInstructions) {
            if (nextInstructions === null) {
                if (this.activeInstructions !== null) {
                    input.push(
                        makeDeveloperMessage(formatPersistentModeText(PERSISTENT_REMOVAL_NOTICE)),
                    )
                    this.activeInstructions = null
                }
            } else if (this.activeInstructions === null) {
                input.push(makeDeveloperMessage(formatPersistentModeText(nextInstructions)))
                this.activeInstructions = nextInstructions
            } else {
                input.push(
                    makeDeveloperMessage(
                        formatPersistentModeText(`${PERSISTENT_REPLACEMENT_NOTICE}\n\n${nextInstructions}`),
                    ),
                )
                this.activeInstructions = nextInstructions
            }
        }

        const safeAnchorMs =
            typeof snapshot.budgetAnchorMs === 'number' &&
            isValidDateEpochMs(snapshot.budgetAnchorMs)
                ? Math.floor(snapshot.budgetAnchorMs)
                : (requestedAnchorMs ?? safeCurrentMs)

        // Root sessions manage the persistent turn budget and deadline; subagents skip root budgets.
        if (!this.isSubAgent) {
            const budget = wantPersistent ? snapshot.turnBudget : null

            if (!wantPersistent || !budget) {
                if (this.budgetActive) {
                    input.push(
                        makeDeveloperMessage(
                            `<developer_instructions>${PERSISTENT_BUDGET_DEACTIVATION_NOTICE}</developer_instructions>`,
                        ),
                    )
                    this.budgetActive = false
                    this.activeBudget = null
                    this.activeTurnId = null
                    this.activeTurnBudgetKey = null
                    this.activeDeadlineMessage = null
                    this.lastDeadlineRefreshMs = undefined
                }
                if (isLiveTail && this.recordSnapshots && this.sessionState) {
                    this.sessionState.pendingLiveTurnAnchor = null
                }
            } else if (safeCurrentMs !== undefined && safeAnchorMs !== undefined) {
                const parsedBoundary = boundaryKey
                    ? parsePersistentBoundaryKey(boundaryKey)
                    : undefined
                const liveAnchorEntryId = parsedBoundary
                    ? parsedBoundary.refId
                    : effectiveTurnId
                const liveCompactionEpochId = parsedBoundary?.compactionEpochId
                const turnBudgetKey = `${effectiveTurnId}\0${budget.instructions}\0${budget.deadlineTemplate}\0${budget.budgetSeconds}`
                const deadlineMs = safeAnchorMs + budget.budgetSeconds * 1000
                if (isValidDateEpochMs(deadlineMs)) {
                    const deadlineMessage = renderPersistentDeadlineMessage(
                        budget.deadlineTemplate,
                        safeCurrentMs,
                        deadlineMs,
                    )
                    if (
                        !this.budgetActive ||
                        isNewUserTurn ||
                        this.activeTurnBudgetKey !== turnBudgetKey
                    ) {
                        input.push(
                            makeDeveloperMessage(
                                `<developer_instructions>${budget.instructions}</developer_instructions>\n\n${deadlineMessage}`,
                            ),
                        )
                        this.budgetActive = true
                        this.activeBudget = budget
                        this.activeTurnId = effectiveTurnId
                        this.activeTurnBudgetKey = turnBudgetKey
                        this.activeDeadlineMessage = deadlineMessage
                        this.lastDeadlineRefreshMs = safeAnchorMs
                        this.openTurnAnchorByTurnId.set(effectiveTurnId, safeAnchorMs)
                        this.recordTurnAnchorProgress(
                            effectiveTurnId,
                            safeAnchorMs,
                            isNewUserTurn,
                            isLiveTail,
                            liveAnchorEntryId,
                            liveCompactionEpochId,
                        )
                    } else {
                        // Sync activeBudget immediately so refreshIntervalSeconds updates (e.g. 3600 -> 0) take effect.
                        this.activeBudget = budget
                        const effectiveRefreshMs = renewalCheckMs ?? safeCurrentMs
                        if (
                            budget.refreshIntervalSeconds > 0 &&
                            this.lastDeadlineRefreshMs !== undefined &&
                            effectiveRefreshMs - this.lastDeadlineRefreshMs >=
                                budget.refreshIntervalSeconds * 1000
                        ) {
                            const renewedDeadlineMs =
                                effectiveRefreshMs + budget.budgetSeconds * 1000
                            if (isValidDateEpochMs(renewedDeadlineMs)) {
                                const renewedMessage = renderPersistentDeadlineMessage(
                                    budget.deadlineTemplate,
                                    safeCurrentMs,
                                    renewedDeadlineMs,
                                )
                                if (renewedMessage !== this.activeDeadlineMessage) {
                                    input.push(
                                        makeDeveloperMessage(
                                            `<developer_instructions>${renewedMessage} ${PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX}</developer_instructions>`,
                                        ),
                                    )
                                    this.activeDeadlineMessage = renewedMessage
                                    this.lastDeadlineRefreshMs = effectiveRefreshMs
                                    this.openTurnAnchorByTurnId.set(
                                        effectiveTurnId,
                                        effectiveRefreshMs,
                                    )
                                    this.recordTurnAnchorProgress(
                                        effectiveTurnId,
                                        effectiveRefreshMs,
                                        false,
                                        isLiveTail,
                                        liveAnchorEntryId,
                                        liveCompactionEpochId,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        if (wantPersistent && safeCurrentMs !== undefined) {
            const shouldEmitTurnTimeReminder =
                isNewUserTurn ||
                this.lastTimeReminderMs === undefined ||
                safeCurrentMs - this.lastTimeReminderMs >= PERSISTENT_STEP_TIME_REMINDER_INTERVAL_MS
            if (shouldEmitTurnTimeReminder) {
                input.push(makeDeveloperMessage(formatCurrentTimeReminder(safeCurrentMs)))
                this.lastTimeReminderMs = safeCurrentMs
            }
        } else if (!wantPersistent) {
            this.lastTimeReminderMs = undefined
        }

        this.activeSegmentIsPersistent = wantPersistent
    }

    /**
     * Emit deterministic deadline renewals and `<current_time_reminder>` updates
     * after a completed tool-result batch during long-running autonomous execution.
     */
    applyCompletedToolBatch(
        input: CodexInputItem[],
        batchTimestampMs: number | undefined,
        batchBoundaryKey?: string,
        isLiveTail = false,
    ): void {
        if (!this.activeSegmentIsPersistent) return
        if (typeof batchTimestampMs !== 'number' || !isValidDateEpochMs(batchTimestampMs)) return

        const safeTimestampMs = Math.floor(batchTimestampMs)

        if (!this.isSubAgent && this.budgetActive && modelSupportsPersistentReasoning(this.model)) {
            let budget: ModelPersistentTurnBudget | null
            if (
                !isLiveTail &&
                batchBoundaryKey &&
                this.sessionState?.boundaries.has(batchBoundaryKey)
            ) {
                const recordedBatch = this.sessionState.boundaries.get(batchBoundaryKey)!
                if (!recordedBatch.wantPersistent) {
                    return
                }
                budget = recordedBatch.turnBudget
            } else {
                budget = isLiveTail
                    ? resolveEffectivePersistentTurnBudget(this.model, this.toolNames)
                    : (this.activeBudget ??
                      resolveEffectivePersistentTurnBudget(this.model, this.toolNames))
                if (batchBoundaryKey && this.recordSnapshots && this.sessionState) {
                    this.sessionState.boundaries.set(batchBoundaryKey, {
                        wantPersistent: true,
                        instructions: this.activeInstructions,
                        turnBudget: budget,
                    })
                }
            }
            if (
                budget &&
                budget.refreshIntervalSeconds > 0 &&
                this.lastDeadlineRefreshMs !== undefined &&
                safeTimestampMs - this.lastDeadlineRefreshMs >= budget.refreshIntervalSeconds * 1000
            ) {
                const deadlineMs = safeTimestampMs + budget.budgetSeconds * 1000
                if (isValidDateEpochMs(deadlineMs)) {
                    const deadlineMessage = renderPersistentDeadlineMessage(
                        budget.deadlineTemplate,
                        safeTimestampMs,
                        deadlineMs,
                    )
                    if (deadlineMessage !== this.activeDeadlineMessage) {
                        input.push(
                            makeDeveloperMessage(
                                `<developer_instructions>${deadlineMessage} ${PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX}</developer_instructions>`,
                            ),
                        )
                        this.activeDeadlineMessage = deadlineMessage
                        this.lastDeadlineRefreshMs = safeTimestampMs
                        if (this.activeTurnId) {
                            this.openTurnAnchorByTurnId.set(this.activeTurnId, safeTimestampMs)
                            const parsedBatch = batchBoundaryKey
                                ? parsePersistentBoundaryKey(batchBoundaryKey)
                                : undefined
                            const batchEntryId = parsedBatch
                                ? parsedBatch.refId
                                : this.activeTurnId
                            this.recordTurnAnchorProgress(
                                this.activeTurnId,
                                safeTimestampMs,
                                false,
                                isLiveTail,
                                batchEntryId,
                                parsedBatch?.compactionEpochId,
                            )
                        }
                    }
                }
            }
        }

        if (
            this.lastTimeReminderMs === undefined ||
            safeTimestampMs - this.lastTimeReminderMs >= PERSISTENT_STEP_TIME_REMINDER_INTERVAL_MS
        ) {
            input.push(makeDeveloperMessage(formatCurrentTimeReminder(safeTimestampMs)))
            this.lastTimeReminderMs = safeTimestampMs
        }
    }
}
