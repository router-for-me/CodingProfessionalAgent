/**
 * In-process sub-agent manager for the CPA Host Agent Runtime.
 * Spawns child AgentLoop runs, tracks inbox/stop, and coordinates session isolation.
 */

import {
    normalizeToolCallId,
    type AgentTool,
    type AssistantEntry,
    type ContentBlock,
    type ConversationEntry,
    type ModelCatalogEntry,
    type SubAgentAppearance,
    type SubAgentIconId,
    type SubAgentRecord,
    type SubAgentStatus,
    type SubagentRole,
    type SubagentsSettings,
    type UserEntry,
} from '@cpa/plugin-api'
import { formatSubagentRolesForPrompt } from '@cpa/plugin-sdk'
import { buildSystemPrompt } from '../context/systemPrompt'
import { isEnhancementAppliedToModel } from '../context/systemPromptEnhancer'
import {
    estimateContextTokens,
    estimateTokens,
} from '../context/tokenEstimate'
import { formatWorktreeModePrompt } from '../context/worktreeMode'
import { HookProvider } from '../providers/HookProvider'
import {
    isUserPromptHookContextBlock,
    resolveDynamicReasoningEffort,
    resolveDynamicSpeed,
} from '../agent/agentLoop'
import {
    previewToolSetForPrompt,
    toSystemPromptToolDescriptors,
} from '../agent/toolSetPreview'
import { buildSubAgentTurnDeliveryId, isSessionUnfinished } from '../session/unfinished'
import type { PreparedAgentRun } from '@/features/agent/types'

const DEFAULT_SUBAGENT_SETTINGS: SubagentsSettings = {
    enabled: true,
    concurrency: 10,
    maxPerSession: 3,
    maxDepth: 1,
}

export {
    normalizeToolCallId,
    type SubAgentAppearance,
    type SubAgentIconId,
    type SubAgentRecord,
    type SubAgentStatus,
    type SubagentsSettings,
}

export const SUBAGENT_APPEARANCES: readonly SubAgentAppearance[] = [
    { color: '#9b7dff', icon: 'sparkle' },
    { color: '#3dd68c', icon: 'atom' },
    { color: '#f778ba', icon: 'flower' },
    { color: '#8b7cff', icon: 'hexagon' },
    { color: '#f5c518', icon: 'sun' },
    { color: '#7c8cff', icon: 'orbit' },
    { color: '#63b3ed', icon: 'atom' },
    { color: '#f687b3', icon: 'flame' },
    { color: '#b794f4', icon: 'sparkle' },
    { color: '#68d391', icon: 'brain' },
    { color: '#f6ad55', icon: 'sun' },
    { color: '#fc8181', icon: 'hexagon' },
    { color: '#4fd1c5', icon: 'orbit' },
    { color: '#d6bcfa', icon: 'flower' },
    { color: '#90cdf4', icon: 'flame' },
    { color: '#9ae6b4', icon: 'atom' },
]

export function pickSubAgentAppearance(index: number): SubAgentAppearance {
    const normalizedIndex = Math.max(0, Math.floor(index))
    return SUBAGENT_APPEARANCES[normalizedIndex % SUBAGENT_APPEARANCES.length]!
}

export function normalizeAgentName(value: string | undefined): string {
    if (typeof value !== 'string') return ''
    return value
        .replace(/[\u0000-\u001F\u007F]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 32)
}

function makeUniqueAgentName(name: string, usedNames: ReadonlySet<string>): string {
    if (!usedNames.has(name)) return name
    let suffix = 2
    let candidate = `${name} ${suffix}`
    while (usedNames.has(candidate)) {
        suffix += 1
        candidate = `${name} ${suffix}`
    }
    return candidate
}

export function lastAssistantText(entries: readonly ConversationEntry[]): string {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (!entry || entry.kind !== 'assistant') continue
        const text = entry.content
            .filter((block: any): block is { type: 'text'; text: string } => block.type === 'text')
            .map((block: any) => block.text)
            .join('')
            .trim()
        if (text.length > 0) {
            return text
        }
    }
    return ''
}

/**
 * Extract the latest non-empty assistant text belonging strictly to the current user turn
 * (stops walking backward as soon as a user entry boundary is crossed).
 */
export function currentTurnAssistantText(entries: readonly ConversationEntry[]): string {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (!entry) continue
        if (entry.kind === 'user') break
        if (entry.kind !== 'assistant') continue
        const text = entry.content
            .filter((block: any): block is { type: 'text'; text: string } => block.type === 'text')
            .map((block: any) => block.text)
            .join('')
            .trim()
        if (text.length > 0) {
            return text
        }
    }
    return ''
}

export function collectSpawnAgentToolCallIds(
    entries: readonly ConversationEntry[],
): Set<string> {
    const ids = new Set<string>()
    for (const entry of entries) {
        if (entry.kind !== 'assistant') continue
        for (const block of entry.content) {
            if ((block as any).type !== 'toolCall' || (block as any).name !== 'spawn_agent') {
                continue
            }
            ids.add((block as any).id)
            const normalized = normalizeToolCallId((block as any).id)
            if (normalized) ids.add(normalized)
        }
    }
    return ids
}

export function isLinkedSubAgent(
    agent: Pick<SubAgentRecord, 'parentToolCallId'>,
    keepToolCallIds: ReadonlySet<string>,
): boolean {
    const id = agent.parentToolCallId
    if (!id) return false
    if (keepToolCallIds.has(id)) return true
    return keepToolCallIds.has(normalizeToolCallId(id))
}

export function buildSubAgentDeveloperPrompt(
    roleName?: string,
    rolePrompt?: string,
): string {
    const trimmed = (rolePrompt || '').trim()
    if (!trimmed) return ''
    return roleName
        ? `Role: ${roleName}\nYou must strictly act according to the following role prompt instructions:\n${trimmed}`
        : `You must strictly act according to the following role prompt instructions:\n${trimmed}`
}

export interface SubAgentExtraPromptPart {
    id?: string
    content: string
    order?: number
}

export interface SubAgentSystemPromptParts {
    systemPrompt: string
    mutableCoreSystemPrompt: string
    verbatimContextPrompt: string
}

export interface BuildSubAgentSystemPromptOptions {
    extensionRegistry?: any
    nestedTools?: readonly AgentTool[]
    promptGuidelines?: readonly string[]
    extraGuidelines?: readonly string[]
    extraPromptContents?: readonly SubAgentExtraPromptPart[]
    allowSubagents?: boolean
    roles?: readonly SubagentRole[]
    rolePrompt?: string
    roleName?: string
    currentRoleId?: string
    currentRoleName?: string
}

export function buildSubAgentSystemPromptParts(
    prepared: any,
    codingTools: readonly AgentTool[],
    agentName: string,
    options?: BuildSubAgentSystemPromptOptions,
): SubAgentSystemPromptParts {
    const registry = options?.extensionRegistry
    const pluginPrompts = registry?.getSystemPrompts ? registry.getSystemPrompts('subagent') : []
    const pluginGuidelines = (pluginPrompts || [])
        .map((p: any) => p.guideline)
        .filter((g: any): g is string => typeof g === 'string' && g.trim().length > 0)
    const promptParts: Array<{ id?: string; content: string; order: number }> = []
    for (const part of options?.extraPromptContents ?? []) {
        const trimmed = typeof part?.content === 'string' ? part.content.trim() : ''
        if (!trimmed) continue
        if (part.id && promptParts.some((existing) => existing.id === part.id)) continue
        promptParts.push({
            id: part.id,
            content: trimmed,
            order: typeof part.order === 'number' ? part.order : 100,
        })
    }
    for (const p of pluginPrompts || []) {
        const trimmed = typeof p?.content === 'string' ? p.content.trim() : ''
        if (!trimmed) continue
        if (p?.id && promptParts.some((existing) => existing.id === p.id)) continue
        promptParts.push({
            id: typeof p?.id === 'string' ? p.id : undefined,
            content: trimmed,
            order: typeof p?.order === 'number' ? p.order : 100,
        })
    }
    promptParts.sort((a, b) => a.order - b.order)

    const appendParts: string[] = []
    if (prepared?.snapshot?.appendSystem?.content) {
        appendParts.push(prepared.snapshot.appendSystem.content)
    }
    if (options?.allowSubagents) {
        appendParts.push(
            `You are a sub-agent named ${agentName}. Complete the assigned task thoroughly. ` +
                'When finished, provide a clear final answer. You may spawn child subagents if necessary.',
        )
    } else {
        appendParts.push(
            `You are a sub-agent named ${agentName}. Complete the assigned task thoroughly. ` +
                'When finished, provide a clear final answer. Do not spawn other agents.',
        )
    }
    for (const part of promptParts) {
        appendParts.push(part.content)
    }

    const effectiveGuidelines = [
        ...(options?.promptGuidelines ?? []),
        ...(options?.extraGuidelines ?? []),
        ...pluginGuidelines,
    ]
    const toolDescriptors = toSystemPromptToolDescriptors(codingTools)
    const nestedToolDescriptors = options?.nestedTools
        ? toSystemPromptToolDescriptors(options.nestedTools)
        : undefined
    const contextFiles = (prepared?.snapshot?.contextFiles ?? []).map((file: any) => ({
        path: file.path,
        content: file.content,
    }))
    const sharedBuildOptions = {
        cwd: prepared?.projectCwd,
        tools: toolDescriptors,
        nestedTools: nestedToolDescriptors,
        customPrompt: prepared?.snapshot?.system?.content,
        appendSystemPrompt: appendParts.join('\n\n'),
        promptGuidelines: effectiveGuidelines,
        language: prepared?.language,
        personality: prepared?.personality,
        gitSettings: prepared?.gitSettings,
    }

    const hasSpawnAgent = codingTools.some((tool) => tool.name === 'spawn_agent')
    const canDelegate = Boolean(options?.allowSubagents) && hasSpawnAgent
    const roles = canDelegate ? (options?.roles ?? prepared?.subagentsSettings?.roles) : undefined
    const rolesSection =
        canDelegate && roles && roles.length > 0
            ? formatSubagentRolesForPrompt(roles)
            : ''
    const normalizedCurrentRoleId = options?.currentRoleId?.trim().toLowerCase() || ''
    const normalizedCurrentRoleName = options?.currentRoleName?.trim().toLowerCase() || ''
    const coreRoles =
        canDelegate && roles && roles.length > 0
            ? roles.map((role: SubagentRole) => {
                  const rid = role.id?.trim().toLowerCase() || ''
                  const rname = role.name?.trim().toLowerCase() || ''
                  const matchesCurrent =
                      (normalizedCurrentRoleId.length > 0 && rid === normalizedCurrentRoleId) ||
                      (normalizedCurrentRoleName.length > 0 && rname === normalizedCurrentRoleName)
                  return matchesCurrent ? { ...role, description: '' } : role
              })
            : undefined
    const coreRolesSection =
        coreRoles && coreRoles.length > 0 ? formatSubagentRolesForPrompt(coreRoles) : ''
    const appendTrailingSections = (base: string, section: string): string => {
        const withWorktree = prepared?.worktreePolicy
            ? `${base}\n${formatWorktreeModePrompt(prepared.worktreePolicy)}`
            : base
        return section ? `${withWorktree}${section}` : withWorktree
    }

    const mutableCoreSystemPrompt = appendTrailingSections(
        buildSystemPrompt({
            ...sharedBuildOptions,
            contextFiles: [],
        }),
        coreRolesSection,
    )

    const verbatimContextPrompt =
        typeof prepared?.snapshot?.verbatimContextPrompt === 'string'
            ? prepared.snapshot.verbatimContextPrompt
            : contextFiles
                  .map((file: { content?: unknown }) =>
                      typeof file.content === 'string' ? file.content : '',
                  )
                  .filter((content: string) => content.length > 0)
                  .join('\n\n')

    const withRoles = appendTrailingSections(
        buildSystemPrompt({
            ...sharedBuildOptions,
            contextFiles,
        }),
        rolesSection,
    )

    let systemPrompt = withRoles
    if (options?.rolePrompt && options.rolePrompt.trim().length > 0) {
        const developerBlock = buildSubAgentDeveloperPrompt(
            options.roleName,
            options.rolePrompt,
        )
        if (developerBlock) {
            systemPrompt = `<developer_instructions>\n${developerBlock}\n</developer_instructions>\n\n${withRoles}`
        }
    }

    return {
        systemPrompt,
        mutableCoreSystemPrompt,
        verbatimContextPrompt,
    }
}

export function buildSubAgentSystemPrompt(
    prepared: any,
    codingTools: readonly AgentTool[],
    agentName: string,
    options?: BuildSubAgentSystemPromptOptions,
): string {
    return buildSubAgentSystemPromptParts(prepared, codingTools, agentName, options).systemPrompt
}

export function isSubAgentToolName(name?: string): boolean {
    if (!name) return false
    return (
        name === 'spawn_agent' ||
        name === 'send_message' ||
        name === 'stop_agent' ||
        name === 'send_input'
    )
}

export function isMainOnlyTool(tool: AgentTool): boolean {
    return (
        tool.name === 'title' ||
        tool.name === 'set_session_title' ||
        tool.targetAgent === 'main'
    )
}

export function subAgentToolsOnly(tools: readonly AgentTool[]): AgentTool[] {
    return tools.filter((tool) => !isMainOnlyTool(tool))
}

export function codingToolsOnly(tools: readonly AgentTool[]): AgentTool[] {
    return tools.filter(
        (tool) => !isSubAgentToolName(tool.name) && !isMainOnlyTool(tool),
    )
}

export interface SubAgentAsyncSettledEvent {
    deliveryId?: string
    parentSessionId: string
    agentId: string
    agentName: string
    roleName?: string
    modelId: string
    status: 'completed' | 'error'
    resultText: string
    contextMetrics: SubAgentContextMetrics
    startedAt: number
    completedAt: number
    triggerOrigin: 'user' | 'internal'
}

export interface SubAgentHostListener {
    /** Upserts report only live additions and patches, not initial, hydrated or pruned snapshots. */
    stateMode?: 'snapshot' | 'upserts'
    onStateChange(agents: readonly SubAgentRecord[]): void
    onEvent?(event: any): void
    onUserEntry?(entry: UserEntry): unknown
    onUserEntryRemoved?(sessionId: string, entryId: string, options?: { force?: boolean }): void
    /** Fired & awaited BEFORE publishing terminal status to onStateChange / SQLite for crash-safe callback durability. */
    onAsyncAgentDurableRecord?(event: SubAgentAsyncSettledEvent): void | Promise<void>
    /** Fired when a previously recorded durable callback must be revoked (e.g. explicit stop() during persistence). */
    onAsyncAgentDurableCancel?(event: SubAgentAsyncSettledEvent): void
    onAsyncAgentSettled?(event: SubAgentAsyncSettledEvent): void
}

export interface SubAgentRunRequest {
    agentId: string
    parentSessionId?: string
    sessionId: string
    runId: string
    prepared: PreparedAgentRun
    entries: readonly ConversationEntry[]
    userEntry: UserEntry
    model: ModelCatalogEntry
    reasoningEffort?: string
    speed?: 'standard' | 'fast' | string
    systemPrompt: string
    enhancedSystemPrompt?: string
    developerPrompt?: string
    tools: readonly AgentTool[]
    signal: AbortSignal
    getRuntimeSettings?: () => {
        reasoningEffort?: string
        reasoningLevel?: string
        speed?: string
    } | undefined
}

export interface SubAgentEnhancedPromptContext {
    mutableCoreSystemPrompt: string
    verbatimContextPrompt: string
    effectiveTools: readonly AgentTool[]
    requiredToolNames: readonly string[]
    entries: readonly ConversationEntry[]
}

export interface SubAgentEnhancedPromptRequest {
    parentSessionId: string
    childSessionId: string
    model: ModelCatalogEntry
    reasoningEffort?: string
    isNewSession: boolean
    buildPromptContext: () => Promise<SubAgentEnhancedPromptContext>
}

export interface SubAgentHostConfig {
    prepared: PreparedAgentRun
    codingTools: readonly AgentTool[]
    allTools?: readonly AgentTool[]
    subagentsSettings?: SubagentsSettings
    gitSettings?: any
    models: readonly ModelCatalogEntry[]
    extensionRegistry?: any
    hookEngine?: any
    /** Controls whether subagents execute synchronously (blocking) or asynchronously in the background. */
    executionMode?: 'sync' | 'async'
    /** Retains the parent generation snapshot while a background subagent is active. */
    retainSnapshot?: () => void
    /** Releases the retained generation snapshot when the background subagent finishes. */
    releaseSnapshot?: () => void
    getEntries?: (sessionId: string) => Promise<ConversationEntry[]> | ConversationEntry[]
    getEnhancedSystemPrompt?: (parentSessionId: string) => string | undefined
    resolveEnhancedSystemPrompt?: (
        parentSessionId: string,
        signal?: AbortSignal,
    ) => Promise<string | undefined>
    resolveSubAgentEnhancedPrompt?: (
        request: SubAgentEnhancedPromptRequest,
        signal?: AbortSignal,
    ) => Promise<string | undefined>
}

export interface SubAgentParentContext {
    sessionId: string
    runId: string
    turnVisibility?: 'visible' | 'internal'
    getRuntimeSettings?: () => {
        reasoningEffort?: string
        reasoningLevel?: string
        speed?: string
    } | undefined
}

export interface SubAgentHostDependencies {
    generateId: () => string
    now: () => number
    run: (request: SubAgentRunRequest) => AsyncIterable<any>
}

interface ChildRuntime {
    controller: AbortController
    speed?: string
    inbox: (UserEntry | string)[]
    entries: ConversationEntry[]
    historyState?: 'reloadable' | 'evicted'
    running: boolean
    acceptingInbox?: boolean
    runChain: Promise<void>
    hydratingInitialEntries?: boolean
    initialHydrationPromise?: Promise<void>
    deferredInboxIds?: Set<string>
    /** Assistant entry ID produced by the currently executing turn (reset before each turn). */
    lastTurnAssistantEntryId?: string
    /** Every UserEntry ID claimed by this runtime (from initial/resumed entries, inbox, or active turn). */
    claimedUserEntryIds?: Set<string>
    /** Normalized parentToolCallIds already claimed by this runtime. */
    claimedToolCallIds?: Set<string>
}

export interface SubAgentContextMetrics {
    contextTokens: number | null
    contextTokensSource: 'exact' | 'estimated' | 'unknown'
    maxContextTokens: number | null
    usagePercent: number | null
    inProgress?: boolean
}

function normalizePositiveContextWindow(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.floor(value)
    }
    return null
}

function resolveKnownModelContextWindow(
    models: readonly ModelCatalogEntry[],
    modelId: string | undefined,
    fallback?: ModelCatalogEntry,
): number | null {
    const raw = typeof modelId === 'string' ? modelId.trim() : ''
    if (!raw) {
        return normalizePositiveContextWindow(fallback?.contextWindow)
    }
    const { modelId: parsedId } = parseModelSpec(raw)
    const requested = parsedId || raw
    const lowered = requested.toLowerCase()
    const match = models.find(
        (entry) =>
            entry.id === requested ||
            entry.id.toLowerCase() === lowered ||
            entry.label.toLowerCase() === lowered,
    )
    if (match) {
        return normalizePositiveContextWindow(match.contextWindow)
    }
    if (
        fallback &&
        (fallback.id === requested ||
            fallback.id.toLowerCase() === lowered ||
            fallback.label.toLowerCase() === lowered)
    ) {
        return normalizePositiveContextWindow(fallback.contextWindow)
    }
    return null
}

function isCompletedAssistantEntry(entry: ConversationEntry): entry is AssistantEntry {
    if (entry.kind !== 'assistant') return false
    if (entry.status !== 'done') return false
    if (
        entry.stopReason === 'error' ||
        entry.stopReason === 'aborted' ||
        entry.stopReason === 'pending'
    ) {
        return false
    }
    return !entry.errorMessage
}

function extractUserEntryText(entry: UserEntry): string {
    if (!Array.isArray(entry.content)) return ''
    return entry.content
        .filter(
            (block, index): block is Extract<ContentBlock, { type: 'text' }> =>
                block?.type === 'text' &&
                typeof block.text === 'string' &&
                !isUserPromptHookContextBlock(block, index),
        )
        .map((block) => block.text)
        .join('')
        .trim()
}

function isCleanTerminalAssistant(entry: AssistantEntry): boolean {
    if (entry.status !== 'done') return false
    if (entry.stopReason !== 'stop' && entry.stopReason !== 'length') return false
    if (entry.errorMessage) return false
    const content = Array.isArray(entry.content) ? entry.content : []
    // Unfulfilled tool calls on a trailing assistant mean the turn did not cleanly terminate.
    if (content.some((block) => block?.type === 'toolCall')) return false
    // A finalized empty streaming shell with neither content nor usage is not a completed reply.
    if (content.length === 0 && entry.usage === undefined) return false
    return true
}

function isContinuableToolUseAssistant(entry: AssistantEntry): boolean {
    if (entry.status !== 'done' || entry.stopReason !== 'toolUse') return false
    if (entry.errorMessage) return false
    const content = Array.isArray(entry.content) ? entry.content : []
    return content.some((block) => block?.type === 'toolCall')
}

/**
 * Detect whether an idle send_message is replaying the exact prompt of a trailing
 * interrupted/unfinished turn. When matched, returns the existing trailing user entry
 * and a cleaned entry list (stripping dangling unfinished assistant entries that cannot
 * be safely continued) so no duplicate user entry is appended.
 */
export function resolveInterruptedUserReplay(
    entries: readonly ConversationEntry[],
    incomingMessage: string,
): { userEntry: UserEntry; cleanedEntries: ConversationEntry[] } | null {
    if (!entries || entries.length === 0) return null

    let lastUserIndex = -1
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.kind === 'user') {
            lastUserIndex = i
            break
        }
    }
    if (lastUserIndex < 0) return null

    const lastUser = entries[lastUserIndex] as UserEntry
    if (
        !Array.isArray(lastUser.content) ||
        lastUser.content.some((block) => block?.type !== 'text')
    ) {
        return null
    }
    const normalizedIncoming = incomingMessage.trim()
    if (!normalizedIncoming || extractUserEntryText(lastUser) !== normalizedIncoming) {
        return null
    }

    let tailIndex = -1
    for (let i = entries.length - 1; i > lastUserIndex; i -= 1) {
        if (entries[i]?.kind !== 'compaction') {
            tailIndex = i
            break
        }
    }

    // No assistant/toolResult after the matching trailing user entry -> interrupted.
    if (tailIndex < 0) {
        return {
            userEntry: lastUser,
            cleanedEntries: entries.slice(),
        }
    }

    const tailEntry = entries[tailIndex]!
    // Tool result without a follow-up final assistant reply -> interrupted mid-turn.
    if (tailEntry.kind === 'toolResult') {
        return {
            userEntry: lastUser,
            cleanedEntries: entries.slice(),
        }
    }

    if (tailEntry.kind === 'assistant') {
        if (isCleanTerminalAssistant(tailEntry)) {
            return null
        }

        const cleanedEntries = entries.slice()
        // Drop trailing unfinished assistant entries that cannot be continued as valid toolUse.
        for (let i = cleanedEntries.length - 1; i > lastUserIndex; i -= 1) {
            const candidate = cleanedEntries[i]
            if (!candidate || candidate.kind === 'compaction') continue
            if (candidate.kind !== 'assistant') break
            if (isContinuableToolUseAssistant(candidate)) break
            cleanedEntries.splice(i, 1)
        }
        return {
            userEntry: lastUser,
            cleanedEntries,
        }
    }

    return null
}

function extractExactUsageTokens(usage: AssistantEntry['usage']): number | null {
    if (!usage) return null
    if (usage.totalTokens !== undefined) {
        if (typeof usage.totalTokens !== 'number' || !Number.isFinite(usage.totalTokens) || usage.totalTokens < 0) {
            return null
        }
        if (usage.totalTokens > 0) {
            return Math.round(usage.totalTokens)
        }
    }
    const components = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite]
    for (const value of components) {
        if (value === undefined) continue
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            return null
        }
    }
    const inputSide = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
    // Output-only counts without input context tokens cannot represent the full context total.
    if (inputSide <= 0) {
        return null
    }
    const sum = inputSide + (usage.output ?? 0)
    return sum > 0 ? Math.round(sum) : null
}

function formatDroppedInboxNotice(droppedCount: number): string {
    if (droppedCount === 1) {
        return '(1 queued follow-up message was not executed)'
    }
    if (droppedCount > 1) {
        return `(${droppedCount} queued follow-up messages were not executed)`
    }
    return ''
}

function formatAbortedBody(name: string, last: string, notice?: string): string {
    const base = last.length > 0 ? last : `${name} was stopped`
    const trimmedNotice = notice?.trim()
    return trimmedNotice ? `${base} ${trimmedNotice}` : base
}

/**
 * Compute the sub-agent's active context token count and model context window.
 * Distinguishes exact upstream usage from char/4 estimates and unknown states,
 * and never fabricates a fallback window when the model window cannot be confirmed.
 */
export function resolveSubAgentContextMetrics(
    entries: readonly ConversationEntry[],
    contextWindow?: number | null,
    options?: { inProgress?: boolean },
): SubAgentContextMetrics {
    const maxContextTokens = normalizePositiveContextWindow(contextWindow)
    const inProgress = Boolean(options?.inProgress)

    if (entries.length === 0) {
        return {
            contextTokens: null,
            contextTokensSource: 'unknown',
            maxContextTokens,
            usagePercent: null,
            ...(inProgress ? { inProgress: true } : {}),
        }
    }

    let effectiveEntries = entries
    if (inProgress) {
        let lastCompletedAssistantIndex = -1
        for (let i = entries.length - 1; i >= 0; i -= 1) {
            const entry = entries[i]
            if (entry && isCompletedAssistantEntry(entry)) {
                lastCompletedAssistantIndex = i
                break
            }
        }
        if (lastCompletedAssistantIndex < 0) {
            return {
                contextTokens: null,
                contextTokensSource: 'unknown',
                maxContextTokens,
                usagePercent: null,
                inProgress: true,
            }
        }
        effectiveEntries = entries.slice(0, lastCompletedAssistantIndex + 1)
    }

    let latestCompactionIndex = -1
    for (let i = effectiveEntries.length - 1; i >= 0; i -= 1) {
        if (effectiveEntries[i]?.kind === 'compaction') {
            latestCompactionIndex = i
            break
        }
    }

    const searchStart = latestCompactionIndex >= 0 ? latestCompactionIndex + 1 : 0
    let lastUsageIndex: number | null = null
    let baseUsageTokens = 0

    for (let i = effectiveEntries.length - 1; i >= searchStart; i -= 1) {
        const entry = effectiveEntries[i]
        if (entry && isCompletedAssistantEntry(entry)) {
            const exactTokens = extractExactUsageTokens(entry.usage)
            if (exactTokens !== null) {
                lastUsageIndex = i
                baseUsageTokens = exactTokens
                break
            }
        }
    }

    let contextTokens: number | null = null
    let contextTokensSource: 'exact' | 'estimated' | 'unknown' = 'unknown'

    if (lastUsageIndex !== null) {
        const hasTrailingEntries = lastUsageIndex < effectiveEntries.length - 1
        let trailingTokens = 0
        for (let i = lastUsageIndex + 1; i < effectiveEntries.length; i += 1) {
            const entry = effectiveEntries[i]
            if (entry) {
                trailingTokens += estimateTokens(entry)
            }
        }
        contextTokens = Math.max(0, baseUsageTokens + trailingTokens)
        contextTokensSource = !hasTrailingEntries ? 'exact' : 'estimated'
    } else {
        const estimated = Math.max(0, Math.round(estimateContextTokens(effectiveEntries).tokens))
        if (estimated > 0) {
            contextTokens = estimated
            contextTokensSource = 'estimated'
        }
    }

    const usagePercent =
        contextTokens !== null && maxContextTokens !== null
            ? Math.max(0, (contextTokens / maxContextTokens) * 100)
            : null

    return {
        contextTokens,
        contextTokensSource,
        maxContextTokens,
        usagePercent,
        ...(inProgress ? { inProgress: true } : {}),
    }
}

function formatContextUsagePercent(
    contextTokens: number,
    maxContextTokens: number,
): string {
    const percent = Math.max(0, (contextTokens / maxContextTokens) * 100)
    let formatted = percent.toFixed(2)
    // Prevent .toFixed(2) rounding from crossing the strict 30% or 75% policy boundaries.
    const scaled = contextTokens * 100
    const threshold30 = maxContextTokens * 30
    const threshold75 = maxContextTokens * 75
    if (formatted === '30.00') {
        if (scaled < threshold30) formatted = '29.99'
        else if (scaled > threshold30) formatted = '30.01'
    } else if (formatted === '75.00') {
        if (scaled < threshold75) formatted = '74.99'
        else if (scaled > threshold75) formatted = '75.01'
    }
    return `${formatted}%`
}

function formatAgentResult(
    name: string,
    agentId: string,
    body: string,
    contextMetrics: SubAgentContextMetrics,
): string {
    const qualifier =
        contextMetrics.contextTokens === null
            ? ''
            : contextMetrics.inProgress
              ? contextMetrics.contextTokensSource === 'exact'
                  ? ' (last_completed_turn)'
                  : ' (last_completed_turn, estimated)'
              : contextMetrics.contextTokensSource === 'estimated'
                ? ' (estimated)'
                : ''
    const contextTokensText =
        contextMetrics.contextTokens === null
            ? 'unknown'
            : `${contextMetrics.contextTokens}${qualifier}`
    const maxContextText =
        contextMetrics.maxContextTokens === null
            ? 'unknown'
            : String(contextMetrics.maxContextTokens)
    const usageText =
        contextMetrics.contextTokens !== null && contextMetrics.maxContextTokens !== null
            ? `${formatContextUsagePercent(contextMetrics.contextTokens, contextMetrics.maxContextTokens)}${qualifier}`
            : 'unknown'
    return `[sub-agent ${name} id=${agentId} context_tokens=${contextTokensText} max_context_tokens=${maxContextText} context_usage=${usageText}]\n${body}`
}

function textResult(text: string, isError = false) {
    return {
        content: [{ type: 'text' as const, text }],
        isError,
    }
}

function cloneRecord(record: SubAgentRecord): SubAgentRecord {
    return { ...record }
}

const KNOWN_REASONING_EFFORTS: ReadonlySet<string> = new Set([
    'off',
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
    'persistent',
])

/**
 * Parse a model spec which may be formatted as:
 * - "grok-4.6:xhigh" -> { modelId: "grok-4.6", reasoningEffort: "xhigh" }
 * - "grok-4.6" -> { modelId: "grok-4.6" }
 */
export function parseModelSpec(spec: string | undefined): {
    modelId?: string
    reasoningEffort?: string
} {
    if (!spec || typeof spec !== 'string') return {}
    const trimmed = spec.trim()
    if (!trimmed) return {}

    const colonIndex = trimmed.lastIndexOf(':')
    if (colonIndex > 0) {
        const modelId = trimmed.slice(0, colonIndex).trim()
        const reasoningEffort = trimmed.slice(colonIndex + 1).trim()
        if (
            modelId &&
            reasoningEffort &&
            KNOWN_REASONING_EFFORTS.has(reasoningEffort.toLowerCase())
        ) {
            return { modelId, reasoningEffort }
        }
    }

    return { modelId: trimmed }
}

/**
 * Resolve the reasoning effort a child model should send upstream.
 * An explicitly specified effort is matched first; if none or unmatched,
 * the preferred parent effort is checked; otherwise the child model's
 * first advertised level is used.
 */
export function resolveChildReasoning(
    model: ModelCatalogEntry,
    preferred?: string,
    fallbackPreferred?: string,
): string | undefined {
    const levels = model.reasoningLevels ?? []
    if (levels.length === 0) {
        return undefined
    }
    if (preferred) {
        const normalizedPreferred = preferred.toLowerCase()
        const match = levels.find(
            (option) =>
                option.requestValue?.toLowerCase() === normalizedPreferred ||
                option.id?.toLowerCase() === normalizedPreferred,
        )
        if (match) return match.requestValue ?? match.id
    }
    if (fallbackPreferred) {
        const normalizedFallback = fallbackPreferred.toLowerCase()
        const fallbackMatch = levels.find(
            (option) =>
                option.requestValue?.toLowerCase() === normalizedFallback ||
                option.id?.toLowerCase() === normalizedFallback,
        )
        if (fallbackMatch) return fallbackMatch.requestValue ?? fallbackMatch.id
    }
    const nonPersistent = levels.find(
        (option) =>
            option.id?.toLowerCase() !== 'persistent' &&
            option.requestValue?.toLowerCase() !== 'persistent',
    )
    const defaultOption = nonPersistent ?? levels[0]
    return defaultOption?.requestValue ?? defaultOption?.id
}

export function resolveCatalogModel(
    models: readonly ModelCatalogEntry[],
    modelId: string | undefined,
    fallback: ModelCatalogEntry,
): ModelCatalogEntry {
    const raw = typeof modelId === 'string' ? modelId.trim() : ''
    if (!raw) return fallback

    const { modelId: parsedId } = parseModelSpec(raw)
    const requested = parsedId || raw

    const lowered = requested.toLowerCase()
    const match = models.find(
        (entry) =>
            entry.id === requested ||
            entry.id.toLowerCase() === lowered ||
            entry.label.toLowerCase() === lowered,
    )
    if (match) return match

    const next: ModelCatalogEntry = {
        ...fallback,
        id: requested,
        label: requested,
    }
    if (next.persistentConfig !== undefined) {
        delete next.persistentConfig
    }
    if (next.cpaCapabilities !== undefined) {
        delete next.cpaCapabilities
    }
    if (Array.isArray(next.reasoningLevels)) {
        const filteredLevels = next.reasoningLevels.filter(
            (option) =>
                option.id?.toLowerCase() !== 'persistent' &&
                option.requestValue?.toLowerCase() !== 'persistent',
        )
        if (filteredLevels.length !== next.reasoningLevels.length) {
            next.reasoningLevels = filteredLevels
        }
    }
    return next
}

export class SubAgentHost {
    private readonly generateId: () => string
    private readonly now: () => number
    private readonly runChild: (request: SubAgentRunRequest) => AsyncIterable<any>

    private readonly agents = new Map<string, SubAgentRecord>()
    private readonly runtimes = new Map<string, ChildRuntime>()
    private readonly pendingStarts = new Map<
        string,
        {
            inbox: (UserEntry | string)[]
            runtimeAttached: boolean
            acceptingInbox?: boolean
            rejecting?: boolean
            cancelled: boolean
            abortStart: () => void
            completion: Promise<ReturnType<typeof textResult>>
            resolveCompletion: (result: ReturnType<typeof textResult>) => void
            settled: boolean
            claimedUserEntryIds?: Set<string>
            claimedToolCallIds?: Set<string>
        }
    >()
    private readonly resolvedContextWindows = new Map<string, number>()
    private readonly hookRejectedAgentIds = new Set<string>()
    private readonly acceptedSendToolCallIds = new Map<string, Set<string>>()
    private readonly inFlightSendReplays = new Map<
        string,
        Promise<ReturnType<typeof textResult>>
    >()
    private readonly cancellationEpochByParent = new Map<string, number>()
    private readonly cancellationEpochByAgent = new Map<string, number>()
    private readonly pendingRejectedSettlements = new Map<string, Promise<void>>()
    private readonly inFlightDurableUserEntryIds = new Set<string>()
    private readonly rolledBackDurableUserEntryIds = new Set<string>()
    private readonly turnEpochByAgent = new Map<string, number>()
    private readonly activeFinalizingResumes = new Map<
        string,
        { completion: Promise<ReturnType<typeof textResult>>; releaseConfig: () => void }
    >()
    private globalCancellationEpoch = 0
    private readonly listeners = new Set<SubAgentHostListener>()
    private readonly slotWaiters: Array<{
        agentId: string
        parentSessionId: string
        ownerToken?: symbol
        createdAt: number
        signal?: AbortSignal
        resolve: () => void
        reject: (error: any) => void
    }> = []

    private config: SubAgentHostConfig | null = null
    private configOwnerSessionId: string | null = null
    private parent: SubAgentParentContext | null = null
    private readonly configsByParentSession = new Map<string, SubAgentHostConfig>()
    private readonly parentsBySession = new Map<string, SubAgentParentContext>()
    /** Pinned configs for active subagents so background runs survive parent turn cleanup. */
    private readonly activeAgentConfigs = new Map<
        string,
        Array<{ token: symbol; config: SubAgentHostConfig; release: () => void }>
    >()

    constructor(deps: SubAgentHostDependencies) {
        this.generateId = deps.generateId
        this.now = deps.now
        this.runChild = deps.run
    }

    /**
     * Retain a per-run config pin and generation snapshot lease.
     * Returns an idempotent release function bound exclusively to this run token so
     * overlapping turns on the same agentId (e.g. follow-up starting during async SubagentStop)
     * can never release each other's snapshot lease or overwrite cleanup ownership.
     */
    private retainRunConfig(agentId: string, config: SubAgentHostConfig | null): () => void {
        if (!config) return () => {}
        const token = Symbol('run-pin:' + agentId)
        let retained = false
        if (typeof config.retainSnapshot === 'function') {
            config.retainSnapshot()
            retained = true
        }
        let released = false
        const release = () => {
            if (released) return
            released = true
            const list = this.activeAgentConfigs.get(agentId)
            if (list) {
                const idx = list.findIndex((item) => item.token === token)
                if (idx !== -1) {
                    list.splice(idx, 1)
                }
                if (list.length === 0) {
                    this.activeAgentConfigs.delete(agentId)
                    this.releaseEvictedHistory(agentId)
                }
            }
            if (retained) {
                try {
                    config.releaseSnapshot?.()
                } catch {
                    // Ignore snapshot release errors during cleanup
                }
            }
        }
        let list = this.activeAgentConfigs.get(agentId)
        if (!list) {
            list = []
            this.activeAgentConfigs.set(agentId, list)
        }
        list.push({ token, config, release })
        return release
    }

    private getConfig(parentSessionId?: string, agentId?: string): SubAgentHostConfig | null {
        if (agentId) {
            const list = this.activeAgentConfigs.get(agentId)
            const pinned = list && list.length > 0 ? list[list.length - 1]?.config : undefined
            if (pinned) return pinned
        }
        const trimmedParent = parentSessionId?.trim()
        if (trimmedParent) {
            const scoped = this.configsByParentSession.get(trimmedParent)
            if (scoped) return scoped
            // Fail closed when the latest global config explicitly belongs to a different session
            // so concurrent prepares can never cross-contaminate working directories or API configs.
            if (this.configOwnerSessionId && this.configOwnerSessionId !== trimmedParent) {
                return null
            }
        }
        return this.config
    }

    private isSlotOverLimit(
        parentSessionId: string,
        config: SubAgentHostConfig | null,
        excludeAgentId?: string,
    ): boolean {
        const { maxGlobal, maxSession } = this.getLimits(config)
        const { runningGlobal, runningSession } = this.getRunningCounts(
            parentSessionId,
            excludeAgentId,
        )
        return (
            runningGlobal >= maxGlobal ||
            runningSession >= maxSession ||
            this.slotWaiters.length > 0
        )
    }

    isLive(agentId: string): boolean {
        return Boolean(this.runtimes.get(agentId)?.running || this.pendingStarts.has(agentId))
    }

    evictIdleSession(sessionId: string): void {
        let record = this.agents.get(sessionId)
        if (!record || record.sessionId !== sessionId) {
            // Restored children can have a session ID distinct from their agent ID.
            for (const id of this.runtimes.keys()) {
                const candidate = this.agents.get(id)
                if (candidate?.sessionId === sessionId) {
                    record = candidate
                    break
                }
            }
        }
        if (!record || record.sessionId !== sessionId) return
        if (record.status === 'running' || record.status === 'queued') return
        const runtime = this.runtimes.get(record.id)
        if (!runtime?.historyState || !runtime.entries.length) return

        // The LRU only notifies once, even if stop has published a terminal status before
        // a durable callback or stop hook finishes. Mark this runtime, not a future turn.
        runtime.historyState = 'evicted'
        this.releaseEvictedHistory(record.id)
    }

    private releaseEvictedHistory(id: string): void {
        const runtime = this.runtimes.get(id)
        if (
            runtime?.historyState !== 'evicted' ||
            runtime.inbox.length ||
            this.isLive(id) ||
            this.activeAgentConfigs.has(id) ||
            this.activeFinalizingResumes.has(id) ||
            this.pendingRejectedSettlements.has(id)
        ) return
        const status = this.agents.get(id)?.status
        if (status === 'completed' || status === 'aborted' || status === 'error') runtime.entries = []
    }

    hasLiveForParent(parentSessionId: string): boolean {
        for (const agent of this.agents.values()) {
            if (agent.parentSessionId !== parentSessionId) continue
            if (this.isLive(agent.id)) return true
        }
        return false
    }

    private getParentContext(parentSessionId?: string): SubAgentParentContext | null {
        if (parentSessionId) {
            const scoped = this.parentsBySession.get(parentSessionId)
            if (scoped) return scoped
        }
        return this.parent
    }

    private findMatchingRole(
        query?: string,
        config: SubAgentHostConfig | null = this.config,
    ): SubagentRole | undefined {
        if (!query) return undefined
        const trimmed = query.trim().toLowerCase()
        if (!trimmed) return undefined
        const roles = config?.subagentsSettings?.roles ?? []
        // Prioritize exact ID match first, then name match (with whitespace trimming)
        return (
            roles.find((r) => r.id && r.id.trim().toLowerCase() === trimmed) ??
            roles.find((r) => r.name && r.name.trim().toLowerCase() === trimmed)
        )
    }

    private getLimits(config: SubAgentHostConfig | null = this.config): {
        enabled: boolean
        maxGlobal: number
        maxSession: number
        maxDepth: number
    } {
        const s = config?.subagentsSettings ?? DEFAULT_SUBAGENT_SETTINGS
        return {
            enabled: s.enabled ?? true,
            maxGlobal: typeof s.concurrency === 'number' && s.concurrency > 0 ? s.concurrency : 10,
            maxSession: typeof s.maxPerSession === 'number' && s.maxPerSession > 0 ? s.maxPerSession : 3,
            maxDepth: typeof s.maxDepth === 'number' && s.maxDepth > 0 ? s.maxDepth : 1,
        }
    }

    private getRunningCounts(
        parentSessionId: string,
        excludeAgentId?: string,
    ): { runningGlobal: number; runningSession: number } {
        let runningGlobal = 0
        let runningSession = 0
        for (const record of this.agents.values()) {
            if (excludeAgentId && record.id === excludeAgentId) continue
            // Only count live in-process running agents so stale hydrated pre-restart 'running' records
            // do not permanently occupy concurrency slots before they are resumed.
            if (record.status === 'running' && this.isLive(record.id)) {
                runningGlobal += 1
                if (record.parentSessionId === parentSessionId) {
                    runningSession += 1
                }
            }
        }
        return { runningGlobal, runningSession }
    }

    private async waitForSlot(
        agentId: string,
        parentSessionId: string,
        signal?: AbortSignal,
        ownerToken?: symbol,
    ): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const waiter = {
                agentId,
                parentSessionId,
                ownerToken,
                createdAt: this.agents.get(agentId)?.createdAt ?? this.now(),
                signal,
                resolve: () => {
                    this.patch(agentId, { status: 'running' })
                    resolve()
                },
                reject,
            }

            if (signal) {
                const onAbort = () => {
                    const idx = this.slotWaiters.indexOf(waiter)
                    if (idx !== -1) {
                        this.slotWaiters.splice(idx, 1)
                        this.patch(agentId, { status: 'aborted', completedAt: this.now() })
                    }
                    reject(new Error('Subagent aborted while queued'))
                }
                if (signal.aborted) {
                    this.patch(agentId, { status: 'aborted', completedAt: this.now() })
                    reject(new Error('Subagent aborted while queued'))
                    return
                }
                signal.addEventListener('abort', onAbort, { once: true })
            }

            this.slotWaiters.push(waiter)
            this.slotWaiters.sort((a, b) => a.createdAt - b.createdAt)
        })
    }

    private removeSlotWaiter(agentId: string, ownerToken?: symbol): boolean {
        let removed = false
        for (let i = this.slotWaiters.length - 1; i >= 0; i--) {
            const w = this.slotWaiters[i]
            if (
                w &&
                w.agentId === agentId &&
                (ownerToken === undefined || w.ownerToken === ownerToken)
            ) {
                this.slotWaiters.splice(i, 1)
                removed = true
            }
        }
        return removed
    }

    private removePendingInboxEntries(
        sessionId: string,
        inbox: readonly (UserEntry | string)[],
    ): void {
        for (const item of inbox) {
            if (typeof item !== 'string' && item.pendingStatus) {
                this.emitUserEntryRemoved(sessionId, item.id)
            }
        }
    }

    private drainQueue(): void {
        if (this.slotWaiters.length === 0) return

        // Clean up any aborted waiters
        for (let i = this.slotWaiters.length - 1; i >= 0; i--) {
            const waiter = this.slotWaiters[i]!
            if (waiter.signal?.aborted) {
                this.slotWaiters.splice(i, 1)
                this.patch(waiter.agentId, { status: 'aborted', completedAt: this.now() })
            }
        }

        this.slotWaiters.sort((a, b) => a.createdAt - b.createdAt)

        let i = 0
        while (i < this.slotWaiters.length) {
            const candidate = this.slotWaiters[i]!
            const candidateLimits = this.getLimits(
                this.getConfig(candidate.parentSessionId, candidate.agentId),
            )
            const { runningGlobal, runningSession } = this.getRunningCounts(candidate.parentSessionId)
            if (
                runningGlobal < candidateLimits.maxGlobal &&
                runningSession < candidateLimits.maxSession
            ) {
                this.slotWaiters.splice(i, 1)
                candidate.resolve()
            } else {
                i++
            }
        }
    }

    configure(config: SubAgentHostConfig, parentSessionId?: string | null): void {
        this.config = config
        const scopedSessionId = parentSessionId?.trim() || null
        this.configOwnerSessionId = scopedSessionId
        if (scopedSessionId) {
            this.configsByParentSession.set(scopedSessionId, config)
        }
    }

    setParentContext(
        parent: SubAgentParentContext | null,
        config?: SubAgentHostConfig,
    ): void {
        if (!parent) {
            this.parent = null
            this.parentsBySession.clear()
            this.configsByParentSession.clear()
            return
        }

        this.parent = parent
        this.parentsBySession.set(parent.sessionId, parent)
        const scopedConfig = config ?? this.config
        if (scopedConfig) {
            this.configsByParentSession.set(parent.sessionId, scopedConfig)
        }
    }

    clearParentContext(sessionId: string, runId?: string): void {
        const current = this.parentsBySession.get(sessionId)
        if (current && (!runId || current.runId === runId)) {
            this.parentsBySession.delete(sessionId)
            this.configsByParentSession.delete(sessionId)
        }
        if (
            this.parent?.sessionId === sessionId &&
            (!runId || this.parent.runId === runId)
        ) {
            const remaining = [...this.parentsBySession.values()]
            this.parent = remaining.length > 0 ? remaining[remaining.length - 1]! : null
        }
    }

    subscribe(listener: SubAgentHostListener): () => void {
        this.listeners.add(listener)
        if (listener.stateMode !== 'upserts') listener.onStateChange(this.list())
        return () => {
            this.listeners.delete(listener)
        }
    }

    list(parentSessionId?: string): SubAgentRecord[] {
        const records = [...this.agents.values()].map(cloneRecord)
        if (!parentSessionId) return records
        return records.filter((agent) => agent.parentSessionId === parentSessionId)
    }

    get(agentId: string): SubAgentRecord | undefined {
        const record = this.agents.get(agentId)
        return record ? cloneRecord(record) : undefined
    }

    hydrate(records: readonly SubAgentRecord[]): void {
        const activeAgents = new Map<string, SubAgentRecord>()
        for (const [id, agent] of this.agents) {
            if (
                this.runtimes.get(id)?.running ||
                agent.status === 'running' ||
                agent.status === 'queued'
            ) {
                activeAgents.set(id, agent)
            }
        }
        this.agents.clear()
        for (const record of records) {
            if (!record?.id) continue
            const active = activeAgents.get(record.id)
            if (active) {
                this.agents.set(record.id, active)
                continue
            }
            const hydratedRecord: SubAgentRecord = {
                ...record,
                depth: typeof record.depth === 'number' ? record.depth : (record.parentAgentId ? 2 : 1),
                status: record.status,
            }
            if (hydratedRecord.status === 'running' || hydratedRecord.status === 'queued') {
                delete hydratedRecord.clearedAt
            }
            this.agents.set(record.id, hydratedRecord)
        }
        for (const [id, active] of activeAgents) {
            if (!this.agents.has(id)) {
                this.agents.set(id, active)
            }
        }
        this.emitState()
    }

    markCleared(
        parentSessionId: string,
        agentIds: readonly string[],
        clearedAt: number,
    ): void {
        if (!parentSessionId || agentIds.length === 0) return
        const idSet = new Set(agentIds)
        for (const [id, current] of this.agents) {
            if (!idSet.has(id) || current.parentSessionId !== parentSessionId) continue
            if (
                this.isLive(id) ||
                current.status === 'running' ||
                current.status === 'queued'
            ) {
                continue
            }
            if (typeof current.clearedAt === 'number') continue
            this.agents.set(id, {
                ...current,
                clearedAt,
            })
        }
    }

    syncClearedFromRemote(records: readonly SubAgentRecord[]): void {
        if (!Array.isArray(records) || records.length === 0) return
        for (const remote of records) {
            if (!remote?.id || typeof remote.clearedAt !== 'number') continue
            if (remote.status === 'running' || remote.status === 'queued') continue
            const current = this.agents.get(remote.id)
            if (!current) continue
            if (
                this.isLive(remote.id) ||
                current.status === 'running' ||
                current.status === 'queued'
            ) {
                continue
            }
            if (current.clearedAt === remote.clearedAt) continue
            this.agents.set(remote.id, {
                ...current,
                clearedAt: current.clearedAt ?? remote.clearedAt,
            })
        }
    }

    removeUnlinkedForParent(
        parentSessionId: string,
        keptEntries: readonly ConversationEntry[],
    ): SubAgentRecord[] {
        const keepIds = collectSpawnAgentToolCallIds(keptEntries)
        const removed: SubAgentRecord[] = []
        for (const record of [...this.agents.values()]) {
            if (record.parentSessionId !== parentSessionId) continue
            if (isLinkedSubAgent(record, keepIds)) continue
            this.bumpAgentCancellationEpoch(record.id)
            this.teardownRuntime(record.id)
            this.agents.delete(record.id)
            this.acceptedSendToolCallIds.delete(record.id)
            this.hookRejectedAgentIds.delete(record.id)
            removed.push(cloneRecord(record))
        }
        if (removed.length > 0) this.emitState()
        return removed
    }

    async spawn(
        prompt: string,
        options: {
            name?: string
            role?: string
            toolCallId?: string
            parentSessionId?: string
            callerAgentId?: string
            modelId?: string
            reasoningEffort?: string
            signal?: AbortSignal
            onUpdate?: (partial: {
                content: { type: 'text'; text: string }[]
                details?: unknown
                isError?: boolean
            }) => void
        } = {},
    ): Promise<ReturnType<typeof textResult>> {
        const trimmed = prompt.trim()
        if (!trimmed) {
            return textResult(
                'spawn_agent requires a non-empty prompt. Retry spawn_agent once with the complete task instructions in prompt; do not omit prompt.',
                true,
            )
        }
        const requestedName = normalizeAgentName(options.name)
        if (!requestedName) {
            return textResult('spawn_agent requires a non-empty name', true)
        }
        const rawParentSessionId = options.parentSessionId ?? this.parent?.sessionId
        if (!rawParentSessionId) {
            return textResult('No active parent session to spawn a sub-agent', true)
        }

        // Determine depth, root parent session, and its run-scoped configuration.
        const parentAgent = options.callerAgentId
            ? this.agents.get(options.callerAgentId)
            : this.agents.get(rawParentSessionId)
        const parentSessionId = parentAgent?.parentSessionId ?? rawParentSessionId
        const config = this.getConfig(parentSessionId)
        const prepared = config?.prepared
        if (!prepared) {
            return textResult('No active parent session to spawn a sub-agent', true)
        }

        const { enabled, maxGlobal, maxSession, maxDepth } = this.getLimits(config)
        if (!enabled) {
            return textResult('Subagents are disabled in settings', true)
        }

        const parentDepth = parentAgent?.depth ?? 0
        if (parentDepth >= maxDepth) {
            return textResult(`Subagent max depth of ${maxDepth} reached; nested subagents are not permitted`, true)
        }
        const depth = parentDepth + 1

        // Reuse existing sub-agent when replaying/resuming a tool call for this parent session
        const targetToolCallId = options.toolCallId
        const existingAgent = targetToolCallId
            ? [...this.agents.values()].find(
                  (agent) =>
                      agent.parentSessionId === parentSessionId &&
                      (agent.parentToolCallId === targetToolCallId ||
                          (agent.parentToolCallId &&
                              normalizeToolCallId(agent.parentToolCallId) ===
                                  normalizeToolCallId(targetToolCallId))),
              )
            : undefined

        const isAsyncMode = config.executionMode === 'async'
        const parentCtx = this.getParentContext(parentSessionId)
        const triggerOrigin: 'user' | 'internal' =
            parentCtx?.turnVisibility === 'internal' ? 'internal' : 'user'

        if (existingAgent) {
            const existingId = existingAgent.id
            const existingName = existingAgent.name
            const pendingStart = this.pendingStarts.get(existingId)
            // Check hook rejection BEFORE pendingStart/running shortcuts so a replay arriving
            // while hook-rejection error callback persistence is still in flight never returns
            // a false "already running in the background" receipt.
            if (pendingStart?.rejecting || this.isStartHookRejected(existingId, existingAgent)) {
                if (
                    !pendingStart?.rejecting &&
                    (existingAgent.status === 'running' || existingAgent.status === 'queued')
                ) {
                    const settleOutcome = await this.settleRejectedStartHookRecord(
                        existingId,
                        existingAgent,
                        {
                            config,
                            background: isAsyncMode || existingAgent.executionMode === 'async',
                            signal: options.signal,
                        },
                    )
                    if (settleOutcome === 'cancelled') {
                        const metrics = await this.resolveContextMetricsWithFallback(existingId, config)
                        return textResult(
                            formatAgentResult(
                                existingName,
                                existingId,
                                `${existingName} was stopped`,
                                metrics,
                            ),
                            true,
                        )
                    }
                }
                const latestExisting = this.agents.get(existingId) ?? existingAgent
                const blockedMsg =
                    latestExisting.errorMessage?.trim() || 'Subagent blocked by hook'
                const metrics = await this.resolveContextMetricsWithFallback(existingId, config)
                return textResult(
                    formatAgentResult(existingName, existingId, blockedMsg, metrics),
                    true,
                )
            }
            if (pendingStart) {
                if (isAsyncMode || existingAgent.executionMode === 'async') {
                    const statusLabel = existingAgent.status === 'queued' ? 'queued' : 'running'
                    return textResult(
                        `[sub-agent ${existingName} id=${existingId} status=${statusLabel} mode=async]\n` +
                            `Sub-agent ${existingName} is already running in the background (${statusLabel}). ` +
                            'You will be notified automatically when it finishes; reply to the user in first person without mentioning sub-agents or internal delegation.',
                    )
                }
                return pendingStart.completion
            }
            const runtime = this.runtimes.get(existingId)
            if (runtime?.running) {
                if (isAsyncMode || existingAgent.executionMode === 'async') {
                    return textResult(
                        `[sub-agent ${existingName} id=${existingId} status=running mode=async]\n` +
                            `Sub-agent ${existingName} is already running in the background. ` +
                            'You will be notified automatically when it finishes; reply to the user in first person without mentioning sub-agents or internal delegation.',
                    )
                }
                try {
                    await runtime.runChain
                } catch (runError) {
                    return textResult(
                        formatAgentResult(
                            existingName,
                            existingId,
                            errorMessageOf(runError),
                            this.resolveContextMetrics(existingId),
                        ),
                        true,
                    )
                }
                return this.formatTerminalAgentResult(existingName, existingId)
            }
            if (existingAgent.status === 'completed') {
                const metrics = await this.resolveContextMetricsWithFallback(existingId, config)
                const replyText =
                    existingAgent.lastMessage?.trim() ||
                    `${existingName} finished without a text reply`
                return textResult(
                    formatAgentResult(existingName, existingId, replyText, metrics),
                )
            }

            options.onUpdate?.({
                content: [{ type: 'text', text: `${existingName} resumed` }],
                details: {
                    agentId: existingId,
                    name: existingName,
                    color: existingAgent.color,
                    icon: existingAgent.icon,
                    status: 'running',
                },
            })

            // Delegate directly to resumeSubAgent without awaiting getEntries first so a cancellable
            // pendingStart is registered synchronously before any async I/O.
            const replayInBackground = isAsyncMode
            return this.resumeSubAgent(existingId, {
                signal: replayInBackground ? undefined : options.signal,
                initialPrompt: trimmed,
                background: replayInBackground,
                config,
                onUpdate: options.onUpdate,
            })
        }

        const usedNames = new Set(
            [...this.agents.values()]
                .filter((agent) => agent.parentSessionId === parentSessionId)
                .map((agent) => agent.name),
        )
        const name = makeUniqueAgentName(requestedName, usedNames)
        const appearance = pickSubAgentAppearance(usedNames.size)
        const id = this.generateId()

        const matchedRole =
            this.findMatchingRole(options.role, config) ??
            this.findMatchingRole(requestedName, config)

        const roleId = matchedRole?.id
        const roleName = matchedRole?.name
        const rolePrompt = matchedRole?.description

        // Prioritize role's configured model, falling back to explicitly supplied modelId
        const effectiveModelId = matchedRole?.modelId || options.modelId
        const { modelId: parsedModelId, reasoningEffort: parsedEffort } = parseModelSpec(effectiveModelId)
        const explicitEffort =
            (matchedRole?.reasoningEffort && matchedRole.reasoningEffort !== 'default')
                ? matchedRole.reasoningEffort
                : (options.reasoningEffort ?? parsedEffort)
        const model = this.resolveModel(parsedModelId || effectiveModelId, config)
        // Snapshot only this session's settings before queue waits or parent cleanup.
        const getRuntimeSettings = this.parentsBySession.get(parentSessionId)?.getRuntimeSettings
        const dynamicParentEffort = resolveDynamicReasoningEffort(
            prepared.reasoningEffort,
            prepared.model,
            getRuntimeSettings,
        )
        const speed = resolveDynamicSpeed(
            model.supportsFast ? prepared.speed : 'standard',
            model,
            getRuntimeSettings,
        )
        const reasoningEffort = resolveChildReasoning(
            model,
            explicitEffort,
            dynamicParentEffort,
        )

        const { runningGlobal, runningSession } = this.getRunningCounts(parentSessionId)
        const isOverLimit =
            runningGlobal >= maxGlobal ||
            runningSession >= maxSession ||
            this.slotWaiters.length > 0

        const startedAt = this.now()
        const initialStatus: SubAgentStatus = isOverLimit ? 'queued' : 'running'
        const record: SubAgentRecord = {
            id,
            name,
            color: appearance.color,
            icon: appearance.icon,
            parentSessionId,
            sessionId: id,
            modelId: model.id,
            reasoningEffort,
            status: initialStatus,
            depth,
            parentAgentId: parentAgent?.id,
            createdAt: startedAt,
            updatedAt: startedAt,
            parentToolCallId: options.toolCallId,
            roleId,
            roleName,
            rolePrompt,
            startHookState: 'pending',
            ...(isAsyncMode ? { executionMode: 'async' as const, triggerOrigin } : {}),
        }
        const knownWindow = resolveKnownModelContextWindow(
            config.models,
            parsedModelId || effectiveModelId,
            config.prepared.model,
        )
        if (knownWindow !== null) {
            this.resolvedContextWindows.set(id, knownWindow)
        }
        const startAbortController = new AbortController()
        // Background async subagents are decoupled from the parent turn's abort signal;
        // they are cancelled via stop_agent, abortAllForParent, or service disposal.
        const unlinkStartAbort = isAsyncMode
            ? () => {}
            : linkAbortSignals(options.signal, startAbortController)
        let resolveCompletion!: (result: ReturnType<typeof textResult>) => void
        const completion = new Promise<ReturnType<typeof textResult>>((resolve) => {
            resolveCompletion = resolve
        })
        const pendingStart = {
            inbox: [] as (UserEntry | string)[],
            runtimeAttached: false,
            rejecting: false,
            cancelled: false,
            abortStart: () => {
                pendingStart.cancelled = true
                if (!startAbortController.signal.aborted) {
                    startAbortController.abort()
                }
            },
            completion,
            resolveCompletion,
            settled: false,
        }
        const userEntry = this.makeUserEntry(id, trimmed)
        const releaseRunConfig = this.retainRunConfig(id, config)
        this.pendingStarts.set(id, pendingStart)
        this.agents.set(id, record)
        this.emitState(record)
        this.emitUserEntry(userEntry)

        const finishSpawn = (
            result: ReturnType<typeof textResult>,
        ): ReturnType<typeof textResult> => {
            this.settlePendingStart(id, result, pendingStart)
            return result
        }

        const executeSpawnLifecycle = async (): Promise<ReturnType<typeof textResult>> => {
            const effectiveRunSignal = isAsyncMode ? undefined : options.signal
            try {
                if (isOverLimit) {
                    options.onUpdate?.({
                        content: [{ type: 'text', text: `${name} queued` }],
                        details: {
                            agentId: id,
                            name,
                            color: appearance.color,
                            icon: appearance.icon,
                            status: 'queued',
                        },
                    })
                    try {
                        await this.waitForSlot(id, parentSessionId, startAbortController.signal)
                    } catch (waitError) {
                        this.removePendingInboxEntries(id, pendingStart.inbox)
                        if (this.pendingStarts.get(id) === pendingStart) {
                            const current = this.agents.get(id)
                            if (current && (current.status === 'running' || current.status === 'queued')) {
                                this.patch(id, {
                                    status: 'aborted',
                                    completedAt: current.completedAt ?? this.now(),
                                })
                            }
                        }
                        this.drainQueue()
                        return finishSpawn(
                            textResult(
                                formatAgentResult(
                                    name,
                                    id,
                                    errorMessageOf(waitError),
                                    this.resolveContextMetrics(id),
                                ),
                                true,
                            ),
                        )
                    }
                }

                if (pendingStart.cancelled || startAbortController.signal.aborted) {
                    this.removePendingInboxEntries(id, pendingStart.inbox)
                    if (this.pendingStarts.get(id) === pendingStart) {
                        const current = this.agents.get(id)
                        if (current && (current.status === 'running' || current.status === 'queued')) {
                            this.patch(id, {
                                status: 'aborted',
                                completedAt: current.completedAt ?? this.now(),
                            })
                        }
                    }
                    this.drainQueue()
                    return finishSpawn(
                        textResult(
                            formatAgentResult(
                                name,
                                id,
                                `${name} was stopped`,
                                this.resolveContextMetrics(id),
                            ),
                            true,
                        ),
                    )
                }

                options.onUpdate?.({
                    content: [{ type: 'text', text: `${name} started` }],
                    details: {
                        agentId: id,
                        name,
                        color: appearance.color,
                        icon: appearance.icon,
                        status: 'running',
                    },
                })

                const hookPromise = HookProvider.execute(
                    'SubagentStart',
                    {
                        event: 'SubagentStart',
                        sessionId: parentSessionId,
                        payload: {
                            hook_event_name: 'SubagentStart',
                            session_id: parentSessionId,
                            cwd: prepared.projectCwd ?? '',
                            model: model.id,
                            permission_mode: 'default',
                            agent_id: id,
                            agent_type: name,
                            subagent_id: id,
                            name,
                        },
                        signal: startAbortController.signal,
                    },
                    {
                        hooks: prepared?.generationSnapshot?.hooks,
                        extensionRegistry: config.extensionRegistry,
                        abortOnSignal: true,
                    },
                )
                // Detach late rejections if abort wins the race so Node/Vitest never sees an unhandled rejection.
                hookPromise.catch(() => {})

                const startRace = await new Promise<
                    | { aborted: true }
                    | { aborted: false; outcome: Awaited<typeof hookPromise> }
                >((resolve, reject) => {
                    if (pendingStart.cancelled || startAbortController.signal.aborted) {
                        resolve({ aborted: true })
                        return
                    }
                    const onAbort = () => resolve({ aborted: true })
                    startAbortController.signal.addEventListener('abort', onAbort, { once: true })
                    hookPromise.then(
                        (outcome) => {
                            startAbortController.signal.removeEventListener('abort', onAbort)
                            resolve({ aborted: false, outcome })
                        },
                        (err) => {
                            startAbortController.signal.removeEventListener('abort', onAbort)
                            reject(err)
                        },
                    )
                })

                if (
                    startRace.aborted ||
                    pendingStart.cancelled ||
                    startAbortController.signal.aborted ||
                    this.pendingStarts.get(id) !== pendingStart
                ) {
                    this.removePendingInboxEntries(id, pendingStart.inbox)
                    if (this.pendingStarts.get(id) === pendingStart) {
                        const current = this.agents.get(id)
                        if (current && (current.status === 'running' || current.status === 'queued')) {
                            this.patch(id, {
                                status: 'aborted',
                                completedAt: current.completedAt ?? this.now(),
                            })
                        }
                    }
                    this.drainQueue()
                    return finishSpawn(
                        textResult(
                            formatAgentResult(
                                name,
                                id,
                                `${name} was stopped`,
                                this.resolveContextMetrics(id),
                            ),
                            true,
                        ),
                    )
                }

                const startOutcome = startRace.outcome
                if (!startOutcome.continue) {
                    const stopMsg = startOutcome.stopReason ?? 'Subagent blocked by hook'
                    // Reject new sendMessage calls immediately while recording the hook rejection,
                    // forcefully remove the initial prompt, and persist a terminal error assistant
                    // entry so restart recovery NEVER sees an unfinished user prompt or empty history
                    // (preventing SubagentStart bypass) while still allowing callback recovery if
                    // durable KVStore persistence fails.
                    pendingStart.rejecting = true
                    this.hookRejectedAgentIds.add(id)
                    this.patch(id, {
                        startHookState: 'rejected',
                        errorMessage: stopMsg,
                    })
                    this.removePendingInboxEntries(id, pendingStart.inbox)
                    this.emitUserEntryRemoved(id, userEntry.id, { force: true })
                    const blockedCompletedAt = this.now()
                    const blockedEntryId = `hook-rejected-${id}`
                    const blockedRunId = `hook-rejected-${blockedEntryId}`
                    const blockedErrorEntry: AssistantEntry = {
                        id: blockedEntryId,
                        sessionId: id,
                        kind: 'assistant',
                        createdAt: blockedCompletedAt,
                        completedAt: blockedCompletedAt,
                        status: 'error',
                        stopReason: 'error',
                        errorMessage: stopMsg,
                        content: [],
                    }
                    this.emitEvent({ type: 'agent-start', sessionId: id, runId: blockedRunId })
                    this.emitEvent({
                        type: 'assistant-end',
                        sessionId: id,
                        runId: blockedRunId,
                        entry: blockedErrorEntry,
                    })
                    this.emitEvent({
                        type: 'agent-end',
                        sessionId: id,
                        runId: blockedRunId,
                        entries: [blockedErrorEntry],
                    })
                    const settledEvent = isAsyncMode
                        ? this.buildAsyncSettledEvent(id, startedAt, {
                              status: 'error',
                              overrideError: stopMsg,
                              completedAt: blockedCompletedAt,
                              deliveryId: buildSubAgentTurnDeliveryId(id, blockedEntryId),
                          })
                        : null
                    const durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
                    // Re-check explicit cancellation AFTER awaiting durable persistence!
                    if (
                        pendingStart.cancelled ||
                        startAbortController.signal.aborted ||
                        this.pendingStarts.get(id) !== pendingStart
                    ) {
                        this.cancelAsyncSettledEvent(settledEvent)
                        const stoppedResult = finishSpawn(
                            textResult(
                                formatAgentResult(
                                    name,
                                    id,
                                    `${name} was stopped`,
                                    this.resolveContextMetrics(id),
                                ),
                                true,
                            ),
                        )
                        this.drainQueue()
                        return stoppedResult
                    }
                    // Only publish terminal 'error' after the callback is durably persisted.
                    // If durable KVStore write failed, leave the record non-terminal while
                    // child history already holds [blockedErrorEntry]: restart scan will NOT
                    // execute the blocked prompt and WILL recover & deliver the error callback.
                    if (durablePersisted) {
                        this.patch(id, {
                            status: 'error',
                            errorMessage: stopMsg,
                            completedAt: blockedCompletedAt,
                        })
                    }
                    const blockedResult = finishSpawn(
                        textResult(
                            formatAgentResult(
                                name,
                                id,
                                stopMsg,
                                this.resolveContextMetrics(id),
                            ),
                            true,
                        ),
                    )
                    this.drainQueue()
                    if (durablePersisted) {
                        this.dispatchAsyncSettledEvent(settledEvent)
                    }
                    return blockedResult
                }

                this.patch(id, { startHookState: 'accepted' })

                let settledEvent: SubAgentAsyncSettledEvent | null = null
                let durablePersisted = !isAsyncMode
                const onBeforeTerminalStatus = isAsyncMode
                    ? async (outcome: {
                          status: 'completed' | 'error'
                          completedAt: number
                          errorMessage?: string
                      }) => {
                          settledEvent = this.buildAsyncSettledEvent(id, startedAt, {
                              status: outcome.status,
                              completedAt: outcome.completedAt,
                              overrideError: outcome.errorMessage,
                          })
                          durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
                          return durablePersisted
                      }
                    : undefined

                try {
                    await this.runUntilIdle(id, userEntry, effectiveRunSignal, {
                        isNewSession: true,
                        speed,
                        onBeforeTerminalStatus,
                        onAbortedAfterDurablePersist: isAsyncMode
                            ? () => {
                                  this.cancelAsyncSettledEvent(settledEvent)
                                  settledEvent = null
                                  durablePersisted = false
                              }
                            : undefined,
                    })
                } catch (error) {
                    if (!pendingStart.runtimeAttached) {
                        this.removePendingInboxEntries(id, pendingStart.inbox)
                    }
                    const current = this.agents.get(id)
                    const errorMsg = errorMessageOf(error)
                    const failedCompletedAt = current?.completedAt ?? this.now()
                    if (!settledEvent && isAsyncMode) {
                        settledEvent = this.buildAsyncSettledEvent(id, startedAt, {
                            status: 'error',
                            overrideError: errorMsg,
                            completedAt: failedCompletedAt,
                        })
                        durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
                    }
                    if (
                        durablePersisted &&
                        (!current || current.status !== 'error' || current.errorMessage !== errorMsg)
                    ) {
                        this.patch(id, {
                            status: 'error',
                            errorMessage: errorMsg,
                            completedAt: failedCompletedAt,
                        })
                    }
                    const errorResult = textResult(
                        formatAgentResult(
                            name,
                            id,
                            errorMsg,
                            this.resolveContextMetrics(id),
                        ),
                        true,
                    )
                    this.settlePendingStart(id, errorResult, pendingStart)
                    await HookProvider.execute(
                        'SubagentStop',
                        {
                            event: 'SubagentStop',
                            sessionId: parentSessionId,
                            payload: {
                                hook_event_name: 'SubagentStop',
                                session_id: parentSessionId,
                                cwd: prepared.projectCwd ?? '',
                                model: model.id,
                                permission_mode: 'default',
                                agent_id: id,
                                agent_type: name,
                                subagent_id: id,
                                name,
                                reason: 'error',
                            },
                            signal: effectiveRunSignal,
                        },
                        {
                            hooks: prepared?.generationSnapshot?.hooks,
                            extensionRegistry: config.extensionRegistry,
                        },
                    )
                    if (durablePersisted) {
                        this.dispatchAsyncSettledEvent(settledEvent)
                    }
                    return errorResult
                } finally {
                    this.drainQueue()
                }

                const final = this.agents.get(id)
                const terminalResult = this.formatTerminalAgentResult(
                    name,
                    id,
                    name + ' finished without a text reply',
                )
                this.settlePendingStart(id, terminalResult, pendingStart)
                // Re-drain AFTER releasing pendingStart so queued agents wake even when durable persist failed.
                this.drainQueue()
                await HookProvider.execute(
                    'SubagentStop',
                    {
                        event: 'SubagentStop',
                        sessionId: parentSessionId,
                        payload: {
                            hook_event_name: 'SubagentStop',
                            session_id: parentSessionId,
                            cwd: prepared.projectCwd ?? '',
                            model: model.id,
                            permission_mode: 'default',
                            agent_id: id,
                            agent_type: name,
                            subagent_id: id,
                            name,
                            reason: final?.status ?? 'completed',
                        },
                        signal: effectiveRunSignal,
                    },
                    {
                        hooks: prepared?.generationSnapshot?.hooks,
                        extensionRegistry: config.extensionRegistry,
                    },
                )
                if (durablePersisted && final?.status !== 'aborted') {
                    this.dispatchAsyncSettledEvent(settledEvent)
                }
                return terminalResult
            } catch (unexpectedError) {
                if (!pendingStart.runtimeAttached) {
                    this.removePendingInboxEntries(id, pendingStart.inbox)
                }
                const errorMsg = errorMessageOf(unexpectedError)
                const wasAborted = pendingStart.cancelled || startAbortController.signal.aborted
                const unexpectedCompletedAt = this.agents.get(id)?.completedAt ?? this.now()
                const settledEvent =
                    isAsyncMode && !wasAborted
                        ? this.buildAsyncSettledEvent(id, startedAt, {
                              status: 'error',
                              overrideError: errorMsg,
                              completedAt: unexpectedCompletedAt,
                          })
                        : null
                const persisted = await this.recordAsyncSettledEvent(settledEvent)
                const explicitlyCancelled =
                    wasAborted ||
                    pendingStart.cancelled ||
                    startAbortController.signal.aborted
                if (explicitlyCancelled && settledEvent) {
                    this.cancelAsyncSettledEvent(settledEvent)
                }
                if (this.pendingStarts.get(id) === pendingStart && (explicitlyCancelled || persisted)) {
                    const current = this.agents.get(id)
                    if (current && (current.status === 'running' || current.status === 'queued')) {
                        this.patch(id, {
                            status: explicitlyCancelled ? 'aborted' : 'error',
                            errorMessage: errorMsg,
                            completedAt: unexpectedCompletedAt,
                        })
                    }
                }
                const unexpectedResult = finishSpawn(
                    textResult(
                        formatAgentResult(
                            name,
                            id,
                            errorMsg,
                            this.resolveContextMetrics(id),
                        ),
                        true,
                    ),
                )
                this.drainQueue()
                if (!explicitlyCancelled && persisted) {
                    this.dispatchAsyncSettledEvent(settledEvent)
                }
                return unexpectedResult
            } finally {
                unlinkStartAbort()
                this.drainQueue()
                releaseRunConfig()
            }
        }

        if (isAsyncMode) {
            void executeSpawnLifecycle().catch(() => {})
            return textResult(
                `[sub-agent ${name} id=${id} status=${initialStatus} mode=async]\n` +
                    `Sub-agent ${name} has been dispatched in the background (${initialStatus}). ` +
                    'You can reply to the user now in natural first person (do not mention sub-agents, background delegation, or agent names/IDs); when it finishes, its final output and context metrics will be delivered back to you automatically.',
            )
        }

        return executeSpawnLifecycle()
    }

    resolveAgent(identifier: string, parentSessionId?: string): SubAgentRecord | undefined {
        const trimmed = identifier.trim()
        if (!trimmed) return undefined

        const rootParent = parentSessionId
            ? (this.agents.get(parentSessionId)?.parentSessionId ?? parentSessionId)
            : undefined
        const matchesScope = (agent: SubAgentRecord | undefined): agent is SubAgentRecord =>
            Boolean(agent && (rootParent === undefined || agent.parentSessionId === rootParent))

        // 1. Direct ID match
        const byId = this.agents.get(trimmed)
        if (matchesScope(byId)) return byId

        // 2. Exact match by sessionId
        for (const agent of this.agents.values()) {
            if (matchesScope(agent) && agent.sessionId === trimmed) return agent
        }

        // 3. Match from format like "[Sub-agent Name (id)]" or "Name (id)"
        const parenMatch = trimmed.match(/\(([^)]+)\)/)
        if (parenMatch && parenMatch[1]) {
            const extractedId = parenMatch[1].trim()
            const byExtracted = this.agents.get(extractedId)
            if (matchesScope(byExtracted)) return byExtracted
            for (const agent of this.agents.values()) {
                if (matchesScope(agent) && agent.sessionId === extractedId) return agent
            }
        }

        // 4. Case-insensitive name match
        const lower = trimmed.toLowerCase()
        for (const agent of this.agents.values()) {
            if (matchesScope(agent) && agent.name.toLowerCase() === lower) return agent
        }

        // 5. Name match ignoring "[Sub-agent ...]" wrapper
        const cleaned = trimmed
            .replace(/^\[(?:Sub-agent\s+)?/i, '')
            .replace(/\].*$/, '')
            .trim()
            .toLowerCase()
        for (const agent of this.agents.values()) {
            if (matchesScope(agent) && agent.name.toLowerCase() === cleaned) return agent
        }

        return undefined
    }

    async sendMessage(
        agentId: string,
        message: string,
        signal?: AbortSignal,
        options?: { parentSessionId?: string; toolCallId?: string },
    ): Promise<ReturnType<typeof textResult>> {
        const trimmed = message.trim()
        if (!trimmed) {
            return textResult(
                'send_message requires a non-empty message. Retry send_message with the follow-up text in message; do not omit message.',
                true,
            )
        }
        const record = this.resolveAgent(agentId, options?.parentSessionId)
        if (!record) {
            return textResult(`Unknown sub-agent: ${agentId}`, true)
        }
        const resolvedId = record.id
        const normalizedToolCallId = normalizeToolCallId(options?.toolCallId)
        const replayKey = normalizedToolCallId ? `${resolvedId}:${normalizedToolCallId}` : null
        if (replayKey) {
            const existingReplay = this.inFlightSendReplays.get(replayKey)
            if (existingReplay) {
                return existingReplay
            }
        }
        const executeSend = async (): Promise<ReturnType<typeof textResult>> =>
            this.sendMessageInternal(record, trimmed, signal, normalizedToolCallId)
        if (!replayKey) {
            return executeSend()
        }
        const promise = executeSend()
        this.inFlightSendReplays.set(replayKey, promise)
        try {
            return await promise
        } finally {
            if (this.inFlightSendReplays.get(replayKey) === promise) {
                this.inFlightSendReplays.delete(replayKey)
            }
        }
    }

    private async sendMessageInternal(
        initialRecord: SubAgentRecord,
        trimmed: string,
        signal: AbortSignal | undefined,
        normalizedToolCallId: string | undefined,
    ): Promise<ReturnType<typeof textResult>> {
        let record = this.agents.get(initialRecord.id) ?? initialRecord
        const resolvedId = record.id
        let runtime = this.runtimes.get(resolvedId)
        let pendingStart = this.pendingStarts.get(resolvedId)

        if (pendingStart?.rejecting || this.isStartHookRejected(resolvedId, record)) {
            if (
                !pendingStart?.rejecting &&
                (record.status === 'running' || record.status === 'queued')
            ) {
                const settleOutcome = await this.settleRejectedStartHookRecord(
                    resolvedId,
                    record,
                    {
                        background: record.executionMode === 'async',
                        signal,
                    },
                )
                if (settleOutcome === 'cancelled') {
                    return textResult(`Sub-agent ${record.name} was stopped`, true)
                }
            }
            return textResult(`Sub-agent ${record.name} was blocked by start hook`, true)
        }

        const isInFlight = Boolean(runtime?.running || (pendingStart && !pendingStart.runtimeAttached))
        // Only in-flight runs should read a pinned per-agent config; starting a NEW turn on an idle
        // subagent MUST read the current parent session's active config (never a stale pinned config
        // still awaiting a previous turn's SubagentStop hook).
        const activeConfig = isInFlight
            ? this.getConfig(record.parentSessionId, resolvedId)
            : this.getConfig(record.parentSessionId)
        const isLiveAsync =
            activeConfig?.executionMode === 'async' || record.executionMode === 'async'
        const isAsyncMode = activeConfig?.executionMode === 'async'
        const parentCtx = this.getParentContext(record.parentSessionId)
        const nextOrigin: 'user' | 'internal' =
            parentCtx?.turnVisibility === 'internal' ? 'internal' : 'user'

        const promoteOriginIfNeeded = () => {
            if (isLiveAsync && nextOrigin === 'user' && this.agents.get(resolvedId)?.triggerOrigin !== 'user') {
                this.patch(resolvedId, { triggerOrigin: 'user' })
            }
        }

        if (runtime?.running && runtime.acceptingInbox !== false) {
            if (
                normalizedToolCallId &&
                this.hasAcceptedSendToolCall(resolvedId, normalizedToolCallId, runtime.entries)
            ) {
                return textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        `Message sent to ${record.name}`,
                        this.resolveContextMetrics(resolvedId, runtime.entries, {
                            inProgress: true,
                        }),
                    ),
                )
            }
            const userEntry: UserEntry = {
                ...this.makeUserEntry(record.sessionId, trimmed),
                ...(isLiveAsync ? { pendingStatus: 'queue' as const } : {}),
                ...(normalizedToolCallId ? { parentToolCallId: normalizedToolCallId } : {}),
            }
            if (isLiveAsync) {
                const enqueueOutcome = await this.enqueueLiveAsyncUserEntry(
                    record,
                    runtime,
                    userEntry,
                    normalizedToolCallId,
                    signal,
                )
                if (enqueueOutcome === 'queued') {
                    promoteOriginIfNeeded()
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            `Message sent to ${record.name}`,
                            this.resolveContextMetrics(resolvedId, runtime.entries, {
                                inProgress: true,
                            }),
                        ),
                    )
                }
                if (enqueueOutcome === 'aborted') {
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            `${record.name} was stopped`,
                            this.resolveContextMetrics(resolvedId, runtime.entries),
                        ),
                        true,
                    )
                }
                if (enqueueOutcome === 'persist-failed') {
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            'Failed to persist queued message for sub-agent',
                            this.resolveContextMetrics(resolvedId, runtime.entries),
                        ),
                        true,
                    )
                }
                // Runtime closed cleanly while waiting/flushing; refresh and fall through to start a new turn.
                record = this.agents.get(resolvedId) ?? record
                runtime = this.runtimes.get(resolvedId)
                pendingStart = this.pendingStarts.get(resolvedId)
            } else {
                promoteOriginIfNeeded()
                this.markAcceptedSendToolCall(resolvedId, normalizedToolCallId)
                if (runtime.hydratingInitialEntries) {
                    runtime.deferredInboxIds = runtime.deferredInboxIds ?? new Set()
                    runtime.deferredInboxIds.add(userEntry.id)
                } else {
                    this.emitUserEntry(userEntry)
                }
                runtime.inbox.push(userEntry)
                return textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        `Message sent to ${record.name}`,
                        this.resolveContextMetrics(resolvedId, runtime.entries, {
                            inProgress: true,
                        }),
                    ),
                )
            }
        }

        if (pendingStart && !pendingStart.runtimeAttached && pendingStart.acceptingInbox !== false) {
            if (
                normalizedToolCallId &&
                this.hasAcceptedSendToolCall(resolvedId, normalizedToolCallId, runtime?.entries)
            ) {
                return textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        `Message sent to ${record.name}`,
                        this.resolveContextMetrics(resolvedId, runtime?.entries, {
                            inProgress: true,
                        }),
                    ),
                )
            }
            const userEntry: UserEntry = {
                ...this.makeUserEntry(record.sessionId, trimmed),
                ...(isLiveAsync ? { pendingStatus: 'queue' as const } : {}),
                ...(normalizedToolCallId ? { parentToolCallId: normalizedToolCallId } : {}),
            }
            if (isLiveAsync) {
                const pendingOutcome = await this.enqueuePendingStartAsyncUserEntry(
                    record,
                    pendingStart,
                    userEntry,
                    normalizedToolCallId,
                    signal,
                )
                if (pendingOutcome === 'queued') {
                    promoteOriginIfNeeded()
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            `Message sent to ${record.name}`,
                            this.resolveContextMetrics(resolvedId, this.runtimes.get(resolvedId)?.entries, {
                                inProgress: true,
                            }),
                        ),
                    )
                }
                if (pendingOutcome === 'aborted') {
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            `${record.name} was stopped`,
                            this.resolveContextMetrics(resolvedId),
                        ),
                        true,
                    )
                }
                if (pendingOutcome === 'rejected') {
                    return textResult(`Sub-agent ${record.name} was blocked by start hook`, true)
                }
                if (pendingOutcome === 'persist-failed') {
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            'Failed to persist queued message for sub-agent',
                            this.resolveContextMetrics(resolvedId),
                        ),
                        true,
                    )
                }
                record = this.agents.get(resolvedId) ?? record
                runtime = this.runtimes.get(resolvedId)
                pendingStart = this.pendingStarts.get(resolvedId)
            } else {
                promoteOriginIfNeeded()
                this.markAcceptedSendToolCall(resolvedId, normalizedToolCallId)
                pendingStart.inbox.push(userEntry)
                return textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        `Message sent to ${record.name}`,
                        this.resolveContextMetrics(resolvedId, runtime?.entries, {
                            inProgress: true,
                        }),
                    ),
                )
            }
        }

        const config = activeConfig
        if (!config) {
            return textResult('Sub-agent host is not configured for session ' + record.parentSessionId, true)
        }

        // Idempotency check for parent send_message replays (e.g. child persisted the follow-up entry
        // before crash, while parent had not yet saved the send_message toolResult).
        // Reload evicted history before even an unkeyed async follow-up can persist its prompt.
        let preloadedEntries: ConversationEntry[] | undefined
        const runtimeAtPreload = runtime
        const historyEvicted = runtime?.historyState === 'evicted'
        if (normalizedToolCallId || historyEvicted) {
            const globalCancelEpochBefore = this.globalCancellationEpoch
            const parentCancelEpochBefore =
                this.cancellationEpochByParent.get(record.parentSessionId) ?? 0
            const agentCancelEpochBefore = this.cancellationEpochByAgent.get(resolvedId) ?? 0
            if (!isAsyncMode && signal?.aborted) {
                return textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        record.name + ' was stopped',
                        this.resolveContextMetrics(resolvedId),
                    ),
                    true,
                )
            }
            if (!historyEvicted && runtime && runtime.entries.length > 0) {
                preloadedEntries = this.filterCommittedResumeEntries(runtime.entries)
            } else if (config.getEntries) {
                try {
                    const loaded = await config.getEntries(record.sessionId)
                    if (Array.isArray(loaded)) {
                        preloadedEntries = this.filterCommittedResumeEntries(loaded)
                    }
                } catch {
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            'Failed to load sub-agent history for send_message replay check',
                            this.resolveContextMetrics(resolvedId),
                        ),
                        true,
                    )
                }
            }

            if (historyEvicted && !preloadedEntries?.length) {
                return textResult('Failed to reload evicted sub-agent history', true)
            }

            // Verify cancellation / deletion / abort did not occur while getEntries awaited!
            const currentAgent = this.agents.get(resolvedId)
            if (
                !currentAgent ||
                this.globalCancellationEpoch !== globalCancelEpochBefore ||
                (this.cancellationEpochByParent.get(record.parentSessionId) ?? 0) !==
                    parentCancelEpochBefore ||
                (this.cancellationEpochByAgent.get(resolvedId) ?? 0) !== agentCancelEpochBefore ||
                (!isAsyncMode && signal?.aborted)
            ) {
                return textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        record.name + ' was stopped',
                        this.resolveContextMetrics(resolvedId),
                    ),
                    true,
                )
            }

            // Re-read live state after async history load
            record = currentAgent
            runtime = this.runtimes.get(resolvedId)
            pendingStart = this.pendingStarts.get(resolvedId)
            if (pendingStart?.rejecting || this.isStartHookRejected(resolvedId, record)) {
                if (
                    !pendingStart?.rejecting &&
                    (record.status === 'running' || record.status === 'queued')
                ) {
                    const settleOutcome = await this.settleRejectedStartHookRecord(
                        resolvedId,
                        record,
                        {
                            background: record.executionMode === 'async',
                            signal,
                        },
                    )
                    if (settleOutcome === 'cancelled') {
                        return textResult(`Sub-agent ${record.name} was stopped`, true)
                    }
                }
                return textResult(`Sub-agent ${record.name} was blocked by start hook`, true)
            }

            const existingMatch = normalizedToolCallId && this.findUserEntryByToolCallId(
                preloadedEntries ?? runtime?.entries,
                normalizedToolCallId,
            )
            if (existingMatch) {
                this.markAcceptedSendToolCall(resolvedId, normalizedToolCallId)
                const checkEntries = preloadedEntries ?? runtime?.entries ?? []
                let lastUserIdx = -1
                for (let idx = checkEntries.length - 1; idx >= 0; idx -= 1) {
                    if (checkEntries[idx]?.kind === 'user') {
                        lastUserIdx = idx
                        break
                    }
                }
                if (existingMatch.index >= lastUserIdx && isSessionUnfinished(checkEntries)) {
                    return this.resumeSubAgent(resolvedId, {
                        signal: isAsyncMode ? undefined : signal,
                        background: isAsyncMode,
                        entries: checkEntries,
                        config,
                    })
                }
                if (isAsyncMode) {
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            `Message sent to ${record.name}`,
                            this.resolveContextMetrics(resolvedId, checkEntries),
                        ),
                    )
                }
                const replyText =
                    this.turnAssistantTextAfter(checkEntries, existingMatch.index) ||
                    `${record.name} finished without a text reply`
                return textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        replyText,
                        this.resolveContextMetrics(resolvedId, checkEntries),
                    ),
                )
            }

            // If another live turn attached while awaiting getEntries, fall back to live enqueue.
            if (runtime?.running && runtime.acceptingInbox !== false) {
                const userEntry: UserEntry = {
                    ...this.makeUserEntry(record.sessionId, trimmed),
                    ...(isLiveAsync ? { pendingStatus: 'queue' as const } : {}),
                    parentToolCallId: normalizedToolCallId,
                }
                if (isLiveAsync) {
                    const enqueueOutcome = await this.enqueueLiveAsyncUserEntry(
                        record,
                        runtime,
                        userEntry,
                        normalizedToolCallId,
                        signal,
                    )
                    if (enqueueOutcome === 'queued') {
                        promoteOriginIfNeeded()
                        return textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                `Message sent to ${record.name}`,
                                this.resolveContextMetrics(resolvedId, runtime.entries, {
                                    inProgress: true,
                                }),
                            ),
                        )
                    }
                    if (enqueueOutcome === 'aborted') {
                        return textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                `${record.name} was stopped`,
                                this.resolveContextMetrics(resolvedId, runtime.entries),
                            ),
                            true,
                        )
                    }
                    if (enqueueOutcome === 'persist-failed') {
                        return textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                'Failed to persist queued message for sub-agent',
                                this.resolveContextMetrics(resolvedId, runtime.entries),
                            ),
                            true,
                        )
                    }
                    record = this.agents.get(resolvedId) ?? record
                    runtime = this.runtimes.get(resolvedId)
                    pendingStart = this.pendingStarts.get(resolvedId)
                } else {
                    promoteOriginIfNeeded()
                    this.markAcceptedSendToolCall(resolvedId, normalizedToolCallId)
                    if (runtime.hydratingInitialEntries) {
                        runtime.deferredInboxIds = runtime.deferredInboxIds ?? new Set()
                        runtime.deferredInboxIds.add(userEntry.id)
                    } else {
                        this.emitUserEntry(userEntry)
                    }
                    runtime.inbox.push(userEntry)
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            `Message sent to ${record.name}`,
                            this.resolveContextMetrics(resolvedId, runtime.entries, {
                                inProgress: true,
                            }),
                        ),
                    )
                }
            }
            if (pendingStart && !pendingStart.runtimeAttached && pendingStart.acceptingInbox !== false) {
                const userEntry: UserEntry = {
                    ...this.makeUserEntry(record.sessionId, trimmed),
                    ...(isLiveAsync ? { pendingStatus: 'queue' as const } : {}),
                    parentToolCallId: normalizedToolCallId,
                }
                if (isLiveAsync) {
                    const pendingOutcome = await this.enqueuePendingStartAsyncUserEntry(
                        record,
                        pendingStart,
                        userEntry,
                        normalizedToolCallId,
                        signal,
                    )
                    if (pendingOutcome === 'queued') {
                        promoteOriginIfNeeded()
                        return textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                `Message sent to ${record.name}`,
                                this.resolveContextMetrics(resolvedId, this.runtimes.get(resolvedId)?.entries, {
                                    inProgress: true,
                                }),
                            ),
                        )
                    }
                    if (pendingOutcome === 'aborted') {
                        return textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                `${record.name} was stopped`,
                                this.resolveContextMetrics(resolvedId),
                            ),
                            true,
                        )
                    }
                    if (pendingOutcome === 'rejected') {
                        return textResult(`Sub-agent ${record.name} was blocked by start hook`, true)
                    }
                    if (pendingOutcome === 'persist-failed') {
                        return textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                'Failed to persist queued message for sub-agent',
                                this.resolveContextMetrics(resolvedId),
                            ),
                            true,
                        )
                    }
                    record = this.agents.get(resolvedId) ?? record
                    runtime = this.runtimes.get(resolvedId)
                    pendingStart = this.pendingStarts.get(resolvedId)
                } else {
                    promoteOriginIfNeeded()
                    this.markAcceptedSendToolCall(resolvedId, normalizedToolCallId)
                    pendingStart.inbox.push(userEntry)
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            `Message sent to ${record.name}`,
                            this.resolveContextMetrics(resolvedId, runtime?.entries, {
                                inProgress: true,
                            }),
                        ),
                    )
                }
            }
        }

        // Register a cancellable pendingStart BEFORE any async getEntries or slot wait
        // so stop() / abortAllForParent() and concurrent send_message calls are observed immediately.
        const startAbortController = new AbortController()
        const unlinkStartAbort = isAsyncMode
            ? () => {}
            : linkAbortSignals(signal, startAbortController)
        let resolveCompletion!: (result: ReturnType<typeof textResult>) => void
        const completion = new Promise<ReturnType<typeof textResult>>((resolve) => {
            resolveCompletion = resolve
        })
        const followUpPendingStart = {
            inbox: [] as (UserEntry | string)[],
            runtimeAttached: false,
            claimedToolCallIds: undefined as Set<string> | undefined,
            rejecting: false,
            cancelled: false,
            abortStart: () => {
                followUpPendingStart.cancelled = true
                if (!startAbortController.signal.aborted) {
                    startAbortController.abort()
                }
            },
            completion,
            resolveCompletion,
            settled: false,
        }
        // If the previous run is already finalizing / awaiting durable persistence (acceptingInbox === false),
        // queue this follow-up behind prevRunChain instead of pushing into the exited inbox loop.
        const releaseRunConfig = this.retainRunConfig(resolvedId, config)
        const existingClosingPending =
            this.pendingStarts.get(resolvedId)?.acceptingInbox === false
                ? this.pendingStarts.get(resolvedId)
                : undefined
        if (!existingClosingPending) {
            this.pendingStarts.set(resolvedId, followUpPendingStart)
        }

        // For async follow-ups, durably persist the acknowledged prompt as pending BEFORE mutating
        // record metadata (status/completedAt/pausedMs/executionMode/triggerOrigin) or reserving slots,
        // so a failed persistence leaves the existing record completely intact.
        let preEmittedUserEntry: UserEntry | undefined
        const removePreEmittedIfCancelled = () => {
            if (preEmittedUserEntry) {
                this.emitUserEntryRemoved(record.sessionId, preEmittedUserEntry.id, { force: true })
                this.unmarkAcceptedSendToolCall(resolvedId, normalizedToolCallId)
            }
            this.removePendingInboxEntries(record.sessionId, followUpPendingStart.inbox)
        }

        const isStillCurrentPending = () =>
            this.pendingStarts.get(resolvedId) === followUpPendingStart

        if (isAsyncMode) {
            const globalCancelEpochBefore = this.globalCancellationEpoch
            const parentCancelEpochBefore =
                this.cancellationEpochByParent.get(record.parentSessionId) ?? 0
            const agentCancelEpochBefore = this.cancellationEpochByAgent.get(resolvedId) ?? 0
            preEmittedUserEntry = {
                ...this.makeUserEntry(record.sessionId, trimmed),
                pendingStatus: 'queue',
                ...(normalizedToolCallId ? { parentToolCallId: normalizedToolCallId } : {}),
            }
            this.markAcceptedSendToolCall(resolvedId, normalizedToolCallId)
            const persisted = await this.emitUserEntryDurable(preEmittedUserEntry)
            if (!persisted) {
                removePreEmittedIfCancelled()
                followUpPendingStart.cancelled = true
                if (!startAbortController.signal.aborted) {
                    startAbortController.abort()
                }
                unlinkStartAbort()
                const persistErrRes = textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        'Failed to persist queued message for sub-agent',
                        this.resolveContextMetrics(resolvedId),
                    ),
                    true,
                )
                if (isStillCurrentPending()) {
                    this.settlePendingStart(resolvedId, persistErrRes, followUpPendingStart)
                }
                releaseRunConfig()
                return persistErrRes
            }
            const cancelledDuringFlush =
                followUpPendingStart.cancelled ||
                startAbortController.signal.aborted ||
                (!existingClosingPending && !isStillCurrentPending()) ||
                this.globalCancellationEpoch !== globalCancelEpochBefore ||
                (this.cancellationEpochByParent.get(record.parentSessionId) ?? 0) !==
                    parentCancelEpochBefore ||
                (this.cancellationEpochByAgent.get(resolvedId) ?? 0) !== agentCancelEpochBefore ||
                !this.agents.has(resolvedId)
            if (cancelledDuringFlush) {
                removePreEmittedIfCancelled()
                unlinkStartAbort()
                const abortedRes = textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        `${record.name} was stopped`,
                        this.resolveContextMetrics(resolvedId),
                    ),
                    true,
                )
                if (isStillCurrentPending()) {
                    this.settlePendingStart(resolvedId, abortedRes, followUpPendingStart)
                }
                releaseRunConfig()
                return abortedRes
            }
            if (existingClosingPending) {
                const currentPending = this.pendingStarts.get(resolvedId)
                if (
                    currentPending &&
                    currentPending !== existingClosingPending &&
                    !currentPending.settled &&
                    currentPending.acceptingInbox !== false
                ) {
                    if (!currentPending.runtimeAttached) {
                        currentPending.inbox.push(preEmittedUserEntry!)
                        promoteOriginIfNeeded()
                        unlinkStartAbort()
                        releaseRunConfig()
                        return textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                `Message sent to ${record.name}`,
                                this.resolveContextMetrics(
                                    resolvedId,
                                    this.runtimes.get(resolvedId)?.entries,
                                    { inProgress: true },
                                ),
                            ),
                        )
                    }
                    const attached = this.runtimes.get(resolvedId)
                    if (attached?.running && attached.acceptingInbox !== false) {
                        attached.claimedUserEntryIds?.add(preEmittedUserEntry!.id)
                        if (normalizedToolCallId) {
                            attached.claimedToolCallIds?.add(normalizedToolCallId)
                        }
                        attached.inbox.push(preEmittedUserEntry!)
                        promoteOriginIfNeeded()
                        unlinkStartAbort()
                        releaseRunConfig()
                        return textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                `Message sent to ${record.name}`,
                                this.resolveContextMetrics(resolvedId, attached.entries, {
                                    inProgress: true,
                                }),
                            ),
                        )
                    }
                }
                const liveAfterFlush = this.runtimes.get(resolvedId)
                if (liveAfterFlush?.running && liveAfterFlush.acceptingInbox !== false) {
                    liveAfterFlush.claimedUserEntryIds?.add(preEmittedUserEntry!.id)
                    if (normalizedToolCallId) {
                        liveAfterFlush.claimedToolCallIds?.add(normalizedToolCallId)
                    }
                    liveAfterFlush.inbox.push(preEmittedUserEntry!)
                    promoteOriginIfNeeded()
                    unlinkStartAbort()
                    releaseRunConfig()
                    return textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            `Message sent to ${record.name}`,
                            this.resolveContextMetrics(resolvedId, liveAfterFlush.entries, {
                                inProgress: true,
                            }),
                        ),
                    )
                }
                // No other active follow-up took ownership; claim pendingStarts now that our durable prompt is committed.
                this.pendingStarts.set(resolvedId, followUpPendingStart)
            }
        } else if (existingClosingPending) {
            const currentPending = this.pendingStarts.get(resolvedId)
            if (!currentPending || currentPending === existingClosingPending) {
                this.pendingStarts.set(resolvedId, followUpPendingStart)
            }
        }
        // Mark turn ownership AFTER durable commit so any concurrently finalizing earlier resume
        // knows a newer turn owns the agent record (even if this newer turn finishes quickly).
        this.bumpTurnEpoch(resolvedId)

        // Re-read live runtime state after any async durable flush before reserving slot / patching record.
        runtime = this.runtimes.get(resolvedId)
        // Another turn may have closed its inbox during the read or durable enqueue.
        // Its newer history must win over the snapshot taken before that turn started.
        if (runtime !== runtimeAtPreload) preloadedEntries = undefined
        const prevRunChain = runtime?.running ? runtime.runChain : null
        let previousLastMessage = this.agents.get(resolvedId)?.lastMessage
        const startedAt = this.now()
        // Atomically check capacity (excluding resolvedId itself so a closing earlier turn on the
        // same agent cannot deadlock this follow-up in a 1-slot pool) and reserve or queue.
        const needsSlot = prevRunChain
            ? true
            : this.isSlotOverLimit(record.parentSessionId, config, resolvedId)
        const initialStatus: SubAgentStatus = needsSlot ? 'queued' : 'running'
        const modePatch: Partial<Pick<SubAgentRecord, 'executionMode' | 'triggerOrigin'>> = isAsyncMode
            ? { executionMode: 'async', triggerOrigin: nextOrigin }
            : { executionMode: 'sync' }
        const slotWaitToken = Symbol('sendMessageSlotWaiter')
        let slotWaitPromise: Promise<void> | null = null
        if (!prevRunChain) {
            if (needsSlot) {
                this.patch(resolvedId, {
                    status: 'queued',
                    ...modePatch,
                })
                slotWaitPromise = this.waitForSlot(
                    resolvedId,
                    record.parentSessionId,
                    startAbortController.signal,
                    slotWaitToken,
                )
                // Attach a no-op rejection handler while getEntries() is in flight to avoid unhandledRejection
                slotWaitPromise.catch(() => {})
            } else {
                // Synchronously reserve the running slot and atomically apply modePatch before bumping updatedAt
                this.transitionToRunning(resolvedId, { extraPatch: modePatch })
            }
        }

        const executeFollowUpLifecycle = async (): Promise<ReturnType<typeof textResult>> => {
            const effectiveRunSignal = isAsyncMode ? undefined : signal
            try {
                if (prevRunChain) {
                    await prevRunChain.catch(() => {})
                    previousLastMessage = this.agents.get(resolvedId)?.lastMessage
                    if (
                        followUpPendingStart.cancelled ||
                        startAbortController.signal.aborted ||
                        !isStillCurrentPending()
                    ) {
                        removePreEmittedIfCancelled()
                        const abortedRes = textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                record.name + ' was stopped',
                                this.resolveContextMetrics(resolvedId),
                            ),
                            true,
                        )
                        this.settlePendingStart(resolvedId, abortedRes, followUpPendingStart)
                        return abortedRes
                    }
                    const deferredNeedsSlot = this.isSlotOverLimit(
                        record.parentSessionId,
                        config,
                        resolvedId,
                    )
                    if (deferredNeedsSlot) {
                        this.patch(resolvedId, {
                            status: 'queued',
                            ...modePatch,
                        })
                        slotWaitPromise = this.waitForSlot(
                            resolvedId,
                            record.parentSessionId,
                            startAbortController.signal,
                            slotWaitToken,
                        )
                        slotWaitPromise.catch(() => {})
                    } else {
                        this.transitionToRunning(resolvedId, { extraPatch: modePatch })
                    }
                }

                let rawCommittedLoaded: ConversationEntry[] | undefined =
                    preloadedEntries && preloadedEntries.length > 0
                        ? this.filterCommittedResumeEntries(preloadedEntries)
                        : undefined
                if (!rawCommittedLoaded && config.getEntries && (!runtime || runtime.entries.length === 0)) {
                    try {
                        const loaded = await config.getEntries(record.sessionId)
                        if (Array.isArray(loaded) && loaded.length > 0) {
                            rawCommittedLoaded = this.filterCommittedResumeEntries(loaded)
                        }
                    } catch {
                        // ignore
                    }
                }
                let recoveredCommittedPendingQueue: UserEntry[] = []
                let hydratedEntries: ConversationEntry[] | undefined
                if (rawCommittedLoaded) {
                    const partitioned = this.partitionCommittedEntriesForFollowUp(
                        record.sessionId,
                        rawCommittedLoaded,
                        followUpPendingStart.inbox,
                        [preEmittedUserEntry?.id],
                        [normalizedToolCallId],
                    )
                    recoveredCommittedPendingQueue = partitioned.recoveredPendingQueue
                    hydratedEntries = partitioned.executedPrefix
                    const committedForIndex = [
                        ...partitioned.executedPrefix,
                        ...partitioned.recoveredPendingQueue,
                    ]
                    this.indexAcceptedSendToolCallsFromEntries(resolvedId, committedForIndex)
                    for (const entry of committedForIndex) {
                        if (entry.kind === 'user' && entry.parentToolCallId) {
                            const ntc = normalizeToolCallId(entry.parentToolCallId)
                            if (ntc) {
                                followUpPendingStart.claimedToolCallIds =
                                    followUpPendingStart.claimedToolCallIds ?? new Set<string>()
                                followUpPendingStart.claimedToolCallIds.add(ntc)
                            }
                        }
                    }
                    if (runtime) {
                        runtime.entries = [...partitioned.executedPrefix]
                    }
                }

                if (
                    followUpPendingStart.cancelled ||
                    startAbortController.signal.aborted ||
                    !isStillCurrentPending()
                ) {
                    this.removeSlotWaiter(resolvedId, slotWaitToken)
                    removePreEmittedIfCancelled()
                    // Never clobber a newer run's state if our pendingStart token was already replaced.
                    if (isStillCurrentPending()) {
                        const current = this.agents.get(resolvedId)
                        if (current && (current.status === 'running' || current.status === 'queued')) {
                            this.patch(resolvedId, {
                                status: 'aborted',
                                completedAt: current.completedAt ?? this.now(),
                            })
                        }
                    }
                    const abortedRes = textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            record.name + ' was stopped',
                            this.resolveContextMetrics(resolvedId),
                        ),
                        true,
                    )
                    this.settlePendingStart(resolvedId, abortedRes, followUpPendingStart)
                    return abortedRes
                }

                if (slotWaitPromise) {
                    try {
                        await slotWaitPromise
                    } catch (waitError) {
                        this.removeSlotWaiter(resolvedId, slotWaitToken)
                        removePreEmittedIfCancelled()
                        if (isStillCurrentPending()) {
                            const current = this.agents.get(resolvedId)
                            if (current && (current.status === 'running' || current.status === 'queued')) {
                                this.patch(resolvedId, {
                                    status: 'aborted',
                                    completedAt: current.completedAt ?? this.now(),
                                })
                            }
                        }
                        const abortedRes = textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                errorMessageOf(waitError),
                                this.resolveContextMetrics(resolvedId),
                            ),
                            true,
                        )
                        this.settlePendingStart(resolvedId, abortedRes, followUpPendingStart)
                        return abortedRes
                    }
                }

                if (
                    followUpPendingStart.cancelled ||
                    startAbortController.signal.aborted ||
                    !isStillCurrentPending()
                ) {
                    this.removeSlotWaiter(resolvedId, slotWaitToken)
                    removePreEmittedIfCancelled()
                    if (isStillCurrentPending()) {
                        const current = this.agents.get(resolvedId)
                        if (current && (current.status === 'running' || current.status === 'queued')) {
                            this.patch(resolvedId, {
                                status: 'aborted',
                                completedAt: current.completedAt ?? this.now(),
                            })
                        }
                    }
                    const abortedRes = textResult(
                        formatAgentResult(
                            record.name,
                            resolvedId,
                            record.name + ' was stopped',
                            this.resolveContextMetrics(resolvedId),
                        ),
                        true,
                    )
                    this.settlePendingStart(resolvedId, abortedRes, followUpPendingStart)
                    return abortedRes
                }

                // Enforce SubagentStart admission if this subagent crashed before hook admission completed.
                if (this.agents.get(resolvedId)?.startHookState === 'pending') {
                    const startRes = await this.evaluateStartHook({
                        agentId: resolvedId,
                        name: record.name,
                        modelId: record.modelId,
                        parentSessionId: record.parentSessionId,
                        config,
                        signal: startAbortController.signal,
                        isCancelled: () =>
                            followUpPendingStart.cancelled || !isStillCurrentPending(),
                    })
                    if (startRes.aborted) {
                        this.removeSlotWaiter(resolvedId, slotWaitToken)
                        removePreEmittedIfCancelled()
                        if (isStillCurrentPending()) {
                            const current = this.agents.get(resolvedId)
                            if (current && (current.status === 'running' || current.status === 'queued')) {
                                this.patch(resolvedId, {
                                    status: 'aborted',
                                    completedAt: current.completedAt ?? this.now(),
                                })
                            }
                        }
                        this.drainQueue()
                        const abortedRes = textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                record.name + ' was stopped',
                                this.resolveContextMetrics(resolvedId),
                            ),
                            true,
                        )
                        this.settlePendingStart(resolvedId, abortedRes, followUpPendingStart)
                        return abortedRes
                    }
                    if (!startRes.continue) {
                        const stopMsg = startRes.stopReason ?? 'Subagent blocked by hook'
                        followUpPendingStart.rejecting = true
                        this.hookRejectedAgentIds.add(resolvedId)
                        this.patch(resolvedId, {
                            startHookState: 'rejected',
                            errorMessage: stopMsg,
                        })
                        removePreEmittedIfCancelled()
                        for (const entry of hydratedEntries ?? []) {
                            if (entry.kind === 'user') {
                                this.emitUserEntryRemoved(record.sessionId, entry.id, { force: true })
                            }
                        }
                        const blockedCompletedAt = this.now()
                        const blockedEntryId = `hook-rejected-${resolvedId}`
                        const blockedRunId = `hook-rejected-${blockedEntryId}`
                        const blockedErrorEntry: AssistantEntry = {
                            id: blockedEntryId,
                            sessionId: record.sessionId,
                            kind: 'assistant',
                            createdAt: blockedCompletedAt,
                            completedAt: blockedCompletedAt,
                            status: 'error',
                            stopReason: 'error',
                            errorMessage: stopMsg,
                            content: [],
                        }
                        this.emitEvent({ type: 'agent-start', sessionId: record.sessionId, runId: blockedRunId })
                        this.emitEvent({
                            type: 'assistant-end',
                            sessionId: record.sessionId,
                            runId: blockedRunId,
                            entry: blockedErrorEntry,
                        })
                        this.emitEvent({
                            type: 'agent-end',
                            sessionId: record.sessionId,
                            runId: blockedRunId,
                            entries: [blockedErrorEntry],
                        })
                        const settledEvent = isAsyncMode
                            ? this.buildAsyncSettledEvent(resolvedId, startedAt, {
                                  status: 'error',
                                  overrideError: stopMsg,
                                  completedAt: blockedCompletedAt,
                                  deliveryId: buildSubAgentTurnDeliveryId(resolvedId, blockedEntryId),
                              })
                            : null
                        const durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
                        if (
                            followUpPendingStart.cancelled ||
                            startAbortController.signal.aborted ||
                            !isStillCurrentPending()
                        ) {
                            this.cancelAsyncSettledEvent(settledEvent)
                            this.drainQueue()
                            const stoppedRes = textResult(
                                formatAgentResult(
                                    record.name,
                                    resolvedId,
                                    record.name + ' was stopped',
                                    this.resolveContextMetrics(resolvedId),
                                ),
                                true,
                            )
                            this.settlePendingStart(resolvedId, stoppedRes, followUpPendingStart)
                            return stoppedRes
                        }
                        if (durablePersisted) {
                            this.patch(resolvedId, {
                                status: 'error',
                                errorMessage: stopMsg,
                                completedAt: blockedCompletedAt,
                            })
                        }
                        const blockedRes = textResult(
                            formatAgentResult(
                                record.name,
                                resolvedId,
                                stopMsg,
                                this.resolveContextMetrics(resolvedId),
                            ),
                            true,
                        )
                        this.settlePendingStart(resolvedId, blockedRes, followUpPendingStart)
                        this.drainQueue()
                        if (durablePersisted) {
                            this.dispatchAsyncSettledEvent(settledEvent)
                        }
                        return blockedRes
                    }
                    this.patch(resolvedId, { startHookState: 'accepted' })
                }

                const liveRuntime = this.runtimes.get(resolvedId)
                let userEntry: UserEntry
                let initialEntries: ConversationEntry[] | undefined = hydratedEntries
                if (preEmittedUserEntry) {
                    // If earlier committed pendingStatus:'queue' entries already exist on disk (e.g. after
                    // a failed cold-resume history read), execute them in FIFO order BEFORE preEmittedUserEntry,
                    // deduplicating against followUpPendingStart.inbox by BOTH entry ID and normalized parentToolCallId!
                    const dedupedRecovered = recoveredCommittedPendingQueue.filter(
                        (e) =>
                            !this.inFlightDurableUserEntryIds.has(e.id) &&
                            !this.rolledBackDurableUserEntryIds.has(e.id) &&
                            !followUpPendingStart.inbox.some(
                                (item) => typeof item !== 'string' && item.id === e.id,
                            ),
                    )
                    if ((hydratedEntries && hydratedEntries.length > 0) || dedupedRecovered.length > 0) {
                        this.pruneDuplicateInboxAgainstEntries(
                            record.sessionId,
                            followUpPendingStart.inbox,
                            [...(hydratedEntries ?? []), ...dedupedRecovered],
                        )
                    }
                    if (dedupedRecovered.length > 0) {
                        const firstPending = dedupedRecovered.shift()!
                        userEntry = { ...firstPending, pendingStatus: undefined }
                        this.emitUserEntry(userEntry)
                        // Queue remaining earlier committed entries followed by preEmittedUserEntry in FIFO order
                        followUpPendingStart.inbox.unshift(...dedupedRecovered, preEmittedUserEntry)
                    } else {
                        userEntry = { ...preEmittedUserEntry, pendingStatus: undefined }
                        // Update persisted entry from pending queue -> active executed state
                        this.emitUserEntry(userEntry)
                    }
                    if (initialEntries) {
                        initialEntries = this.filterCommittedResumeEntries(initialEntries).filter(
                            (e) =>
                                e.id !== preEmittedUserEntry.id &&
                                e.id !== userEntry.id &&
                                !(e.kind === 'user' && e.pendingStatus),
                        )
                    }
                    if (liveRuntime) {
                        liveRuntime.entries = this.filterCommittedResumeEntries(
                            liveRuntime.entries,
                        ).filter(
                            (e) =>
                                e.id !== preEmittedUserEntry.id &&
                                e.id !== userEntry.id &&
                                !(e.kind === 'user' && e.pendingStatus),
                        )
                    }
                } else {
                    const candidateEntries =
                        liveRuntime && liveRuntime.entries.length > 0
                            ? liveRuntime.entries
                            : (hydratedEntries ?? [])
                    const replay = resolveInterruptedUserReplay(candidateEntries, trimmed)
                    if (replay) {
                        userEntry = replay.userEntry
                        initialEntries = replay.cleanedEntries
                        if (liveRuntime) {
                            liveRuntime.entries = replay.cleanedEntries
                        }
                    } else {
                        userEntry = {
                            ...this.makeUserEntry(record.sessionId, trimmed),
                            ...(normalizedToolCallId ? { parentToolCallId: normalizedToolCallId } : {}),
                        }
                        this.markAcceptedSendToolCall(resolvedId, normalizedToolCallId)
                        this.emitUserEntry(userEntry)
                    }
                }

                let settledEvent: SubAgentAsyncSettledEvent | null = null
                let durablePersisted = !isAsyncMode
                const onBeforeTerminalStatus = isAsyncMode
                    ? async (outcome: {
                          status: 'completed' | 'error'
                          completedAt: number
                          errorMessage?: string
                      }) => {
                          settledEvent = this.buildAsyncSettledEvent(resolvedId, startedAt, {
                              status: outcome.status,
                              completedAt: outcome.completedAt,
                              overrideError: outcome.errorMessage,
                              previousLastMessage,
                          })
                          durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
                          return durablePersisted
                      }
                    : undefined

                try {
                    await this.runUntilIdle(resolvedId, userEntry, effectiveRunSignal, {
                        isNewSession: false,
                        ...(initialEntries !== undefined ? { initialEntries } : {}),
                        onBeforeTerminalStatus,
                        onAbortedAfterDurablePersist: isAsyncMode
                            ? () => {
                                  this.cancelAsyncSettledEvent(settledEvent)
                                  settledEvent = null
                                  durablePersisted = false
                              }
                            : undefined,
                    })
                } catch (runErr) {
                    if (settledEvent) {
                        ;(runErr as any).__durableSettledEvent = settledEvent
                        ;(runErr as any).__durablePersisted = durablePersisted
                    }
                    throw runErr
                }
                const terminalRes = this.formatTerminalAgentResult(
                    record.name,
                    resolvedId,
                    record.name + ' finished without a text reply',
                )
                const terminalStatus = this.agents.get(resolvedId)?.status
                this.settlePendingStart(resolvedId, terminalRes, followUpPendingStart)
                if (durablePersisted && terminalStatus !== 'aborted') {
                    this.dispatchAsyncSettledEvent(settledEvent)
                }
                return terminalRes
            } catch (error) {
                this.removeSlotWaiter(resolvedId, slotWaitToken)
                if (!followUpPendingStart.runtimeAttached) {
                    removePreEmittedIfCancelled()
                }
                const errorMsg = errorMessageOf(error)
                const wasAborted =
                    followUpPendingStart.cancelled ||
                    startAbortController.signal.aborted ||
                    isAbortError(error)
                let settledEvent: SubAgentAsyncSettledEvent | null =
                    ((error as any)?.__durableSettledEvent as SubAgentAsyncSettledEvent | undefined) ?? null
                let persisted =
                    typeof (error as any)?.__durablePersisted === 'boolean'
                        ? Boolean((error as any).__durablePersisted)
                        : !isAsyncMode
                const failedCompletedAt = this.agents.get(resolvedId)?.completedAt ?? this.now()
                if (!settledEvent && isAsyncMode && !wasAborted && isStillCurrentPending()) {
                    settledEvent = this.buildAsyncSettledEvent(resolvedId, startedAt, {
                        status: 'error',
                        overrideError: errorMsg,
                        previousLastMessage,
                        completedAt: failedCompletedAt,
                    })
                    persisted = await this.recordAsyncSettledEvent(settledEvent)
                }
                const explicitlyCancelled =
                    wasAborted ||
                    followUpPendingStart.cancelled ||
                    startAbortController.signal.aborted
                if (explicitlyCancelled && settledEvent) {
                    this.cancelAsyncSettledEvent(settledEvent)
                }
                if (isStillCurrentPending() && (explicitlyCancelled || persisted)) {
                    const current = this.agents.get(resolvedId)
                    const nextStatus = explicitlyCancelled ? 'aborted' : 'error'
                    if (!current || current.status !== nextStatus || current.errorMessage !== errorMsg) {
                        this.patch(resolvedId, {
                            status: nextStatus,
                            errorMessage: errorMsg,
                            completedAt: failedCompletedAt,
                        })
                    }
                }
                const errorRes = textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        errorMsg,
                        this.resolveContextMetrics(resolvedId),
                    ),
                    true,
                )
                this.settlePendingStart(resolvedId, errorRes, followUpPendingStart)
                if (!explicitlyCancelled && persisted) {
                    this.dispatchAsyncSettledEvent(settledEvent)
                }
                return errorRes
            } finally {
                unlinkStartAbort()
                this.drainQueue()
                releaseRunConfig()
            }
        }

        if (isAsyncMode) {
            void executeFollowUpLifecycle().catch(() => {})
            return textResult(
                '[sub-agent ' + record.name + ' id=' + resolvedId + ' status=' + initialStatus + ' mode=async]\n' +
                    'Follow-up message dispatched to ' + record.name + ' in the background (' + initialStatus + '). ' +
                    'You can reply to the user now in natural first person (do not mention sub-agents, background delegation, or agent names/IDs); when it finishes, its updated output and context metrics will be delivered back to you automatically.',
            )
        }

        return executeFollowUpLifecycle()
    }

    stop(agentId: string, options?: { parentSessionId?: string }): ReturnType<typeof textResult> {
        const record = this.resolveAgent(agentId, options?.parentSessionId)
        if (!record) {
            return textResult(`Unknown sub-agent: ${agentId}`, true)
        }
        const resolvedId = record.id
        this.bumpAgentCancellationEpoch(resolvedId)
        const finalizingBeforeStop = this.activeFinalizingResumes.get(resolvedId)
        if (finalizingBeforeStop) {
            this.activeFinalizingResumes.delete(resolvedId)
            finalizingBeforeStop.releaseConfig()
        }
        const pendingBeforeStop = this.pendingStarts.get(resolvedId)
        if (pendingBeforeStop && !pendingBeforeStop.runtimeAttached) {
            this.removePendingInboxEntries(record.sessionId, pendingBeforeStop.inbox)
            pendingBeforeStop.abortStart()
            this.settlePendingStart(
                resolvedId,
                textResult(
                    formatAgentResult(
                        record.name,
                        resolvedId,
                        `${record.name} was stopped`,
                        this.resolveContextMetrics(resolvedId),
                    ),
                    true,
                ),
                pendingBeforeStop,
            )
        }
        const waiterIdx = this.slotWaiters.findIndex((w) => w.agentId === resolvedId)
        if (waiterIdx !== -1) {
            const waiter = this.slotWaiters.splice(waiterIdx, 1)[0]!
            this.patch(resolvedId, { status: 'aborted', completedAt: this.now() })
            waiter.reject(new Error('Subagent stopped'))
            this.drainQueue()
            return textResult(`Stopped ${record.name}`)
        }
        const runtime = this.runtimes.get(resolvedId)
        const droppedNotice = runtime?.running
            ? formatDroppedInboxNotice(runtime.inbox.length)
            : ''
        if (runtime?.running) {
            runtime.controller.abort()
        }
        if (record.status === 'running' || record.status === 'queued') {
            this.patch(resolvedId, {
                status: 'aborted',
                errorMessage: droppedNotice || undefined,
                completedAt: this.now(),
            })
            this.drainQueue()
            return textResult(`Stopped ${record.name}`)
        }
        if (!runtime?.running) {
            return textResult(`${record.name} is not running`)
        }
        this.patch(resolvedId, {
            status: 'aborted',
            errorMessage: droppedNotice || undefined,
            completedAt: this.now(),
        })
        this.drainQueue()
        return textResult(`Stopped ${record.name}`)
    }

    stopAgent(agentId: string, options?: { parentSessionId?: string }): ReturnType<typeof textResult> {
        return this.stop(agentId, options)
    }

    abortAllForParent(parentSessionId: string): void {
        this.bumpParentCancellationEpoch(parentSessionId)
        for (let i = this.slotWaiters.length - 1; i >= 0; i--) {
            const waiter = this.slotWaiters[i]!
            if (waiter.parentSessionId === parentSessionId) {
                this.slotWaiters.splice(i, 1)
                this.patch(waiter.agentId, { status: 'aborted', completedAt: this.now() })
                waiter.reject(new Error('Subagent aborted'))
            }
        }
        for (const record of this.agents.values()) {
            if (record.parentSessionId !== parentSessionId) continue
            const finalizingBeforeAbort = this.activeFinalizingResumes.get(record.id)
            if (finalizingBeforeAbort) {
                this.activeFinalizingResumes.delete(record.id)
                finalizingBeforeAbort.releaseConfig()
            }
            const pending = this.pendingStarts.get(record.id)
            if (pending && !pending.runtimeAttached) {
                this.removePendingInboxEntries(record.sessionId, pending.inbox)
                pending.abortStart()
                this.settlePendingStart(
                    record.id,
                    textResult(
                        formatAgentResult(
                            record.name,
                            record.id,
                            `${record.name} was stopped`,
                            this.resolveContextMetrics(record.id),
                        ),
                        true,
                    ),
                    pending,
                )
            }
            const runtime = this.runtimes.get(record.id)
            const droppedNotice = runtime?.running
                ? formatDroppedInboxNotice(runtime.inbox.length)
                : ''
            if (runtime?.running) {
                this.removePendingInboxEntries(record.sessionId, runtime.inbox)
                runtime.controller.abort()
            }
            if (record.status === 'running' || record.status === 'queued') {
                this.patch(record.id, {
                    status: 'aborted',
                    errorMessage: droppedNotice || undefined,
                    completedAt: this.now(),
                })
            }
        }
        this.drainQueue()
    }

    abortAll(): void {
        this.globalCancellationEpoch += 1
        for (const finalizing of [...this.activeFinalizingResumes.values()]) {
            finalizing.releaseConfig()
        }
        this.activeFinalizingResumes.clear()
        for (const [pendingId, pending] of [...this.pendingStarts.entries()]) {
            if (!pending.runtimeAttached) {
                const pendingRecord = this.agents.get(pendingId)
                const pendingName = pendingRecord?.name ?? pendingId
                this.removePendingInboxEntries(pendingRecord?.sessionId ?? pendingId, pending.inbox)
                pending.abortStart()
                this.settlePendingStart(
                    pendingId,
                    textResult(
                        formatAgentResult(
                            pendingName,
                            pendingId,
                            `${pendingName} was stopped`,
                            this.resolveContextMetrics(pendingId),
                        ),
                        true,
                    ),
                    pending,
                )
            }
        }
        for (let i = this.slotWaiters.length - 1; i >= 0; i--) {
            const waiter = this.slotWaiters[i]!
            this.slotWaiters.splice(i, 1)
            this.patch(waiter.agentId, { status: 'aborted', completedAt: this.now() })
            waiter.reject(new Error('Subagent aborted'))
        }
        for (const record of this.agents.values()) {
            const pending = this.pendingStarts.get(record.id)
            if (pending && !pending.runtimeAttached) {
                this.removePendingInboxEntries(record.sessionId, pending.inbox)
                pending.abortStart()
            }
            const runtime = this.runtimes.get(record.id)
            const droppedNotice = runtime?.running
                ? formatDroppedInboxNotice(runtime.inbox.length)
                : ''
            if (runtime?.running) {
                this.removePendingInboxEntries(record.sessionId, runtime.inbox)
                runtime.controller.abort()
            }
            if (record.status === 'running' || record.status === 'queued') {
                this.patch(record.id, {
                    status: 'aborted',
                    errorMessage: droppedNotice || undefined,
                    completedAt: this.now(),
                })
            }
        }
        this.drainQueue()
    }

    async resumeSubAgent(
        agentId: string,
        options: {
            signal?: AbortSignal
            entries?: readonly ConversationEntry[]
            initialPrompt?: string
            background?: boolean
            config?: SubAgentHostConfig
            onUpdate?: (partial: {
                content: { type: 'text'; text: string }[]
                details?: unknown
                isError?: boolean
            }) => void
        } = {},
    ): Promise<ReturnType<typeof textResult>> {
        const record = this.agents.get(agentId)
        if (!record) {
            return textResult('Unknown sub-agent: ' + agentId, true)
        }
        if (this.isStartHookRejected(agentId, record)) {
            const settleOutcome = await this.settleRejectedStartHookRecord(agentId, record, options)
            if (settleOutcome === 'cancelled') {
                return textResult(
                    formatAgentResult(
                        record.name,
                        agentId,
                        `${record.name} was stopped`,
                        this.resolveContextMetrics(agentId),
                    ),
                    true,
                )
            }
            const latestRecord = this.agents.get(agentId) ?? record
            const blockedMsg = latestRecord.errorMessage?.trim() || 'Subagent blocked by hook'
            return textResult(
                formatAgentResult(
                    latestRecord.name,
                    agentId,
                    blockedMsg,
                    this.resolveContextMetrics(agentId),
                ),
                true,
            )
        }
        const initialRecordStatus = record.status
        const isBackgroundResume = Boolean(options.background)
        const existingPendingStart = this.pendingStarts.get(agentId)
        if (existingPendingStart) {
            if (isBackgroundResume) {
                const statusLabel = record.status === 'queued' ? 'queued' : 'running'
                return textResult(
                    '[sub-agent ' + record.name + ' id=' + agentId + ' status=' + statusLabel + ' mode=async]\n' +
                        'Sub-agent ' + record.name + ' is already resuming in the background (' + statusLabel + ').',
                )
            }
            return existingPendingStart.completion
        }
        const existingFinalizing = this.activeFinalizingResumes.get(agentId)
        if (existingFinalizing) {
            if (isBackgroundResume) {
                const statusLabel = record.status === 'queued' ? 'queued' : 'running'
                return textResult(
                    '[sub-agent ' + record.name + ' id=' + agentId + ' status=' + statusLabel + ' mode=async]\n' +
                        'Sub-agent ' + record.name + ' is already resuming in the background (' + statusLabel + ').',
                )
            }
            return existingFinalizing.completion
        }
        const existing = this.runtimes.get(agentId)
        if (existing?.running) {
            if (isBackgroundResume) {
                return textResult(
                    '[sub-agent ' + record.name + ' id=' + agentId + ' status=running mode=async]\n' +
                        'Sub-agent ' + record.name + ' is already running in the background.',
                )
            }
            try {
                await existing.runChain
            } catch (runError) {
                return textResult(
                    formatAgentResult(
                        record.name,
                        agentId,
                        errorMessageOf(runError),
                        this.resolveContextMetrics(agentId),
                    ),
                    true,
                )
            }
            return this.formatTerminalAgentResult(record.name, agentId)
        }

        const config = options.config ?? this.getConfig(record.parentSessionId, agentId)
        if (!config) {
            return textResult(
                'Sub-agent host is not configured for session ' + record.parentSessionId,
                true,
            )
        }

        const isAsyncRecord =
            record.executionMode === 'async' || config.executionMode === 'async'
        const previousLastMessage = record.lastMessage
        const startedAt = this.now()
        // Exclude this agent's own persisted 'running' status when checking available concurrency slots.
        const { maxGlobal, maxSession } = this.getLimits(config)
        let otherRunningGlobal = 0
        let otherRunningSession = 0
        for (const candidate of this.agents.values()) {
            if (candidate.id === agentId) continue
            if (candidate.status === 'running' && this.isLive(candidate.id)) {
                otherRunningGlobal += 1
                if (candidate.parentSessionId === record.parentSessionId) {
                    otherRunningSession += 1
                }
            }
        }
        const needsSlot =
            otherRunningGlobal >= maxGlobal ||
            otherRunningSession >= maxSession ||
            this.slotWaiters.length > 0
        const initialStatus: SubAgentStatus = needsSlot ? 'queued' : 'running'

        // Register cancellable pendingStart BEFORE any async getEntries or slot wait.
        const startAbortController = new AbortController()
        const unlinkStartAbort = isBackgroundResume
            ? () => {}
            : linkAbortSignals(options.signal, startAbortController)
        let resolveCompletion!: (result: ReturnType<typeof textResult>) => void
        const completion = new Promise<ReturnType<typeof textResult>>((resolve) => {
            resolveCompletion = resolve
        })
        const resumePendingStart = {
            inbox: [] as (UserEntry | string)[],
            runtimeAttached: false,
            acceptingInbox: true,
            rejecting: false,
            cancelled: false,
            abortStart: () => {
                resumePendingStart.cancelled = true
                if (!startAbortController.signal.aborted) {
                    startAbortController.abort()
                }
            },
            completion,
            resolveCompletion,
            settled: false,
            claimedUserEntryIds: undefined as Set<string> | undefined,
            claimedToolCallIds: undefined as Set<string> | undefined,
        }
        // Index any parentToolCallId already present in committed provided entries BEFORE yielding so
        // send_message replays arriving while waiting for a concurrency slot dedupe immediately,
        // without ever re-indexing in-flight or rolled-back entries.
        if (options.entries && options.entries.length > 0) {
            const committedProvided = this.filterCommittedResumeEntries(options.entries)
            if (committedProvided.length > 0) {
                this.indexAcceptedSendToolCallsFromEntries(agentId, committedProvided)
            }
        }
        const releaseRunConfig = this.retainRunConfig(agentId, config)
        const resumeTurnEpoch = this.bumpTurnEpoch(agentId)
        this.pendingStarts.set(agentId, resumePendingStart)
        // Atomically reserve a running slot OR enqueue a waiter BEFORE any async getEntries() call
        // so concurrent resumes cannot double-admit and slot releases during getEntries() cannot miss us.
        const slotWaitToken = Symbol('resumeSlotWaiter')
        let slotWaitPromise: Promise<void> | null = null
        if (needsSlot) {
            this.patch(agentId, { status: 'queued' })
            slotWaitPromise = this.waitForSlot(
                agentId,
                record.parentSessionId,
                startAbortController.signal,
                slotWaitToken,
            )
            slotWaitPromise.catch(() => {})
        } else {
            this.transitionToRunning(agentId, { includeQueuedAsPaused: true })
        }

        const isStillCurrentPending = () =>
            this.pendingStarts.get(agentId) === resumePendingStart

        const executeResumeLifecycle = async (): Promise<ReturnType<typeof textResult>> => {
            try {
                let entries: ConversationEntry[] = options.entries ? [...options.entries] : []
                let getEntriesFailed = false
                if (entries.length === 0 && config.getEntries) {
                    try {
                        const loaded = await config.getEntries(record.sessionId)
                        if (Array.isArray(loaded)) {
                            entries = [...loaded]
                        }
                    } catch {
                        getEntriesFailed = true
                    }
                }
                if (entries.length > 0) {
                    // Exclude uncommitted in-flight or rolled-back durable user entries BEFORE indexing
                    // parentToolCallId or pruning inbox, so a rolled-back send can be retried with the same toolCallId.
                    entries = this.filterCommittedResumeEntries(entries)
                }
                if (entries.length > 0) {
                    this.indexAcceptedSendToolCallsFromEntries(agentId, entries)
                    this.pruneDuplicateInboxAgainstEntries(
                        record.sessionId,
                        resumePendingStart.inbox,
                        entries,
                    )
                }
                if (getEntriesFailed) {
                    // Fail closed when persisted child history cannot be verified: never treat an
                    // unreadable history as empty and synthesize a fresh prompt that could bypass
                    // a prior SubagentStart rejection.
                    // Keep any durably committed async pendingStatus:'queue' entries persisted on disk
                    // so a subsequent retry/auto-resume still executes them.
                    this.removeSlotWaiter(agentId, slotWaitToken)
                    if (!isAsyncRecord) {
                        this.removePendingInboxEntries(record.sessionId, resumePendingStart.inbox)
                    } else {
                        resumePendingStart.inbox.length = 0
                    }
                    if (
                        isStillCurrentPending() &&
                        (initialRecordStatus === 'error' ||
                            initialRecordStatus === 'aborted' ||
                            initialRecordStatus === 'completed')
                    ) {
                        this.patch(agentId, {
                            status: initialRecordStatus,
                            completedAt: record.completedAt ?? this.now(),
                        })
                    }
                    this.drainQueue()
                    const readErrRes = textResult(
                        formatAgentResult(
                            record.name,
                            agentId,
                            'Failed to load sub-agent history for resume',
                            this.resolveContextMetrics(agentId),
                        ),
                        true,
                    )
                    this.settlePendingStart(agentId, readErrRes, resumePendingStart)
                    return readErrRes
                }

                if (
                    resumePendingStart.cancelled ||
                    startAbortController.signal.aborted ||
                    !isStillCurrentPending()
                ) {
                    this.removeSlotWaiter(agentId, slotWaitToken)
                    this.removePendingInboxEntries(record.sessionId, resumePendingStart.inbox)
                    if (isStillCurrentPending()) {
                        const current = this.agents.get(agentId)
                        if (current && (current.status === 'running' || current.status === 'queued')) {
                            this.patch(agentId, {
                                status: 'aborted',
                                completedAt: current.completedAt ?? this.now(),
                            })
                        }
                    }
                    this.drainQueue()
                    const abortedRes = textResult(
                        formatAgentResult(
                            record.name,
                            agentId,
                            record.name + ' was stopped',
                            this.resolveContextMetrics(agentId),
                        ),
                        true,
                    )
                    this.settlePendingStart(agentId, abortedRes, resumePendingStart)
                    return abortedRes
                }

                // Separate trailing persisted queued follow-ups (pendingStatus) from the active
                // history prefix so cold resume executes each turn independently in FIFO order
                // and only clears pendingStatus when that entry is actually dequeued.
                const rawPersistedQueuedTail: UserEntry[] = []
                let prefixEnd = entries.length
                while (prefixEnd > 0) {
                    const tail = entries[prefixEnd - 1]
                    if (tail && tail.kind === 'user' && tail.pendingStatus) {
                        rawPersistedQueuedTail.unshift(tail)
                        prefixEnd -= 1
                    } else {
                        break
                    }
                }
                let activeEntries = entries.slice(0, prefixEnd)
                // Deduplicate the ENTIRE persisted queued tail against activeEntries AND within itself
                // BEFORE selecting userEntry so a head-of-queue duplicate replay never activates or re-runs!
                const seenPersistedToolCallIds = new Set<string>()
                for (const entry of activeEntries) {
                    if (entry.kind === 'user' && entry.parentToolCallId) {
                        const normalizedTc = normalizeToolCallId(entry.parentToolCallId)
                        if (normalizedTc) seenPersistedToolCallIds.add(normalizedTc)
                    }
                }
                const persistedQueuedTail: UserEntry[] = []
                let droppedDuplicateQueuedReplay = false
                for (const queuedEntry of rawPersistedQueuedTail) {
                    const normalizedTc = queuedEntry.parentToolCallId
                        ? normalizeToolCallId(queuedEntry.parentToolCallId)
                        : undefined
                    if (normalizedTc) {
                        if (seenPersistedToolCallIds.has(normalizedTc)) {
                            this.emitUserEntryRemoved(record.sessionId, queuedEntry.id)
                            droppedDuplicateQueuedReplay = true
                            continue
                        }
                        seenPersistedToolCallIds.add(normalizedTc)
                    }
                    persistedQueuedTail.push(queuedEntry)
                }
                entries = [...activeEntries, ...persistedQueuedTail]
                let userEntry: UserEntry | undefined
                let userEntryFromQueuedTail = false
                const onlyDuplicateReplaysRemained =
                    droppedDuplicateQueuedReplay &&
                    persistedQueuedTail.length === 0 &&
                    activeEntries.length > 0 &&
                    !isSessionUnfinished(activeEntries)
                if (onlyDuplicateReplaysRemained) {
                    // If a fresh non-duplicate message already arrived in resumePendingStart.inbox
                    // while loading history, take over and execute it instead of terminating!
                    if (resumePendingStart.inbox.length > 0) {
                        const queued = resumePendingStart.inbox.shift()!
                        userEntry =
                            typeof queued === 'string'
                                ? this.makeUserEntry(record.sessionId, queued)
                                : queued
                        userEntryFromQueuedTail = true
                    }
                } else if (
                    activeEntries.length > 0 &&
                    (persistedQueuedTail.length === 0 || isSessionUnfinished(activeEntries))
                ) {
                    for (let idx = activeEntries.length - 1; idx >= 0; idx -= 1) {
                        const candidate = activeEntries[idx]
                        if (candidate && candidate.kind === 'user') {
                            userEntry = candidate
                            break
                        }
                    }
                } else if (persistedQueuedTail.length > 0) {
                    userEntry = persistedQueuedTail.shift()!
                    userEntryFromQueuedTail = true
                }
                if (!userEntry && entries.length > 0 && !isSessionUnfinished(entries)) {
                    // History already ends with a terminal entry (e.g. SubagentStart rejection deleted
                    // the initial prompt and wrote a terminal error, OR the only pending tail entries
                    // were duplicate replays of an already-completed toolCallId).
                    // Never synthesize a new prompt or re-execute the already-completed turn.
                    this.removeSlotWaiter(agentId, slotWaitToken)
                    if (!isAsyncRecord) {
                        this.removePendingInboxEntries(record.sessionId, resumePendingStart.inbox)
                    } else {
                        resumePendingStart.inbox.length = 0
                    }
                    let lastIdx = entries.length - 1
                    while (lastIdx >= 0 && entries[lastIdx]?.kind === 'compaction') {
                        lastIdx -= 1
                    }
                    const lastEntry = lastIdx >= 0 ? entries[lastIdx] : undefined
                    const isTerminalErr =
                        lastEntry?.kind === 'assistant' &&
                        (lastEntry.status === 'error' || lastEntry.stopReason === 'error')
                    const isTerminalAborted =
                        !isTerminalErr &&
                        lastEntry?.kind === 'assistant' &&
                        (lastEntry.status === 'aborted' || lastEntry.stopReason === 'aborted')
                    const lastAssistantText =
                        lastEntry?.kind === 'assistant'
                            ? lastEntry.content
                                  .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                                  .map((b) => b.text)
                                  .join('\n')
                                  .trim()
                            : ''
                    const terminalMsg = isTerminalErr
                        ? lastEntry.errorMessage?.trim() ||
                          record.errorMessage?.trim() ||
                          'Subagent blocked by hook'
                        : lastAssistantText ||
                          record.lastMessage?.trim() ||
                          `${record.name} already terminated`
                    const completedAt =
                        lastEntry?.kind === 'assistant' && typeof lastEntry.completedAt === 'number'
                            ? lastEntry.completedAt
                            : record.completedAt ?? this.now()
                    const terminalRes = textResult(
                        formatAgentResult(
                            record.name,
                            agentId,
                            terminalMsg,
                            this.resolveContextMetrics(agentId, entries),
                        ),
                        isTerminalErr,
                    )
                    const wasCurrentPending = isStillCurrentPending()
                    // Stop accepting new sendMessage inbox items BEFORE awaiting callback persistence,
                    // while keeping resumePendingStart registered in pendingStarts until settled so a
                    // concurrent second resumeSubAgent joins this finalizing resume instead of re-running B.
                    resumePendingStart.acceptingInbox = false
                    this.activeFinalizingResumes.set(agentId, {
                        completion: resumePendingStart.completion,
                        releaseConfig: releaseRunConfig,
                    })
                    try {
                    if (wasCurrentPending) {
                        if (onlyDuplicateReplaysRemained) {
                            const resolvedStatus: SubAgentStatus = isTerminalErr
                                ? 'error'
                                : isTerminalAborted
                                  ? 'aborted'
                                  : 'completed'
                            const globalCancelEpochBefore = this.globalCancellationEpoch
                            const parentCancelEpochBefore =
                                this.cancellationEpochByParent.get(record.parentSessionId) ?? 0
                            const agentCancelEpochBefore =
                                this.cancellationEpochByAgent.get(agentId) ?? 0
                            let settledEvt: SubAgentAsyncSettledEvent | null = null
                            let canPublishTerminal = true
                            if (isAsyncRecord && isBackgroundResume && !isTerminalAborted) {
                                settledEvt = this.buildAsyncSettledEvent(agentId, record.createdAt, {
                                    status: isTerminalErr ? 'error' : 'completed',
                                    ...(isTerminalErr
                                        ? { overrideError: terminalMsg }
                                        : { overrideResultText: terminalMsg }),
                                    completedAt,
                                    deliveryId: buildSubAgentTurnDeliveryId(
                                        agentId,
                                        lastEntry?.id ?? String(completedAt),
                                    ),
                                })
                                canPublishTerminal = await this.recordAsyncSettledEvent(settledEvt)
                            }
                            const liveAfterPersist = this.agents.get(agentId)
                            const cancelledDuringPersist =
                                !liveAfterPersist ||
                                liveAfterPersist.status === 'aborted' ||
                                this.globalCancellationEpoch !== globalCancelEpochBefore ||
                                (this.cancellationEpochByParent.get(record.parentSessionId) ?? 0) !==
                                    parentCancelEpochBefore ||
                                (this.cancellationEpochByAgent.get(agentId) ?? 0) !==
                                    agentCancelEpochBefore
                            if (cancelledDuringPersist) {
                                if (settledEvt) {
                                    this.cancelAsyncSettledEvent(settledEvt)
                                }
                            } else if (canPublishTerminal) {
                                // Only patch agent record if no newer turn has taken ownership via turnEpoch
                                // (even if that newer turn already completed or errored before our callback resolved!).
                                const turnStillOwned = this.getTurnEpoch(agentId) === resumeTurnEpoch
                                if (turnStillOwned) {
                                    this.patch(agentId, {
                                        status: resolvedStatus,
                                        ...(isTerminalErr
                                            ? { errorMessage: terminalMsg }
                                            : { lastMessage: terminalMsg }),
                                        completedAt,
                                    })
                                }
                                if (settledEvt) {
                                    this.dispatchAsyncSettledEvent(settledEvt)
                                }
                            }
                        } else if (
                            this.getTurnEpoch(agentId) === resumeTurnEpoch &&
                            (initialRecordStatus === 'error' ||
                                initialRecordStatus === 'aborted' ||
                                initialRecordStatus === 'completed')
                        ) {
                            this.patch(agentId, {
                                status: initialRecordStatus,
                                ...(isTerminalErr ? { errorMessage: terminalMsg } : {}),
                                completedAt,
                            })
                        }
                    }
                    } finally {
                        if (
                            this.activeFinalizingResumes.get(agentId)?.completion ===
                            resumePendingStart.completion
                        ) {
                            this.activeFinalizingResumes.delete(agentId)
                        }
                    }
                    this.settlePendingStart(agentId, terminalRes, resumePendingStart)
                    this.drainQueue()
                    return terminalRes
                }
                if (!userEntry && !options.initialPrompt) {
                    this.removeSlotWaiter(agentId, slotWaitToken)
                    this.removePendingInboxEntries(record.sessionId, resumePendingStart.inbox)
                    if (isStillCurrentPending()) {
                        this.patch(agentId, { status: 'completed', completedAt: this.now() })
                    }
                    this.drainQueue()
                    const emptyRes = textResult('Sub-agent ' + record.name + ' has no user prompt to resume')
                    this.settlePendingStart(agentId, emptyRes, resumePendingStart)
                    return emptyRes
                }

                if (slotWaitPromise) {
                    try {
                        await slotWaitPromise
                    } catch (waitError) {
                        this.removeSlotWaiter(agentId, slotWaitToken)
                        this.removePendingInboxEntries(record.sessionId, resumePendingStart.inbox)
                        if (isStillCurrentPending()) {
                            const current = this.agents.get(agentId)
                            if (current && (current.status === 'running' || current.status === 'queued')) {
                                this.patch(agentId, {
                                    status: 'aborted',
                                    completedAt: current.completedAt ?? this.now(),
                                })
                            }
                        }
                        this.drainQueue()
                        const abortedRes = textResult(
                            formatAgentResult(
                                record.name,
                                agentId,
                                errorMessageOf(waitError),
                                this.resolveContextMetrics(agentId),
                            ),
                            true,
                        )
                        this.settlePendingStart(agentId, abortedRes, resumePendingStart)
                        return abortedRes
                    }
                }

                if (
                    resumePendingStart.cancelled ||
                    startAbortController.signal.aborted ||
                    !isStillCurrentPending()
                ) {
                    this.removeSlotWaiter(agentId, slotWaitToken)
                    this.removePendingInboxEntries(record.sessionId, resumePendingStart.inbox)
                    if (isStillCurrentPending()) {
                        const current = this.agents.get(agentId)
                        if (current && (current.status === 'running' || current.status === 'queued')) {
                            this.patch(agentId, {
                                status: 'aborted',
                                completedAt: current.completedAt ?? this.now(),
                            })
                        }
                    }
                    this.drainQueue()
                    const abortedRes = textResult(
                        formatAgentResult(
                            record.name,
                            agentId,
                            record.name + ' was stopped',
                            this.resolveContextMetrics(agentId),
                        ),
                        true,
                    )
                    this.settlePendingStart(agentId, abortedRes, resumePendingStart)
                    return abortedRes
                }

                // Enforce SubagentStart admission if the app crashed while this subagent was queued
                // or still running SubagentStart before admission completed.
                if (this.agents.get(agentId)?.startHookState === 'pending') {
                    const startRes = await this.evaluateStartHook({
                        agentId,
                        name: record.name,
                        modelId: record.modelId,
                        parentSessionId: record.parentSessionId,
                        config,
                        signal: startAbortController.signal,
                        isCancelled: () =>
                            resumePendingStart.cancelled || !isStillCurrentPending(),
                    })
                    if (startRes.aborted) {
                        this.removeSlotWaiter(agentId, slotWaitToken)
                        this.removePendingInboxEntries(record.sessionId, resumePendingStart.inbox)
                        if (isStillCurrentPending()) {
                            const current = this.agents.get(agentId)
                            if (current && (current.status === 'running' || current.status === 'queued')) {
                                this.patch(agentId, {
                                    status: 'aborted',
                                    completedAt: current.completedAt ?? this.now(),
                                })
                            }
                        }
                        this.drainQueue()
                        const abortedRes = textResult(
                            formatAgentResult(
                                record.name,
                                agentId,
                                record.name + ' was stopped',
                                this.resolveContextMetrics(agentId),
                            ),
                            true,
                        )
                        this.settlePendingStart(agentId, abortedRes, resumePendingStart)
                        return abortedRes
                    }
                    if (!startRes.continue) {
                        const stopMsg = startRes.stopReason ?? 'Subagent blocked by hook'
                        resumePendingStart.rejecting = true
                        this.hookRejectedAgentIds.add(agentId)
                        this.patch(agentId, {
                            startHookState: 'rejected',
                            errorMessage: stopMsg,
                        })
                        this.removePendingInboxEntries(record.sessionId, resumePendingStart.inbox)
                        this.removePendingInboxEntries(record.sessionId, persistedQueuedTail)
                        if (userEntry) {
                            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
                        }
                        const blockedCompletedAt = this.now()
                        const blockedEntryId = `hook-rejected-${agentId}`
                        const blockedRunId = `hook-rejected-${blockedEntryId}`
                        const blockedErrorEntry: AssistantEntry = {
                            id: blockedEntryId,
                            sessionId: record.sessionId,
                            kind: 'assistant',
                            createdAt: blockedCompletedAt,
                            completedAt: blockedCompletedAt,
                            status: 'error',
                            stopReason: 'error',
                            errorMessage: stopMsg,
                            content: [],
                        }
                        this.emitEvent({ type: 'agent-start', sessionId: record.sessionId, runId: blockedRunId })
                        this.emitEvent({
                            type: 'assistant-end',
                            sessionId: record.sessionId,
                            runId: blockedRunId,
                            entry: blockedErrorEntry,
                        })
                        this.emitEvent({
                            type: 'agent-end',
                            sessionId: record.sessionId,
                            runId: blockedRunId,
                            entries: [blockedErrorEntry],
                        })
                        const settledEvent =
                            isBackgroundResume && isAsyncRecord
                                ? this.buildAsyncSettledEvent(agentId, startedAt, {
                                      status: 'error',
                                      overrideError: stopMsg,
                                      completedAt: blockedCompletedAt,
                                      deliveryId: buildSubAgentTurnDeliveryId(agentId, blockedEntryId),
                                  })
                                : null
                        const durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
                        if (
                            resumePendingStart.cancelled ||
                            startAbortController.signal.aborted ||
                            !isStillCurrentPending()
                        ) {
                            this.cancelAsyncSettledEvent(settledEvent)
                            this.drainQueue()
                            const stoppedRes = textResult(
                                formatAgentResult(
                                    record.name,
                                    agentId,
                                    record.name + ' was stopped',
                                    this.resolveContextMetrics(agentId),
                                ),
                                true,
                            )
                            this.settlePendingStart(agentId, stoppedRes, resumePendingStart)
                            return stoppedRes
                        }
                        if (durablePersisted) {
                            this.patch(agentId, {
                                status: 'error',
                                errorMessage: stopMsg,
                                completedAt: blockedCompletedAt,
                            })
                        }
                        const blockedRes = textResult(
                            formatAgentResult(
                                record.name,
                                agentId,
                                stopMsg,
                                this.resolveContextMetrics(agentId),
                            ),
                            true,
                        )
                        this.settlePendingStart(agentId, blockedRes, resumePendingStart)
                        this.drainQueue()
                        if (durablePersisted) {
                            this.dispatchAsyncSettledEvent(settledEvent)
                        }
                        return blockedRes
                    }
                    this.patch(agentId, { startHookState: 'accepted' })
                }

                // Activate ONLY the immediate active turn's user entry after acquiring a slot and
                // passing final abort/hook checks; keep remaining persisted queued follow-ups in
                // runtime.inbox with pendingStatus intact until dequeued one turn at a time.
                if (userEntry) {
                    if (userEntry.pendingStatus) {
                        const activated: UserEntry = { ...userEntry, pendingStatus: undefined }
                        this.emitUserEntry(activated)
                        userEntry = activated
                    }
                    if (userEntryFromQueuedTail) {
                        activeEntries = [...activeEntries, userEntry]
                    } else {
                        activeEntries = activeEntries.map((e) =>
                            e.id === userEntry!.id ? userEntry! : e,
                        )
                    }
                } else if (options.initialPrompt) {
                    userEntry = this.makeUserEntry(record.sessionId, options.initialPrompt)
                    this.emitUserEntry(userEntry)
                    activeEntries.push(userEntry)
                }

                const controller = new AbortController()
                const unlinkRun = isBackgroundResume
                    ? () => {}
                    : linkAbortSignals(options.signal, controller)
                const committedPersistedQueuedTail = persistedQueuedTail.filter(
                    (queuedEntry) =>
                        !this.inFlightDurableUserEntryIds.has(queuedEntry.id) &&
                        !this.rolledBackDurableUserEntryIds.has(queuedEntry.id),
                )
                const dedupScopeEntries: ConversationEntry[] = [
                    ...activeEntries,
                    ...committedPersistedQueuedTail,
                ]
                this.pruneDuplicateInboxAgainstEntries(
                    record.sessionId,
                    resumePendingStart.inbox,
                    dedupScopeEntries,
                )
                const existingEntryIds = new Set(dedupScopeEntries.map((e) => e.id))
                const queuedDuringStart = resumePendingStart.inbox
                    .splice(0)
                    .filter((item) => typeof item === 'string' || !existingEntryIds.has(item.id))
                const claimedUserEntryIds = new Set<string>(existingEntryIds)
                const claimedToolCallIds = new Set<string>()
                for (const entry of dedupScopeEntries) {
                    if (entry.kind === 'user' && entry.parentToolCallId) {
                        const normalizedTc = normalizeToolCallId(entry.parentToolCallId)
                        if (normalizedTc) claimedToolCallIds.add(normalizedTc)
                    }
                }
                for (const item of queuedDuringStart) {
                    if (typeof item !== 'string') {
                        claimedUserEntryIds.add(item.id)
                        if (item.parentToolCallId) {
                            const normalizedTc = normalizeToolCallId(item.parentToolCallId)
                            if (normalizedTc) claimedToolCallIds.add(normalizedTc)
                        }
                    }
                }
                resumePendingStart.claimedUserEntryIds = claimedUserEntryIds
                resumePendingStart.claimedToolCallIds = claimedToolCallIds
                const runtime: ChildRuntime = {
                    controller,
                    inbox: [...committedPersistedQueuedTail, ...queuedDuringStart],
                    entries: activeEntries,
                    historyState: config.getEntries ? 'reloadable' : undefined,
                    running: true,
                    acceptingInbox: true,
                    runChain: Promise.resolve(),
                    claimedUserEntryIds,
                    claimedToolCallIds,
                }
                resumePendingStart.runtimeAttached = true
                this.runtimes.set(agentId, runtime)
                this.transitionToRunning(agentId, { includeQueuedAsPaused: true })

                let settledError: string | undefined
                let settledEvent: SubAgentAsyncSettledEvent | null = null
                let durablePersisted = !(isBackgroundResume && isAsyncRecord)
                const work = (async () => {
                    let nextUser: UserEntry | undefined = userEntry
                    try {
                        while (nextUser && !controller.signal.aborted) {
                            await this.runOneTurn(agentId, runtime, nextUser, false)
                            if (controller.signal.aborted) break
                            const queued = runtime.inbox.shift()
                            nextUser = queued
                                ? (typeof queued === 'string'
                                      ? this.makeUserEntry(this.agents.get(agentId)?.sessionId ?? agentId, queued)
                                      : (queued.pendingStatus ? { ...queued, pendingStatus: undefined } : queued))
                                : undefined
                            if (nextUser) {
                                this.emitUserEntry(nextUser)
                            }
                        }
                        // Close inbox BEFORE awaiting durable persistence so subsequent sendMessage calls start a fresh turn.
                        runtime.acceptingInbox = false
                        const completedAt = this.now()
                        const isAborted = Boolean(controller.signal.aborted)
                        const droppedNotice = isAborted ? formatDroppedInboxNotice(runtime.inbox.length) : ''
                        if (isAborted) {
                            this.removePendingInboxEntries(record.sessionId, runtime.inbox)
                            runtime.inbox.length = 0
                        }
                        this.finalizeRuntimeEntries(runtime, isAborted ? 'aborted' : 'completed', completedAt)
                        if (isAborted) {
                            this.patch(agentId, {
                                status: 'aborted',
                                errorMessage: droppedNotice || undefined,
                                completedAt,
                            })
                        } else {
                            if (isBackgroundResume && isAsyncRecord) {
                                settledEvent = this.buildAsyncSettledEvent(agentId, startedAt, {
                                    status: 'completed',
                                    previousLastMessage,
                                    completedAt,
                                })
                                durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
                            }
                            if (controller.signal.aborted) {
                                this.cancelAsyncSettledEvent(settledEvent)
                                settledEvent = null
                                durablePersisted = false
                                this.patch(agentId, {
                                    status: 'aborted',
                                    completedAt,
                                })
                            } else if (durablePersisted) {
                                this.patch(agentId, { status: 'completed', errorMessage: undefined, completedAt })
                            }
                        }
                    } catch (error) {
                        runtime.acceptingInbox = false
                        const completedAt = this.now()
                        const isAbort = controller.signal.aborted || isAbortError(error)
                        const droppedCount = runtime.inbox.length
                        this.removePendingInboxEntries(record.sessionId, runtime.inbox)
                        runtime.inbox.length = 0
                        const droppedNotice = formatDroppedInboxNotice(droppedCount)
                        this.finalizeRuntimeEntries(runtime, isAbort ? 'aborted' : 'error', completedAt)
                        if (isAbort) {
                            this.patch(agentId, {
                                status: 'aborted',
                                errorMessage: droppedNotice || undefined,
                                completedAt,
                            })
                            return
                        }
                        const finalErrorMessage = droppedNotice
                            ? errorMessageOf(error) + ' ' + droppedNotice
                            : errorMessageOf(error)
                        settledError = finalErrorMessage
                        if (isBackgroundResume && isAsyncRecord) {
                            settledEvent = this.buildAsyncSettledEvent(agentId, startedAt, {
                                status: 'error',
                                overrideError: finalErrorMessage,
                                previousLastMessage,
                                completedAt,
                            })
                            durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
                        }
                        if (controller.signal.aborted) {
                            this.cancelAsyncSettledEvent(settledEvent)
                            settledEvent = null
                            durablePersisted = false
                            this.patch(agentId, {
                                status: 'aborted',
                                completedAt,
                            })
                            return
                        }
                        if (durablePersisted) {
                            this.patch(agentId, {
                                status: 'error',
                                errorMessage: finalErrorMessage,
                                completedAt,
                            })
                        }
                        if (!isBackgroundResume) {
                            throw droppedCount > 0 ? new Error(finalErrorMessage) : error
                        }
                    } finally {
                        unlinkRun()
                        runtime.acceptingInbox = false
                        runtime.running = false
                    }
                })()

                runtime.runChain = work
                try {
                    await work
                } catch (error) {
                    const errRes = textResult(
                        formatAgentResult(
                            record.name,
                            agentId,
                            settledError ?? errorMessageOf(error),
                            this.resolveContextMetrics(agentId),
                        ),
                        true,
                    )
                    this.settlePendingStart(agentId, errRes, resumePendingStart)
                    if (durablePersisted) {
                        this.dispatchAsyncSettledEvent(settledEvent)
                    }
                    return errRes
                }

                const finalRes = this.formatTerminalAgentResult(record.name, agentId)
                const resumeFinalStatus = this.agents.get(agentId)?.status
                this.settlePendingStart(agentId, finalRes, resumePendingStart)
                if (durablePersisted && resumeFinalStatus !== 'aborted') {
                    this.dispatchAsyncSettledEvent(settledEvent)
                }
                return finalRes
            } finally {
                this.removeSlotWaiter(agentId, slotWaitToken)
                unlinkStartAbort()
                this.drainQueue()
                releaseRunConfig()
            }
        }

        if (isBackgroundResume) {
            void executeResumeLifecycle().catch(() => {})
            return textResult(
                '[sub-agent ' + record.name + ' id=' + agentId + ' status=' + initialStatus + ' mode=async]\n' +
                    'Resumed ' + record.name + ' in the background (' + initialStatus + ').',
            )
        }

        return executeResumeLifecycle()
    }

    private formatTerminalAgentResult(
        name: string,
        agentId: string,
        emptyCompletedFallback = `${name} completed`,
    ): ReturnType<typeof textResult> {
        const final = this.agents.get(agentId)
        const last = final?.lastMessage?.trim() ?? ''
        const contextMetrics = this.resolveContextMetrics(agentId)
        if (final?.status === 'aborted') {
            return textResult(
                formatAgentResult(
                    name,
                    agentId,
                    formatAbortedBody(name, last, final.errorMessage),
                    contextMetrics,
                ),
                true,
            )
        }
        if (final?.status === 'error') {
            return textResult(
                formatAgentResult(
                    name,
                    agentId,
                    last.length > 0
                        ? last
                        : (final.errorMessage ?? `${name} failed`),
                    contextMetrics,
                ),
                true,
            )
        }
        return textResult(
            formatAgentResult(
                name,
                agentId,
                last.length > 0 ? last : emptyCompletedFallback,
                contextMetrics,
            ),
        )
    }

    private settlePendingStart(
        agentId: string,
        result: ReturnType<typeof textResult>,
        expectedPending?: {
            settled: boolean
            resolveCompletion: (result: ReturnType<typeof textResult>) => void
        },
    ): void {
        const current = this.pendingStarts.get(agentId)
        const target = expectedPending ?? current
        if (!target) return
        if (current === target) {
            this.pendingStarts.delete(agentId)
        }
        if (!target.settled) {
            target.settled = true
            target.resolveCompletion(result)
        }
    }

    private teardownRuntime(agentId: string): void {
        const record = this.agents.get(agentId)
        const name = record?.name ?? agentId
        const pending = this.pendingStarts.get(agentId)
        pending?.abortStart()
        this.settlePendingStart(
            agentId,
            textResult(
                formatAgentResult(
                    name,
                    agentId,
                    `${name} was stopped`,
                    this.resolveContextMetrics(agentId),
                ),
                true,
            ),
            pending,
        )
        const runtime = this.runtimes.get(agentId)
        if (runtime?.running) {
            this.removePendingInboxEntries(this.agents.get(agentId)?.sessionId ?? agentId, runtime.inbox)
            runtime.inbox.length = 0
            runtime.controller.abort()
        }
        this.runtimes.delete(agentId)
        this.resolvedContextWindows.delete(agentId)
        const pinnedList = this.activeAgentConfigs.get(agentId)
        if (pinnedList) {
            this.activeAgentConfigs.delete(agentId)
            for (const entry of [...pinnedList]) {
                entry.release()
            }
        }
    }

    private isTrackedSession(sessionId: string): boolean {
        if (this.agents.has(sessionId)) return true
        for (const record of this.agents.values()) {
            if (record.sessionId === sessionId) return true
        }
        return false
    }

    private async runUntilIdle(
        agentId: string,
        firstUser: UserEntry,
        outerSignal?: AbortSignal,
        options?: {
            isNewSession?: boolean
            speed?: string
            initialEntries?: readonly ConversationEntry[]
            onBeforeTerminalStatus?: (outcome: {
                status: 'completed' | 'error'
                completedAt: number
                errorMessage?: string
            }) => Promise<boolean>
            onAbortedAfterDurablePersist?: () => void
        },
    ): Promise<void> {
        const existing = this.runtimes.get(agentId)
        if (existing?.running) {
            if (existing.acceptingInbox !== false) {
                existing.inbox.push(firstUser)
                await existing.runChain
                return
            }
            await existing.runChain.catch(() => {})
        }

        const pendingStart = this.pendingStarts.get(agentId)
        const preQueuedInbox =
            pendingStart && !pendingStart.runtimeAttached
                ? pendingStart.inbox.splice(0, pendingStart.inbox.length)
                : []
        if (pendingStart) {
            pendingStart.runtimeAttached = true
        }
        const deferredPreQueuedIds = new Set(
            preQueuedInbox
                .filter((entry): entry is UserEntry => typeof entry !== 'string')
                .map((entry) => entry.id),
        )

        const existingEntries = (
            options?.initialEntries !== undefined
                ? options.initialEntries.slice()
                : (this.runtimes.get(agentId)?.entries.slice() ?? [])
        ).filter((entry) => !deferredPreQueuedIds.has(entry.id))
        const record = this.agents.get(agentId)
        const config = record ? this.getConfig(record.parentSessionId, agentId) : null

        const shouldHydrateInitialEntries = Boolean(
            options?.initialEntries === undefined &&
                existingEntries.length === 0 &&
                record &&
                config?.getEntries,
        )
        const controller = new AbortController()
        const unlink = linkAbortSignals(outerSignal, controller)
        let resolveInitialHydration: (() => void) | undefined
        const initialHydrationPromise = shouldHydrateInitialEntries
            ? new Promise<void>((resolve) => {
                  resolveInitialHydration = resolve
              })
            : undefined
        const runtime: ChildRuntime = {
            controller,
            speed: options?.speed,
            inbox: preQueuedInbox,
            entries: existingEntries,
            historyState: config?.getEntries ? 'reloadable' : undefined,
            running: true,
            acceptingInbox: true,
            runChain: Promise.resolve(),
            hydratingInitialEntries: shouldHydrateInitialEntries,
            initialHydrationPromise,
            deferredInboxIds: deferredPreQueuedIds,
            claimedUserEntryIds: new Set<string>(
                [
                    ...(options?.initialEntries ?? []),
                    firstUser,
                    ...preQueuedInbox.filter((i): i is UserEntry => typeof i !== 'string'),
                ]
                    .filter((e): e is UserEntry => Boolean(e && e.kind === 'user'))
                    .map((e) => e.id),
            ),
            claimedToolCallIds: new Set<string>(
                [
                    ...(options?.initialEntries ?? []),
                    firstUser,
                    ...preQueuedInbox.filter((i): i is UserEntry => typeof i !== 'string'),
                ]
                    .filter((e): e is UserEntry => Boolean(e && e.kind === 'user' && e.parentToolCallId))
                    .map((e) => normalizeToolCallId(e.parentToolCallId))
                    .filter((id): id is string => Boolean(id)),
            ),
        }
        this.runtimes.set(agentId, runtime)
        this.transitionToRunning(agentId)

        const finishInitialHydration = () => {
            runtime.hydratingInitialEntries = false
            if (!controller.signal.aborted && runtime.deferredInboxIds?.size) {
                for (const item of runtime.inbox) {
                    if (
                        typeof item !== 'string' &&
                        item.pendingStatus &&
                        runtime.deferredInboxIds.has(item.id)
                    ) {
                        this.emitUserEntry(item)
                        runtime.deferredInboxIds.delete(item.id)
                    }
                }
            }
            resolveInitialHydration?.()
            resolveInitialHydration = undefined
        }

        const work = (async () => {
            let nextUser: UserEntry | undefined = firstUser
            let turnIsNewSession = options?.isNewSession === true
            try {
                if (
                    shouldHydrateInitialEntries &&
                    runtime.entries.length === 0 &&
                    record &&
                    config?.getEntries &&
                    !controller.signal.aborted
                ) {
                    try {
                        const loaded = await config.getEntries(record.sessionId)
                        if (
                            !controller.signal.aborted &&
                            Array.isArray(loaded) &&
                            loaded.length > 0 &&
                            runtime.entries.length === 0
                        ) {
                            const { executedPrefix, recoveredPendingQueue } =
                                this.partitionCommittedEntriesForFollowUp(
                                    record.sessionId,
                                    loaded,
                                    runtime.inbox,
                                    // Keep the spawn prompt so AgentLoop can deduplicate it.
                                    turnIsNewSession ? [] : [nextUser?.id],
                                    [nextUser?.parentToolCallId],
                                )
                            const allCommittedRecovered = [
                                ...executedPrefix,
                                ...recoveredPendingQueue,
                            ]
                            if (allCommittedRecovered.length > 0) {
                                this.indexAcceptedSendToolCallsFromEntries(
                                    agentId,
                                    allCommittedRecovered,
                                )
                                for (const recovered of allCommittedRecovered) {
                                    if (recovered.kind === 'user') {
                                        runtime.claimedUserEntryIds?.add(recovered.id)
                                        if (recovered.parentToolCallId) {
                                            const ntc = normalizeToolCallId(
                                                recovered.parentToolCallId,
                                            )
                                            if (ntc) runtime.claimedToolCallIds?.add(ntc)
                                        }
                                    }
                                }
                            }
                            if (executedPrefix.length > 0) {
                                runtime.entries = executedPrefix
                            }
                            if (recoveredPendingQueue.length > 0) {
                                if (nextUser) {
                                    const deferredCurrent: UserEntry = {
                                        ...nextUser,
                                        pendingStatus: 'queue',
                                    }
                                    this.emitUserEntry(deferredCurrent)
                                    const firstRecovered = recoveredPendingQueue.shift()!
                                    nextUser = { ...firstRecovered, pendingStatus: undefined }
                                    this.emitUserEntry(nextUser)
                                    runtime.inbox.unshift(
                                        ...recoveredPendingQueue,
                                        deferredCurrent,
                                    )
                                } else {
                                    runtime.inbox.unshift(...recoveredPendingQueue)
                                }
                            }
                        }
                    } catch {
                        // ignore
                    } finally {
                        finishInitialHydration()
                    }
                } else {
                    finishInitialHydration()
                }
                while (nextUser && !controller.signal.aborted) {
                    await this.runOneTurn(agentId, runtime, nextUser, turnIsNewSession)
                    turnIsNewSession = false
                    if (controller.signal.aborted) break
                    const queued = runtime.inbox.shift()
                    const hadPendingStatus = typeof queued !== 'string' && Boolean(queued?.pendingStatus)
                    nextUser = queued
                        ? (typeof queued === 'string'
                              ? this.makeUserEntry(this.agents.get(agentId)?.sessionId ?? agentId, queued)
                              : (queued.pendingStatus ? { ...queued, pendingStatus: undefined } : queued))
                        : undefined
                    if (
                        nextUser &&
                        (typeof queued === 'string' ||
                            hadPendingStatus ||
                            runtime.deferredInboxIds?.delete(nextUser.id))
                    ) {
                        this.emitUserEntry(nextUser)
                    }
                }
                // Close inbox BEFORE awaiting durable persistence so follow-ups queue cleanly into a new turn.
                runtime.acceptingInbox = false
                const completedAt = this.now()
                const isAborted = Boolean(controller.signal.aborted)
                const droppedNotice = isAborted ? formatDroppedInboxNotice(runtime.inbox.length) : ''
                if (isAborted) {
                    this.removePendingInboxEntries(record?.sessionId ?? agentId, runtime.inbox)
                    runtime.inbox.length = 0
                }
                this.finalizeRuntimeEntries(runtime, isAborted ? 'aborted' : 'completed', completedAt)
                if (isAborted) {
                    this.patch(agentId, {
                        status: 'aborted',
                        errorMessage: droppedNotice || undefined,
                        completedAt,
                    })
                } else {
                    const persisted = options?.onBeforeTerminalStatus
                        ? await options.onBeforeTerminalStatus({ status: 'completed', completedAt })
                        : true
                    if (controller.signal.aborted) {
                        options?.onAbortedAfterDurablePersist?.()
                        this.patch(agentId, {
                            status: 'aborted',
                            completedAt,
                        })
                    } else if (persisted) {
                        this.patch(agentId, { status: 'completed', errorMessage: undefined, completedAt })
                    }
                }
            } catch (error) {
                runtime.acceptingInbox = false
                const completedAt = this.now()
                const isAbort = controller.signal.aborted || isAbortError(error)
                const droppedCount = runtime.inbox.length
                this.removePendingInboxEntries(record?.sessionId ?? agentId, runtime.inbox)
                runtime.inbox.length = 0
                const droppedNotice = formatDroppedInboxNotice(droppedCount)
                this.finalizeRuntimeEntries(runtime, isAbort ? 'aborted' : 'error', completedAt)
                if (isAbort) {
                    this.patch(agentId, {
                        status: 'aborted',
                        errorMessage: droppedNotice || undefined,
                        completedAt,
                    })
                    return
                }
                const finalErrorMessage = droppedNotice
                    ? `${errorMessageOf(error)} ${droppedNotice}`
                    : errorMessageOf(error)
                const persisted = options?.onBeforeTerminalStatus
                    ? await options.onBeforeTerminalStatus({
                          status: 'error',
                          completedAt,
                          errorMessage: finalErrorMessage,
                      })
                    : true
                if (controller.signal.aborted) {
                    options?.onAbortedAfterDurablePersist?.()
                    this.patch(agentId, {
                        status: 'aborted',
                        completedAt,
                    })
                    return
                }
                if (persisted) {
                    this.patch(agentId, {
                        status: 'error',
                        errorMessage: finalErrorMessage,
                        completedAt,
                    })
                }
                throw droppedCount > 0 ? new Error(finalErrorMessage) : error
            } finally {
                unlink()
                runtime.acceptingInbox = false
                runtime.running = false
            }
        })()

        runtime.runChain = work
        await work
    }

    private async runOneTurn(
        agentId: string,
        runtime: ChildRuntime,
        userEntry: UserEntry,
        isNewSession = false,
    ): Promise<void> {
        // Reset per-turn assistant entry tracking at the VERY START of runOneTurn — BEFORE any
        // model lookup, prompt build, or enhancement call that could throw — so an early turn
        // error on an inbox follow-up can never reuse the previous turn's deliveryId.
        runtime.lastTurnAssistantEntryId = undefined
        runtime.claimedUserEntryIds?.add(userEntry.id)
        if (userEntry.parentToolCallId) {
            const normalizedTc = normalizeToolCallId(userEntry.parentToolCallId)
            if (normalizedTc) runtime.claimedToolCallIds?.add(normalizedTc)
        }
        const record = this.agents.get(agentId)
        const config = record ? this.getConfig(record.parentSessionId, agentId) : null
        if (!record || !config) {
            throw new Error('Sub-agent runtime is not configured')
        }
        const model = this.resolveModel(record.modelId, config)
        const knownWindow = resolveKnownModelContextWindow(
            config.models,
            record.modelId,
            config.prepared.model,
        )
        if (knownWindow !== null) {
            this.resolvedContextWindows.set(agentId, knownWindow)
        } else {
            this.resolvedContextWindows.delete(agentId)
        }
        const { enabled, maxDepth } = this.getLimits(config)
        const currentDepth = record.depth ?? 1
        const canSpawnChildren = enabled && currentDepth < maxDepth

        const enhancement = config.prepared.systemPromptEnhancement
        const appliesToModel = isEnhancementAppliedToModel(enhancement, model.id)
        const isFreshSubAgentSession =
            isNewSession && !runtime.entries.some((entry) => entry.kind !== 'user')
        const useIndependentSubAgentEnhancement =
            appliesToModel &&
            enhancement?.alwaysEnhance === true &&
            typeof config.resolveSubAgentEnhancedPrompt === 'function'

        const rawDelegationTools =
            config.allTools && config.allTools.length > 0
                ? config.allTools
                : config.codingTools
        const effectiveTools = canSpawnChildren
            ? (useIndependentSubAgentEnhancement
                  ? subAgentToolsOnly(rawDelegationTools)
                  : rawDelegationTools)
            : codingToolsOnly(config.codingTools)

        const effectiveRolePrompt =
            record.rolePrompt ||
            this.findMatchingRole(record.roleId || record.name, config)?.description
        const effectiveRoleName =
            record.roleName ||
            this.findMatchingRole(record.roleId || record.name, config)?.name

        let cachedPromptBuild:
            | {
                  toolPreview: Awaited<ReturnType<typeof previewToolSetForPrompt>>
                  parts: SubAgentSystemPromptParts
              }
            | undefined
        const loadSubAgentPromptParts = async () => {
            if (cachedPromptBuild) return cachedPromptBuild
            const toolPreview = await previewToolSetForPrompt(effectiveTools, {
                sessionId: record.sessionId,
            })
            const extraGuidelines: string[] = []
            const extraPromptContents: SubAgentExtraPromptPart[] = []
            const systemPromptProviders = config.extensionRegistry?.getResourceProviders
                ? [...config.extensionRegistry.getResourceProviders('system-prompt', 'subagent')].sort(
                      (a: any, b: any) => (a?.order ?? 100) - (b?.order ?? 100),
                  )
                : []
            if (systemPromptProviders.length > 0) {
                const providerTools = toSystemPromptToolDescriptors(toolPreview.tools)
                const providerNestedTools = toSystemPromptToolDescriptors(toolPreview.nestedTools)
                const providerInput = {
                    cwd: config.prepared.projectCwd,
                    projectPath: config.prepared.projectCwd,
                    projectPaths:
                        config.prepared.projectPaths ??
                        (config.prepared.projectCwd ? [config.prepared.projectCwd] : []),
                    sessionId: record.sessionId,
                    agentTarget: 'subagent' as const,
                    agentDir: config.prepared.agentDir ?? '',
                    bridge: undefined,
                    tools: providerTools,
                    nestedTools: providerNestedTools,
                    language: config.prepared.language,
                    personality: config.prepared.personality,
                    worktreePolicy: config.prepared.worktreePolicy,
                    extensionRegistry: config.extensionRegistry,
                }
                for (const provider of systemPromptProviders) {
                    try {
                        const items = await provider.load(providerInput)
                        for (const item of items ?? []) {
                            if (!item || typeof item !== 'object') continue
                            const pItem = item as {
                                id?: unknown
                                guideline?: unknown
                                content?: unknown
                                order?: unknown
                            }
                            if (typeof pItem.guideline === 'string' && pItem.guideline.trim().length > 0) {
                                extraGuidelines.push(pItem.guideline.trim())
                            }
                            if (typeof pItem.content === 'string' && pItem.content.trim().length > 0) {
                                const partId =
                                    typeof pItem.id === 'string' && pItem.id.trim().length > 0
                                        ? pItem.id
                                        : provider.id
                                extraPromptContents.push({
                                    id: partId,
                                    content: pItem.content.trim(),
                                    order:
                                        typeof pItem.order === 'number'
                                            ? pItem.order
                                            : (provider.order ?? 100),
                                })
                            }
                        }
                    } catch {
                        // Fail-open so a broken system-prompt resource provider does not abort sub-agents.
                    }
                }
            }
            if (runtime.controller.signal.aborted) {
                const abortErr = new Error('Sub-agent aborted')
                abortErr.name = 'AbortError'
                throw abortErr
            }
            const parts = buildSubAgentSystemPromptParts(
                config.prepared,
                toolPreview.tools,
                record.name,
                {
                    extensionRegistry: config.extensionRegistry,
                    nestedTools: toolPreview.nestedTools,
                    extraGuidelines,
                    extraPromptContents,
                    allowSubagents: canSpawnChildren,
                    roles: canSpawnChildren ? config.subagentsSettings?.roles : undefined,
                    currentRoleId: record.roleId,
                    currentRoleName: effectiveRoleName,
                },
            )
            cachedPromptBuild = { toolPreview, parts }
            return cachedPromptBuild
        }
        const resolvedEnhancedPrompt = !appliesToModel
            ? undefined
            : useIndependentSubAgentEnhancement
              ? await config.resolveSubAgentEnhancedPrompt!(
                    {
                        parentSessionId: record.parentSessionId,
                        childSessionId: record.sessionId,
                        model,
                        reasoningEffort: record.reasoningEffort,
                        isNewSession: isFreshSubAgentSession,
                        buildPromptContext: async () => {
                            const built = await loadSubAgentPromptParts()
                            const probeEntries = runtime.entries.some(
                                (entry) => entry.id === userEntry.id,
                            )
                                ? runtime.entries.slice()
                                : [...runtime.entries, userEntry]
                            return {
                                mutableCoreSystemPrompt: built.parts.mutableCoreSystemPrompt,
                                verbatimContextPrompt: built.parts.verbatimContextPrompt,
                                effectiveTools,
                                requiredToolNames: built.toolPreview.tools.map((t) => t.name),
                                entries: probeEntries,
                            }
                        },
                    },
                    runtime.controller.signal,
                )
              : config.resolveEnhancedSystemPrompt
                ? await config.resolveEnhancedSystemPrompt(
                      record.parentSessionId,
                      runtime.controller.signal,
                  )
                : config.getEnhancedSystemPrompt?.(record.parentSessionId)
        if (runtime.controller.signal.aborted) {
            const abortErr = new Error('Sub-agent aborted')
            abortErr.name = 'AbortError'
            throw abortErr
        }
        const hasEnhancedPrompt =
            typeof resolvedEnhancedPrompt === 'string' && resolvedEnhancedPrompt.trim().length > 0
        const mustRequireEnhancedPrompt =
            appliesToModel &&
            Boolean(enhancement?.enabled) &&
            (!useIndependentSubAgentEnhancement || isFreshSubAgentSession)
        if (mustRequireEnhancedPrompt && !hasEnhancedPrompt) {
            throw new Error('Enhanced system prompt is unavailable for sub-agent execution')
        }
        const trimmedRolePrompt = (effectiveRolePrompt || '').trim()
        const developerPrompt = hasEnhancedPrompt
            ? trimmedRolePrompt
                ? effectiveRoleName
                    ? `[${effectiveRoleName}]\n${trimmedRolePrompt}`
                    : trimmedRolePrompt
                : ''
            : buildSubAgentDeveloperPrompt(
                  effectiveRoleName,
                  effectiveRolePrompt,
              )
        let fallbackSystemPrompt: string | undefined
        if (!hasEnhancedPrompt) {
            fallbackSystemPrompt = (await loadSubAgentPromptParts()).parts.systemPrompt
        }

        const request: SubAgentRunRequest = {
            agentId,
            parentSessionId: record.parentSessionId,
            sessionId: record.sessionId,
            runId: this.generateId(),
            prepared: config.prepared,
            entries: runtime.entries.slice(),
            userEntry,
            model,
            reasoningEffort: record.reasoningEffort,
            speed: runtime.speed ?? config.prepared.speed,
            systemPrompt: hasEnhancedPrompt
                ? resolvedEnhancedPrompt!
                : fallbackSystemPrompt!,
            enhancedSystemPrompt: hasEnhancedPrompt ? resolvedEnhancedPrompt! : undefined,
            developerPrompt: developerPrompt || undefined,
            tools: effectiveTools,
            signal: runtime.controller.signal,
            // Do not pass the parent's live resolver: it could override child-specific settings.
        }

        const preTurnEntryIds = new Set(runtime.entries.map((entry) => entry.id))

        // Publish the same immutable speed passed to execution before streaming starts.
        this.patch(agentId, { speed: request.speed })
        let streamErrorMessage: string | undefined
        let streamAborted = false
        for await (const event of this.runChild(request)) {
            if (event.type === 'assistant-end') {
                const endedEntry =
                    event.entry?.kind === 'assistant' &&
                    event.entry.status !== 'streaming' &&
                    event.entry.stopReason !== 'pending' &&
                    !(
                        typeof event.entry.completedAt === 'number' &&
                        Number.isFinite(event.entry.completedAt)
                    )
                        ? { ...event.entry, completedAt: this.now() }
                        : event.entry
                const outboundEvent =
                    endedEntry === event.entry ? event : { ...event, entry: endedEntry }
                this.emitEvent(outboundEvent)
                runtime.entries = upsertEntry(runtime.entries, endedEntry)
                if (endedEntry?.kind === 'assistant' && endedEntry.id) {
                    runtime.lastTurnAssistantEntryId = endedEntry.id
                }
                if (
                    endedEntry?.kind === 'assistant' &&
                    (endedEntry.status === 'error' || endedEntry.stopReason === 'error')
                ) {
                    streamErrorMessage =
                        endedEntry.errorMessage?.trim() ||
                        streamErrorMessage ||
                        'Sub-agent turn failed'
                    streamAborted = false
                } else if (
                    endedEntry?.kind === 'assistant' &&
                    (endedEntry.status === 'aborted' || endedEntry.stopReason === 'aborted')
                ) {
                    streamAborted = true
                } else if (
                    endedEntry?.kind === 'assistant' &&
                    endedEntry.status === 'done'
                ) {
                    streamErrorMessage = undefined
                    streamAborted = false
                }
                continue
            }
            if (event.type === 'agent-end' && event.entries && !runtime.controller.signal.aborted) {
                const eventEntryIds = new Set(event.entries.map((entry: ConversationEntry) => entry.id))
                const pendingInboxEntries = runtime.inbox.filter(
                    (item): item is UserEntry =>
                        typeof item !== 'string' && !eventEntryIds.has(item.id),
                )
                this.emitEvent(
                    pendingInboxEntries.length > 0
                        ? { ...event, entries: [...event.entries, ...pendingInboxEntries] }
                        : event,
                )
            } else {
                this.emitEvent(event)
            }
            if (event.type === 'error') {
                streamErrorMessage =
                    typeof event.message === 'string' && event.message.trim().length > 0
                        ? event.message.trim()
                        : 'Sub-agent turn failed'
                streamAborted = false
            }
            if (event.type === 'aborted') {
                streamAborted = true
            }
            if (event.type === 'agent-end' && event.entries) {
                const stampedById = new Map<string, number>()
                for (const existing of runtime.entries) {
                    if (
                        existing.kind === 'assistant' &&
                        typeof existing.completedAt === 'number' &&
                        Number.isFinite(existing.completedAt)
                    ) {
                        stampedById.set(existing.id, existing.completedAt)
                    }
                }
                runtime.entries = event.entries.map((entry: any) => {
                    if (
                        entry?.kind === 'assistant' &&
                        !(
                            typeof entry.completedAt === 'number' &&
                            Number.isFinite(entry.completedAt)
                        )
                    ) {
                        const preserved = stampedById.get(entry.id)
                        if (preserved !== undefined) {
                            return { ...entry, completedAt: preserved }
                        }
                    }
                    return { ...entry }
                })
                if (!runtime.lastTurnAssistantEntryId && runtime.entries.length > 0) {
                    let lastIdx = runtime.entries.length - 1
                    while (lastIdx >= 0 && runtime.entries[lastIdx]?.kind === 'compaction') {
                        lastIdx -= 1
                    }
                    const lastEntry = lastIdx >= 0 ? runtime.entries[lastIdx] : undefined
                    if (
                        lastEntry?.kind === 'assistant' &&
                        lastEntry.id &&
                        !preTurnEntryIds.has(lastEntry.id)
                    ) {
                        runtime.lastTurnAssistantEntryId = lastEntry.id
                    }
                }
            }
        }

        const last = currentTurnAssistantText(runtime.entries)
        this.patch(agentId, {
            lastMessage: last.length > 0 ? last : undefined,
        })
        if (!runtime.controller.signal.aborted && streamAborted) {
            const abortErr = new Error('Sub-agent aborted')
            abortErr.name = 'AbortError'
            throw abortErr
        }
        if (!runtime.controller.signal.aborted && streamErrorMessage !== undefined) {
            throw new Error(streamErrorMessage)
        }
    }

    private resolveContextMetrics(
        agentId: string,
        entriesOverride?: readonly ConversationEntry[],
        options?: { inProgress?: boolean },
    ): SubAgentContextMetrics {
        const record = this.agents.get(agentId)
        const config = record ? this.getConfig(record.parentSessionId, agentId) : this.config
        const cachedWindow = this.resolvedContextWindows.get(agentId)
        const knownWindow =
            cachedWindow ??
            (record && config
                ? resolveKnownModelContextWindow(
                      config.models,
                      record.modelId,
                      config.prepared.model,
                  )
                : null)
        const entries = entriesOverride ?? this.runtimes.get(agentId)?.entries ?? []
        return resolveSubAgentContextMetrics(entries, knownWindow, options)
    }

    private async resolveContextMetricsWithFallback(
        agentId: string,
        config: SubAgentHostConfig | null,
    ): Promise<SubAgentContextMetrics> {
        const runtimeEntries = this.runtimes.get(agentId)?.entries
        if (runtimeEntries && runtimeEntries.length > 0) {
            return this.resolveContextMetrics(agentId, runtimeEntries)
        }
        const record = this.agents.get(agentId)
        if (record && config?.getEntries) {
            try {
                const loaded = await config.getEntries(record.sessionId)
                if (Array.isArray(loaded) && loaded.length > 0) {
                    return this.resolveContextMetrics(agentId, loaded)
                }
            } catch {
                // Fall back to empty entries when persisted history cannot be loaded.
            }
        }
        return this.resolveContextMetrics(agentId, [])
    }

    private resolveModel(
        modelId: string | undefined,
        config: SubAgentHostConfig | null,
    ): ModelCatalogEntry {
        if (!config) {
            throw new Error('Sub-agent runtime is not configured')
        }
        return resolveCatalogModel(config.models, modelId, config.prepared.model)
    }

    private finalizeRuntimeEntries(
        runtime: ChildRuntime,
        status: SubAgentStatus,
        completedAt: number,
    ): void {
        runtime.entries = runtime.entries.map((entry) => {
            if (
                entry.kind === 'assistant' &&
                (entry.status === 'streaming' || entry.stopReason === 'pending')
            ) {
                return {
                    ...entry,
                    status:
                        status === 'aborted'
                            ? ('aborted' as const)
                            : status === 'error'
                              ? ('error' as const)
                              : ('done' as const),
                    stopReason:
                        entry.stopReason === 'pending'
                            ? status === 'aborted'
                                ? ('aborted' as const)
                                : ('stop' as const)
                            : entry.stopReason,
                    completedAt: entry.completedAt ?? completedAt,
                }
            }
            return entry
        })
    }

    private makeUserEntry(sessionId: string, text: string): UserEntry {
        return {
            id: this.generateId(),
            sessionId,
            createdAt: this.now(),
            kind: 'user',
            content: [{ type: 'text', text }],
        }
    }

    private transitionToRunning(
        agentId: string,
        options?: {
            includeQueuedAsPaused?: boolean
            extraPatch?: Partial<Pick<SubAgentRecord, 'executionMode' | 'triggerOrigin'>>
        },
    ): void {
        const record = this.agents.get(agentId)
        if (!record) return
        const now = this.now()
        const wasIdle = options?.includeQueuedAsPaused
            ? record.status !== 'running'
            : record.status !== 'running' && record.status !== 'queued'
        let pauseDelta = 0
        if (wasIdle) {
            const stopTimestamp =
                typeof record.completedAt === 'number' && Number.isFinite(record.completedAt)
                    ? record.completedAt
                    : record.updatedAt
            pauseDelta = Math.max(0, now - stopTimestamp)
        }
        const currentPaused =
            typeof record.pausedMs === 'number' && Number.isFinite(record.pausedMs) && record.pausedMs > 0
                ? record.pausedMs
                : 0
        const nextPausedMs = currentPaused + pauseDelta

        this.patch(agentId, {
            ...(options?.extraPatch ?? {}),
            status: 'running',
            completedAt: undefined,
            ...(nextPausedMs > 0 ? { pausedMs: nextPausedMs } : {}),
        })
    }

    private patch(
        agentId: string,
        patch: Partial<
            Pick<
                SubAgentRecord,
                | 'status'
                | 'lastMessage'
                | 'errorMessage'
                | 'completedAt'
                | 'pausedMs'
                | 'speed'
                | 'executionMode'
                | 'triggerOrigin'
                | 'startHookState'
            >
        >,
    ): void {
        const current = this.agents.get(agentId)
        if (!current) return
        const next: SubAgentRecord = {
            ...current,
            ...patch,
            updatedAt: this.now(),
        }
        if (patch.completedAt === undefined && 'completedAt' in patch) {
            delete next.completedAt
        }
        if (patch.lastMessage === undefined && 'lastMessage' in patch) {
            delete next.lastMessage
        }
        if (next.status === 'running' || next.status === 'queued') {
            delete next.clearedAt
        }
        this.agents.set(agentId, next)
        this.emitState(next)
    }

    private async settleRejectedStartHookRecord(
        agentId: string,
        initialRecord: SubAgentRecord,
        options?: {
            config?: SubAgentHostConfig
            entries?: readonly ConversationEntry[]
            background?: boolean
            signal?: AbortSignal
        },
    ): Promise<'settled' | 'cancelled' | 'noop'> {
        const record = this.agents.get(agentId) ?? initialRecord
        if (record.status !== 'running' && record.status !== 'queued') {
            return 'noop'
        }
        const globalCancelEpochBefore = this.globalCancellationEpoch
        const parentCancelEpochBefore =
            this.cancellationEpochByParent.get(record.parentSessionId) ?? 0
        const agentCancelEpochBefore = this.cancellationEpochByAgent.get(agentId) ?? 0
        const isRejectedSettleCancelled = () => {
            const live = this.agents.get(agentId)
            return (
                !live ||
                live.status === 'aborted' ||
                this.globalCancellationEpoch !== globalCancelEpochBefore ||
                (this.cancellationEpochByParent.get(record.parentSessionId) ?? 0) !==
                    parentCancelEpochBefore ||
                (this.cancellationEpochByAgent.get(agentId) ?? 0) !== agentCancelEpochBefore ||
                Boolean(!options?.background && options?.signal?.aborted)
            )
        }
        while (true) {
            const existingInFlight = this.pendingRejectedSettlements.get(agentId)
            if (!existingInFlight) break
            await existingInFlight
            if (isRejectedSettleCancelled()) return 'cancelled'
            const afterWait = this.agents.get(agentId)
            if (!afterWait || (afterWait.status !== 'running' && afterWait.status !== 'queued')) {
                return 'settled'
            }
        }
        let outcome: 'settled' | 'cancelled' = 'settled'
        const work = (async () => {
            const liveRecord = this.agents.get(agentId) ?? record
            if (liveRecord.status !== 'running' && liveRecord.status !== 'queued') {
                return
            }
            const blockedMsg = liveRecord.errorMessage?.trim() || 'Subagent blocked by hook'
            const settleConfig =
                options?.config ?? this.getConfig(liveRecord.parentSessionId, agentId)
            let existingEntries: ConversationEntry[] = options?.entries ? [...options.entries] : []
            if (existingEntries.length === 0 && settleConfig?.getEntries) {
                try {
                    const loaded = await settleConfig.getEntries(liveRecord.sessionId)
                    if (Array.isArray(loaded)) {
                        existingEntries = [...loaded]
                    }
                } catch {
                    // Best-effort cleanup of lingering user entries before writing terminal error
                }
            }
            if (isRejectedSettleCancelled()) {
                outcome = 'cancelled'
                return
            }
            for (const entry of existingEntries) {
                if (entry.kind === 'user') {
                    this.emitUserEntryRemoved(liveRecord.sessionId, entry.id, { force: true })
                }
            }
            const blockedCompletedAt = liveRecord.completedAt ?? this.now()
            const blockedEntryId = `hook-rejected-${agentId}`
            const existingErrEntry = existingEntries.find(
                (e) =>
                    e.kind === 'assistant' &&
                    (e.status === 'error' || e.stopReason === 'error'),
            )
            const effectiveEntryId = existingErrEntry?.id ?? blockedEntryId
            if (!existingErrEntry) {
                const blockedRunId = `hook-rejected-${blockedEntryId}`
                const blockedErrorEntry: AssistantEntry = {
                    id: blockedEntryId,
                    sessionId: liveRecord.sessionId,
                    kind: 'assistant',
                    createdAt: blockedCompletedAt,
                    completedAt: blockedCompletedAt,
                    status: 'error',
                    stopReason: 'error',
                    errorMessage: blockedMsg,
                    content: [],
                }
                this.emitEvent({
                    type: 'agent-start',
                    sessionId: liveRecord.sessionId,
                    runId: blockedRunId,
                })
                this.emitEvent({
                    type: 'assistant-end',
                    sessionId: liveRecord.sessionId,
                    runId: blockedRunId,
                    entry: blockedErrorEntry,
                })
                this.emitEvent({
                    type: 'agent-end',
                    sessionId: liveRecord.sessionId,
                    runId: blockedRunId,
                    entries: [blockedErrorEntry],
                })
            }
            const isAsyncRejected =
                liveRecord.executionMode === 'async' || settleConfig?.executionMode === 'async'
            const settledEvent = isAsyncRejected
                ? this.buildAsyncSettledEvent(agentId, liveRecord.createdAt, {
                      status: 'error',
                      overrideError: blockedMsg,
                      completedAt: blockedCompletedAt,
                      deliveryId: buildSubAgentTurnDeliveryId(agentId, effectiveEntryId),
                  })
                : null
            const durablePersisted = await this.recordAsyncSettledEvent(settledEvent)
            if (isRejectedSettleCancelled()) {
                this.cancelAsyncSettledEvent(settledEvent)
                outcome = 'cancelled'
                return
            }
            if (durablePersisted) {
                this.patch(agentId, {
                    status: 'error',
                    errorMessage: blockedMsg,
                    completedAt: blockedCompletedAt,
                })
                this.dispatchAsyncSettledEvent(settledEvent)
            }
            this.drainQueue()
        })()
        this.pendingRejectedSettlements.set(agentId, work)
        try {
            await work
        } finally {
            if (this.pendingRejectedSettlements.get(agentId) === work) {
                this.pendingRejectedSettlements.delete(agentId)
            }
        }
        return outcome
    }

    private isStartHookRejected(agentId: string, record?: SubAgentRecord): boolean {
        const target = record ?? this.agents.get(agentId)
        return this.hookRejectedAgentIds.has(agentId) || target?.startHookState === 'rejected'
    }

    private async evaluateStartHook(params: {
        agentId: string
        name: string
        modelId: string
        parentSessionId: string
        config: SubAgentHostConfig
        signal: AbortSignal
        isCancelled: () => boolean
    }): Promise<{ aborted: true } | { aborted: false; continue: boolean; stopReason?: string }> {
        const hookPromise = HookProvider.execute(
            'SubagentStart',
            {
                event: 'SubagentStart',
                sessionId: params.parentSessionId,
                payload: {
                    hook_event_name: 'SubagentStart',
                    session_id: params.parentSessionId,
                    cwd: params.config.prepared.projectCwd ?? '',
                    model: params.modelId,
                    permission_mode: 'default',
                    agent_id: params.agentId,
                    agent_type: params.name,
                    subagent_id: params.agentId,
                    name: params.name,
                },
                signal: params.signal,
            },
            {
                hooks: params.config.prepared?.generationSnapshot?.hooks,
                extensionRegistry: params.config.extensionRegistry,
                abortOnSignal: true,
            },
        )
        hookPromise.catch(() => {})
        const race = await new Promise<
            | { aborted: true }
            | { aborted: false; outcome: Awaited<typeof hookPromise> }
        >((resolve, reject) => {
            if (params.isCancelled() || params.signal.aborted) {
                resolve({ aborted: true })
                return
            }
            const onAbort = () => resolve({ aborted: true })
            params.signal.addEventListener('abort', onAbort, { once: true })
            hookPromise.then(
                (outcome) => {
                    params.signal.removeEventListener('abort', onAbort)
                    resolve({ aborted: false, outcome })
                },
                (err) => {
                    params.signal.removeEventListener('abort', onAbort)
                    reject(err)
                },
            )
        })
        if (race.aborted || params.isCancelled() || params.signal.aborted) {
            return { aborted: true }
        }
        return {
            aborted: false,
            continue: race.outcome.continue,
            stopReason: race.outcome.stopReason,
        }
    }

    private bumpParentCancellationEpoch(parentSessionId: string): void {
        if (!parentSessionId) return
        this.cancellationEpochByParent.set(
            parentSessionId,
            (this.cancellationEpochByParent.get(parentSessionId) ?? 0) + 1,
        )
    }

    private getTurnEpoch(agentId: string): number {
        return this.turnEpochByAgent.get(agentId) ?? 0
    }

    private bumpTurnEpoch(agentId: string): number {
        const next = this.getTurnEpoch(agentId) + 1
        this.turnEpochByAgent.set(agentId, next)
        return next
    }

    private bumpAgentCancellationEpoch(agentId: string): void {
        if (!agentId) return
        this.cancellationEpochByAgent.set(
            agentId,
            (this.cancellationEpochByAgent.get(agentId) ?? 0) + 1,
        )
    }

    private indexAcceptedSendToolCallsFromEntries(
        agentId: string,
        entries: readonly ConversationEntry[],
    ): void {
        for (const entry of entries) {
            if (entry.kind === 'user' && entry.parentToolCallId) {
                this.markAcceptedSendToolCall(agentId, normalizeToolCallId(entry.parentToolCallId))
            }
        }
    }

    private pruneDuplicateInboxAgainstEntries(
        childSessionId: string,
        inbox: (UserEntry | string)[],
        entries: ConversationEntry[],
    ): void {
        if (inbox.length === 0 || entries.length === 0) return
        for (let i = inbox.length - 1; i >= 0; i -= 1) {
            const item = inbox[i]
            if (!item || typeof item === 'string' || !item.parentToolCallId) continue
            const normalized = normalizeToolCallId(item.parentToolCallId)
            if (!normalized) continue
            const hasDistinctPriorMatch = entries.some(
                (e) =>
                    e.kind === 'user' &&
                    e.id !== item.id &&
                    e.parentToolCallId &&
                    normalizeToolCallId(e.parentToolCallId) === normalized,
            )
            if (hasDistinctPriorMatch) {
                inbox.splice(i, 1)
                const dupIdx = entries.findIndex((e) => e.id === item.id)
                if (dupIdx !== -1) {
                    entries.splice(dupIdx, 1)
                }
                this.emitUserEntryRemoved(childSessionId, item.id)
            }
        }
    }

    private markAcceptedSendToolCall(agentId: string, normalizedToolCallId?: string): void {
        if (!normalizedToolCallId) return
        let set = this.acceptedSendToolCallIds.get(agentId)
        if (!set) {
            set = new Set<string>()
            this.acceptedSendToolCallIds.set(agentId, set)
        }
        set.add(normalizedToolCallId)
    }

    private unmarkAcceptedSendToolCall(agentId: string, normalizedToolCallId?: string): void {
        if (!normalizedToolCallId) return
        // Never revoke a toolCallId still claimed by an active/resumed original entry (e.g. when
        // a duplicate replay copy fails flush while the original committed entry is already executing).
        const runtime = this.runtimes.get(agentId)
        const pending = this.pendingStarts.get(agentId)
        if (
            runtime?.claimedToolCallIds?.has(normalizedToolCallId) ||
            pending?.claimedToolCallIds?.has(normalizedToolCallId)
        ) {
            return
        }
        const set = this.acceptedSendToolCallIds.get(agentId)
        if (!set) return
        set.delete(normalizedToolCallId)
        if (set.size === 0) {
            this.acceptedSendToolCallIds.delete(agentId)
        }
    }

    private findUserEntryByToolCallId(
        entries: readonly ConversationEntry[] | undefined,
        normalizedToolCallId: string,
    ): { entry: UserEntry; index: number } | null {
        if (!entries || !normalizedToolCallId) return null
        for (let i = entries.length - 1; i >= 0; i -= 1) {
            const entry = entries[i]
            if (
                entry?.kind === 'user' &&
                entry.parentToolCallId &&
                normalizeToolCallId(entry.parentToolCallId) === normalizedToolCallId
            ) {
                return { entry, index: i }
            }
        }
        return null
    }

    private hasAcceptedSendToolCall(
        agentId: string,
        normalizedToolCallId: string,
        entries?: readonly ConversationEntry[],
    ): boolean {
        if (this.acceptedSendToolCallIds.get(agentId)?.has(normalizedToolCallId)) {
            return true
        }
        const runtime = this.runtimes.get(agentId)
        if (runtime?.claimedToolCallIds?.has(normalizedToolCallId)) {
            return true
        }
        if (
            runtime?.inbox.some(
                (item) =>
                    typeof item !== 'string' &&
                    item.parentToolCallId &&
                    normalizeToolCallId(item.parentToolCallId) === normalizedToolCallId,
            )
        ) {
            return true
        }
        const pending = this.pendingStarts.get(agentId)
        if (pending?.claimedToolCallIds?.has(normalizedToolCallId)) {
            return true
        }
        if (
            pending?.inbox.some(
                (item) =>
                    typeof item !== 'string' &&
                    item.parentToolCallId &&
                    normalizeToolCallId(item.parentToolCallId) === normalizedToolCallId,
            )
        ) {
            return true
        }
        return this.findUserEntryByToolCallId(entries ?? runtime?.entries, normalizedToolCallId) !== null
    }

    private turnAssistantTextAfter(
        entries: readonly ConversationEntry[],
        userIndex: number,
    ): string {
        let endIdx = entries.length
        for (let i = userIndex + 1; i < entries.length; i += 1) {
            if (entries[i]?.kind === 'user') {
                endIdx = i
                break
            }
        }
        return currentTurnAssistantText(entries.slice(userIndex, endIdx))
    }

    private emitState(changed?: SubAgentRecord): void {
        let snapshot: SubAgentRecord[] | undefined
        for (const listener of this.listeners) {
            if (listener.stateMode === 'upserts') {
                if (changed) listener.onStateChange([cloneRecord(changed)])
                continue
            }
            snapshot ??= this.list()
            listener.onStateChange(snapshot)
        }
    }

    private emitEvent(event: any): void {
        if (!this.isTrackedSession(event.sessionId)) return
        for (const listener of this.listeners) {
            listener.onEvent?.(event)
        }
    }

    private waitForInitialHydrationOrAbort(
        runtime: ChildRuntime,
        callerSignal?: AbortSignal,
    ): Promise<'ready' | 'aborted'> {
        if (!runtime.hydratingInitialEntries || !runtime.initialHydrationPromise) {
            return Promise.resolve(
                runtime.controller.signal.aborted || callerSignal?.aborted ? 'aborted' : 'ready',
            )
        }
        if (runtime.controller.signal.aborted || callerSignal?.aborted) {
            return Promise.resolve('aborted')
        }
        return new Promise<'ready' | 'aborted'>((resolve) => {
            let settled = false
            const done = (outcome: 'ready' | 'aborted') => {
                if (settled) return
                settled = true
                runtime.controller.signal.removeEventListener('abort', onAbort)
                callerSignal?.removeEventListener('abort', onAbort)
                resolve(outcome)
            }
            const onAbort = () => done('aborted')
            runtime.controller.signal.addEventListener('abort', onAbort, { once: true })
            callerSignal?.addEventListener('abort', onAbort, { once: true })
            void runtime.initialHydrationPromise!.then(() => {
                done(
                    runtime.controller.signal.aborted || callerSignal?.aborted
                        ? 'aborted'
                        : 'ready',
                )
            })
        })
    }

    private async enqueueLiveAsyncUserEntry(
        record: SubAgentRecord,
        runtime: ChildRuntime,
        userEntry: UserEntry,
        normalizedToolCallId: string | undefined,
        callerSignal: AbortSignal | undefined,
    ): Promise<'queued' | 'aborted' | 'closed' | 'persist-failed'> {
        if (runtime.hydratingInitialEntries && runtime.initialHydrationPromise) {
            const waitOutcome = await this.waitForInitialHydrationOrAbort(runtime, callerSignal)
            if (waitOutcome === 'aborted' || runtime.controller.signal.aborted || callerSignal?.aborted) {
                return 'aborted'
            }
            if (!runtime.running || runtime.acceptingInbox === false) {
                return 'closed'
            }
            if (
                normalizedToolCallId &&
                (this.hasAcceptedSendToolCall(record.id, normalizedToolCallId, runtime.entries) ||
                    runtime.claimedToolCallIds?.has(normalizedToolCallId) ||
                    runtime.inbox.some(
                        (item) =>
                            typeof item !== 'string' &&
                            item.parentToolCallId &&
                            normalizeToolCallId(item.parentToolCallId) === normalizedToolCallId,
                    ))
            ) {
                return 'queued'
            }
        }
        this.markAcceptedSendToolCall(record.id, normalizedToolCallId)
        const persisted = await this.emitUserEntryDurable(userEntry)
        if (!persisted) {
            this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
            return 'persist-failed'
        }
        if (runtime.controller.signal.aborted || callerSignal?.aborted) {
            this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
            return 'aborted'
        }
        if (!runtime.running || runtime.acceptingInbox === false) {
            this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
            return 'closed'
        }
        runtime.inbox.push(userEntry)
        return 'queued'
    }

    private async enqueuePendingStartAsyncUserEntry(
        record: SubAgentRecord,
        pendingStart: NonNullable<ReturnType<SubAgentHost['pendingStarts']['get']>>,
        userEntry: UserEntry,
        normalizedToolCallId: string | undefined,
        callerSignal: AbortSignal | undefined,
    ): Promise<'queued' | 'aborted' | 'rejected' | 'closed' | 'persist-failed'> {
        this.markAcceptedSendToolCall(record.id, normalizedToolCallId)
        const persisted = await this.emitUserEntryDurable(userEntry)
        if (!persisted) {
            this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
            return 'persist-failed'
        }
        if (pendingStart.rejecting || this.isStartHookRejected(record.id, this.agents.get(record.id) ?? record)) {
            this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
            return 'rejected'
        }
        if (pendingStart.cancelled || callerSignal?.aborted) {
            this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
            return 'aborted'
        }
        if (pendingStart.runtimeAttached) {
            const attached = this.runtimes.get(record.id)
            const sameEntryClaimed = Boolean(
                pendingStart.claimedUserEntryIds?.has(userEntry.id) ||
                    attached?.claimedUserEntryIds?.has(userEntry.id) ||
                    attached?.entries.some((e) => e.id === userEntry.id) ||
                    attached?.inbox.some(
                        (item) => typeof item !== 'string' && item.id === userEntry.id,
                    ),
            )
            if (sameEntryClaimed) {
                // Cold resume already picked up this EXACT committed entry ID after flush succeeded:
                // keep it untouched in formal history and acknowledge without duplicating.
                return 'queued'
            }
            const duplicateToolCallClaimed = Boolean(
                normalizedToolCallId &&
                    (pendingStart.claimedToolCallIds?.has(normalizedToolCallId) ||
                        attached?.claimedToolCallIds?.has(normalizedToolCallId) ||
                        attached?.entries.some(
                            (e) =>
                                e.kind === 'user' &&
                                e.id !== userEntry.id &&
                                e.parentToolCallId &&
                                normalizeToolCallId(e.parentToolCallId) === normalizedToolCallId,
                        ) ||
                        attached?.inbox.some(
                            (item) =>
                                typeof item !== 'string' &&
                                item.id !== userEntry.id &&
                                item.parentToolCallId &&
                                normalizeToolCallId(item.parentToolCallId) === normalizedToolCallId,
                        )),
            )
            if (duplicateToolCallClaimed) {
                // Replay with same toolCallId but a distinct newly emitted entry ID:
                // drop only the duplicate replay copy and acknowledge without re-executing.
                this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
                return 'queued'
            }
            if (attached?.controller.signal.aborted) {
                this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
                this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
                return 'aborted'
            }
            if (attached?.running && attached.acceptingInbox !== false) {
                attached.claimedUserEntryIds?.add(userEntry.id)
                if (normalizedToolCallId) {
                    attached.claimedToolCallIds?.add(normalizedToolCallId)
                }
                attached.inbox.push(userEntry)
                return 'queued'
            }
            this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
            return 'closed'
        }
        if (
            pendingStart.settled ||
            pendingStart.acceptingInbox === false ||
            this.pendingStarts.get(record.id) !== pendingStart
        ) {
            this.unmarkAcceptedSendToolCall(record.id, normalizedToolCallId)
            this.emitUserEntryRemoved(record.sessionId, userEntry.id, { force: true })
            return 'closed'
        }
        pendingStart.inbox.push(userEntry)
        return 'queued'
    }

    private emitUserEntry(entry: UserEntry): void {
        if (!this.isTrackedSession(entry.sessionId)) return
        for (const listener of this.listeners) {
            const res = listener.onUserEntry?.(entry)
            if (res && typeof (res as Promise<unknown>).catch === 'function') {
                void (res as Promise<unknown>).catch(() => {})
            }
        }
    }

    private filterCommittedResumeEntries(
        entries: readonly ConversationEntry[],
    ): ConversationEntry[] {
        return entries.filter(
            (e) =>
                e.kind !== 'user' ||
                (!this.inFlightDurableUserEntryIds.has(e.id) &&
                    !this.rolledBackDurableUserEntryIds.has(e.id)),
        )
    }

    private partitionCommittedEntriesForFollowUp(
        childSessionId: string,
        loaded: readonly ConversationEntry[],
        existingInbox: (UserEntry | string)[],
        excludeUserEntryIds: readonly (string | undefined)[],
        excludeToolCallIds?: readonly (string | undefined)[],
    ): { executedPrefix: ConversationEntry[]; recoveredPendingQueue: UserEntry[] } {
        const committed = this.filterCommittedResumeEntries(loaded)
        const excludedIdSet = new Set(
            excludeUserEntryIds.filter(
                (id): id is string => typeof id === 'string' && id.length > 0,
            ),
        )
        const executedPrefix: ConversationEntry[] = []
        const rawPending: UserEntry[] = []
        for (const entry of committed) {
            if (excludedIdSet.has(entry.id)) {
                continue
            }
            if (entry.kind === 'user' && entry.pendingStatus) {
                rawPending.push(entry)
            } else {
                executedPrefix.push(entry)
            }
        }
        const seenToolCallIds = new Set<string>()
        for (const tc of excludeToolCallIds ?? []) {
            const ntc = normalizeToolCallId(tc)
            if (ntc) seenToolCallIds.add(ntc)
        }
        for (const entry of executedPrefix) {
            if (entry.kind === 'user' && entry.parentToolCallId) {
                const ntc = normalizeToolCallId(entry.parentToolCallId)
                if (ntc) seenToolCallIds.add(ntc)
            }
        }
        const inboxEntryIds = new Set<string>()
        for (const item of existingInbox) {
            if (typeof item !== 'string') {
                inboxEntryIds.add(item.id)
            }
        }
        const recoveredPendingQueue: UserEntry[] = []
        for (const pendingEntry of rawPending) {
            if (excludedIdSet.has(pendingEntry.id) || inboxEntryIds.has(pendingEntry.id)) {
                continue
            }
            const ntc = pendingEntry.parentToolCallId
                ? normalizeToolCallId(pendingEntry.parentToolCallId)
                : undefined
            if (ntc) {
                if (seenToolCallIds.has(ntc)) {
                    this.emitUserEntryRemoved(childSessionId, pendingEntry.id)
                    continue
                }
                seenToolCallIds.add(ntc)
            }
            recoveredPendingQueue.push(pendingEntry)
        }
        // Prune any duplicate replay already sitting in existingInbox whose normalized parentToolCallId
        // matches an entry in executedPrefix or recoveredPendingQueue (preferring the original disk copy).
        this.pruneDuplicateInboxAgainstEntries(childSessionId, existingInbox, [
            ...executedPrefix,
            ...recoveredPendingQueue,
        ])
        return { executedPrefix, recoveredPendingQueue }
    }

    private markRolledBackDurableUserEntry(entryId: string): void {
        this.rolledBackDurableUserEntryIds.add(entryId)
    }

    private async emitUserEntryDurable(entry: UserEntry): Promise<boolean> {
        if (!this.isTrackedSession(entry.sessionId)) return true
        this.inFlightDurableUserEntryIds.add(entry.id)
        try {
            const pending: Promise<void>[] = []
            for (const listener of this.listeners) {
                try {
                    const res = listener.onUserEntry?.(entry)
                    if (res && typeof (res as Promise<void>).then === 'function') {
                        pending.push(res as Promise<void>)
                    }
                } catch {
                    this.markRolledBackDurableUserEntry(entry.id)
                    return false
                }
            }
            if (pending.length === 0) return true
            try {
                await Promise.all(pending)
                return true
            } catch {
                this.markRolledBackDurableUserEntry(entry.id)
                return false
            }
        } finally {
            this.inFlightDurableUserEntryIds.delete(entry.id)
        }
    }

    private emitUserEntryRemoved(
        sessionId: string,
        entryId: string,
        options?: { force?: boolean },
    ): void {
        this.markRolledBackDurableUserEntry(entryId)
        if (!this.isTrackedSession(sessionId)) return
        for (const listener of this.listeners) {
            listener.onUserEntryRemoved?.(sessionId, entryId, options)
        }
    }

    private resolveTurnDeliveryId(agentId: string, explicitDeliveryId?: string): string {
        if (explicitDeliveryId) return explicitDeliveryId
        const turnAssistantEntryId = this.runtimes.get(agentId)?.lastTurnAssistantEntryId
        if (turnAssistantEntryId) {
            return buildSubAgentTurnDeliveryId(agentId, turnAssistantEntryId)
        }
        return this.generateId()
    }

    private buildAsyncSettledEvent(
        agentId: string,
        startedAt: number,
        options?: {
            status?: 'completed' | 'error'
            overrideError?: string
            overrideResultText?: string
            previousLastMessage?: string
            completedAt?: number
            deliveryId?: string
        },
    ): SubAgentAsyncSettledEvent | null {
        const record = this.agents.get(agentId)
        if (!record) return null
        const status = options?.status ?? record.status
        if (status !== 'completed' && status !== 'error') {
            return null
        }
        const contextMetrics = this.resolveContextMetrics(agentId)
        const currentLast = record.lastMessage?.trim() ?? ''
        const prevLast = options?.previousLastMessage?.trim() ?? ''
        let resultText: string
        if (status === 'error') {
            // Never report a previous completed turn's lastMessage as the error output of a failed turn.
            const primaryError =
                options?.overrideError?.trim() ||
                record.errorMessage?.trim() ||
                (record.name + ' failed')
            const hasFreshPartialOutput = currentLast.length > 0 && currentLast !== prevLast
            resultText = hasFreshPartialOutput
                ? 'Error: ' + primaryError + '\n\nPartial output:\n' + currentLast
                : primaryError
        } else {
            const resolvedCompletedText = options?.overrideResultText?.trim() || currentLast
            resultText =
                resolvedCompletedText.length > 0
                    ? resolvedCompletedText
                    : (record.name + ' finished without a text reply')
        }
        return {
            deliveryId: this.resolveTurnDeliveryId(record.id, options?.deliveryId),
            parentSessionId: record.parentSessionId,
            agentId: record.id,
            agentName: record.name,
            ...(record.roleName ? { roleName: record.roleName } : {}),
            modelId: record.modelId,
            status,
            resultText,
            contextMetrics,
            startedAt,
            completedAt: options?.completedAt ?? record.completedAt ?? this.now(),
            triggerOrigin: record.triggerOrigin === 'internal' ? 'internal' : 'user',
        }
    }

    private async recordAsyncSettledEvent(event: SubAgentAsyncSettledEvent | null): Promise<boolean> {
        if (!event) return true
        const pending: Array<Promise<void>> = []
        let syncFailed = false
        for (const listener of this.listeners) {
            try {
                const res = listener.onAsyncAgentDurableRecord?.(event)
                if (res && typeof (res as Promise<void>).then === 'function') {
                    pending.push(res as Promise<void>)
                }
            } catch (err) {
                syncFailed = true
                console.error('[SubAgentHost] Error in onAsyncAgentDurableRecord listener:', err)
            }
        }
        if (pending.length === 0) {
            return !syncFailed
        }
        const settled = await Promise.allSettled(pending)
        let asyncFailed = false
        for (const item of settled) {
            if (item.status === 'rejected') {
                asyncFailed = true
                console.error(
                    '[SubAgentHost] Async error in onAsyncAgentDurableRecord listener:',
                    item.reason,
                )
            }
        }
        return !syncFailed && !asyncFailed
    }

    private cancelAsyncSettledEvent(event: SubAgentAsyncSettledEvent | null): void {
        if (!event) return
        for (const listener of this.listeners) {
            try {
                listener.onAsyncAgentDurableCancel?.(event)
            } catch (err) {
                console.error('[SubAgentHost] Error in onAsyncAgentDurableCancel listener:', err)
            }
        }
    }

    private dispatchAsyncSettledEvent(event: SubAgentAsyncSettledEvent | null): void {
        if (!event) return
        for (const listener of this.listeners) {
            try {
                listener.onAsyncAgentSettled?.(event)
            } catch (err) {
                console.error('[SubAgentHost] Error in onAsyncAgentSettled listener:', err)
            }
        }
    }
}

function upsertEntry(
    entries: ConversationEntry[],
    entry: ConversationEntry,
): ConversationEntry[] {
    const index = entries.findIndex((item) => item.id === entry.id)
    if (index === -1) {
        return [...entries, entry]
    }
    const next = entries.slice()
    next[index] = entry
    return next
}

function errorMessageOf(error: unknown): string {
    if (error instanceof Error && error.message) return error.message
    return String(error ?? 'sub-agent error')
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

function isAbortError(error: unknown): boolean {
    if (!error) return false
    if (error instanceof DOMException && error.name === 'AbortError') return true
    if (error instanceof Error) {
        return error.name === 'AbortError' || /abort/i.test(error.message)
    }
    return false
}
