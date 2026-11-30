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
} from '../agent/agentLoop'
import {
    previewToolSetForPrompt,
    toSystemPromptToolDescriptors,
} from '../agent/toolSetPreview'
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

export interface SubAgentHostListener {
    onStateChange(agents: readonly SubAgentRecord[]): void
    onEvent?(event: any): void
    onUserEntry?(entry: UserEntry): void
}

export interface SubAgentRunRequest {
    agentId: string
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
    inbox: (UserEntry | string)[]
    entries: ConversationEntry[]
    running: boolean
    runChain: Promise<void>
    hydratingInitialEntries?: boolean
    deferredInboxIds?: Set<string>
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
    return levels[0]?.requestValue ?? levels[0]?.id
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

    return {
        ...fallback,
        id: requested,
        label: requested,
    }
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
            cancelled: boolean
            abortStart: () => void
            completion: Promise<ReturnType<typeof textResult>>
            resolveCompletion: (result: ReturnType<typeof textResult>) => void
            settled: boolean
        }
    >()
    private readonly resolvedContextWindows = new Map<string, number>()
    private readonly listeners = new Set<SubAgentHostListener>()
    private readonly slotWaiters: Array<{
        agentId: string
        parentSessionId: string
        createdAt: number
        signal?: AbortSignal
        resolve: () => void
        reject: (error: any) => void
    }> = []

    private config: SubAgentHostConfig | null = null
    private parent: SubAgentParentContext | null = null
    private readonly configsByParentSession = new Map<string, SubAgentHostConfig>()
    private readonly parentsBySession = new Map<string, SubAgentParentContext>()

    constructor(deps: SubAgentHostDependencies) {
        this.generateId = deps.generateId
        this.now = deps.now
        this.runChild = deps.run
    }

    private getConfig(parentSessionId?: string): SubAgentHostConfig | null {
        if (parentSessionId) {
            const scoped = this.configsByParentSession.get(parentSessionId)
            if (scoped) return scoped
        }
        return this.config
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

    private getRunningCounts(parentSessionId: string): { runningGlobal: number; runningSession: number } {
        let runningGlobal = 0
        let runningSession = 0
        for (const record of this.agents.values()) {
            if (record.status === 'running') {
                runningGlobal += 1
                if (record.parentSessionId === parentSessionId) {
                    runningSession += 1
                }
            }
        }
        return { runningGlobal, runningSession }
    }

    private async waitForSlot(agentId: string, parentSessionId: string, signal?: AbortSignal): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const waiter = {
                agentId,
                parentSessionId,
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
                    }
                    this.patch(agentId, { status: 'aborted', completedAt: this.now() })
                    reject(new Error('Subagent aborted while queued'))
                }
                if (signal.aborted) {
                    onAbort()
                    return
                }
                signal.addEventListener('abort', onAbort, { once: true })
            }

            this.slotWaiters.push(waiter)
            this.slotWaiters.sort((a, b) => a.createdAt - b.createdAt)
        })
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
                this.getConfig(candidate.parentSessionId),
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
        const scopedSessionId = parentSessionId?.trim()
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
        listener.onStateChange(this.list())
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
            this.agents.set(record.id, {
                ...record,
                depth: typeof record.depth === 'number' ? record.depth : (record.parentAgentId ? 2 : 1),
                status: record.status,
            })
        }
        for (const [id, active] of activeAgents) {
            if (!this.agents.has(id)) {
                this.agents.set(id, active)
            }
        }
        this.emitState()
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
            this.teardownRuntime(record.id)
            this.agents.delete(record.id)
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

        if (existingAgent) {
            const existingId = existingAgent.id
            const existingName = existingAgent.name
            const pendingStart = this.pendingStarts.get(existingId)
            if (pendingStart) {
                return pendingStart.completion
            }
            const runtime = this.runtimes.get(existingId)
            if (runtime?.running) {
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
            if (existingAgent.status === 'completed' && existingAgent.lastMessage) {
                const metrics = await this.resolveContextMetricsWithFallback(existingId, config)
                return textResult(
                    formatAgentResult(
                        existingName,
                        existingId,
                        existingAgent.lastMessage,
                        metrics,
                    ),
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

            let childEntries: ConversationEntry[] = []
            if (config.getEntries) {
                try {
                    const loaded = await config.getEntries(existingAgent.sessionId)
                    if (Array.isArray(loaded)) {
                        childEntries = loaded
                    }
                } catch {
                    // ignore
                }
            }

            return this.resumeSubAgent(existingId, {
                signal: options.signal,
                entries: childEntries.length > 0 ? childEntries : undefined,
                initialPrompt: trimmed,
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
        const dynamicParentEffort = resolveDynamicReasoningEffort(
            prepared.reasoningEffort,
            prepared.model,
            this.getParentContext(parentSessionId)?.getRuntimeSettings,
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

        const record: SubAgentRecord = {
            id,
            name,
            color: appearance.color,
            icon: appearance.icon,
            parentSessionId,
            sessionId: id,
            modelId: model.id,
            reasoningEffort,
            status: isOverLimit ? 'queued' : 'running',
            depth,
            parentAgentId: parentAgent?.id,
            createdAt: this.now(),
            updatedAt: this.now(),
            parentToolCallId: options.toolCallId,
            roleId,
            roleName,
            rolePrompt,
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
        const unlinkStartAbort = linkAbortSignals(options.signal, startAbortController)
        let resolveCompletion!: (result: ReturnType<typeof textResult>) => void
        const completion = new Promise<ReturnType<typeof textResult>>((resolve) => {
            resolveCompletion = resolve
        })
        const pendingStart = {
            inbox: [] as (UserEntry | string)[],
            runtimeAttached: false,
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
        this.pendingStarts.set(id, pendingStart)
        this.agents.set(id, record)
        this.emitState()
        this.emitUserEntry(userEntry)

        const finishSpawn = (
            result: ReturnType<typeof textResult>,
        ): ReturnType<typeof textResult> => {
            this.settlePendingStart(id, result, pendingStart)
            return result
        }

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
                this.patch(id, {
                    status: 'error',
                    errorMessage: stopMsg,
                    completedAt: this.now(),
                })
                this.drainQueue()
                return finishSpawn(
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
            }

            try {
                await this.runUntilIdle(id, userEntry, options.signal, { isNewSession: true })
            } catch (error) {
                const current = this.agents.get(id)
                const errorMsg = errorMessageOf(error)
                this.patch(id, {
                    status: 'error',
                    errorMessage: errorMsg,
                    completedAt: current?.completedAt ?? this.now(),
                })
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
                        signal: options.signal,
                    },
                    {
                        hooks: prepared?.generationSnapshot?.hooks,
                        extensionRegistry: config.extensionRegistry,
                    },
                )
                return errorResult
            } finally {
                this.drainQueue()
            }

            const final = this.agents.get(id)
            const terminalResult = this.formatTerminalAgentResult(
                name,
                id,
                `${name} finished without a text reply`,
            )
            this.settlePendingStart(id, terminalResult, pendingStart)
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
                    signal: options.signal,
                },
                {
                    hooks: prepared?.generationSnapshot?.hooks,
                    extensionRegistry: config.extensionRegistry,
                },
            )
            return terminalResult
        } catch (unexpectedError) {
            const errorMsg = errorMessageOf(unexpectedError)
            if (this.pendingStarts.get(id) === pendingStart) {
                const current = this.agents.get(id)
                if (current && (current.status === 'running' || current.status === 'queued')) {
                    this.patch(id, {
                        status:
                            pendingStart.cancelled || startAbortController.signal.aborted
                                ? 'aborted'
                                : 'error',
                        errorMessage: errorMsg,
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
                        errorMsg,
                        this.resolveContextMetrics(id),
                    ),
                    true,
                ),
            )
        } finally {
            unlinkStartAbort()
        }
    }

    resolveAgent(identifier: string): SubAgentRecord | undefined {
        const trimmed = identifier.trim()
        if (!trimmed) return undefined

        // 1. Direct ID match
        const byId = this.agents.get(trimmed)
        if (byId) return byId

        // 2. Exact match by sessionId
        for (const agent of this.agents.values()) {
            if (agent.sessionId === trimmed) return agent
        }

        // 3. Match from format like "[Sub-agent Name (id)]" or "Name (id)"
        const parenMatch = trimmed.match(/\(([^)]+)\)/)
        if (parenMatch && parenMatch[1]) {
            const extractedId = parenMatch[1].trim()
            const byExtracted = this.agents.get(extractedId)
            if (byExtracted) return byExtracted
            for (const agent of this.agents.values()) {
                if (agent.sessionId === extractedId) return agent
            }
        }

        // 4. Case-insensitive name match
        const lower = trimmed.toLowerCase()
        for (const agent of this.agents.values()) {
            if (agent.name.toLowerCase() === lower) return agent
        }

        // 5. Name match ignoring "[Sub-agent ...]" wrapper
        const cleaned = trimmed
            .replace(/^\[(?:Sub-agent\s+)?/i, '')
            .replace(/\].*$/, '')
            .trim()
            .toLowerCase()
        for (const agent of this.agents.values()) {
            if (agent.name.toLowerCase() === cleaned) return agent
        }

        return undefined
    }

    async sendMessage(
        agentId: string,
        message: string,
        signal?: AbortSignal,
    ): Promise<ReturnType<typeof textResult>> {
        const trimmed = message.trim()
        if (!trimmed) {
            return textResult(
                'send_message requires a non-empty message. Retry send_message with the follow-up text in message; do not omit message.',
                true,
            )
        }
        const record = this.resolveAgent(agentId)
        if (!record) {
            return textResult(`Unknown sub-agent: ${agentId}`, true)
        }
        const resolvedId = record.id

        const runtime = this.runtimes.get(resolvedId)
        if (runtime?.running) {
            const userEntry = this.makeUserEntry(record.sessionId, trimmed)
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

        const pendingStart = this.pendingStarts.get(resolvedId)
        if (pendingStart && !pendingStart.runtimeAttached) {
            const userEntry = this.makeUserEntry(record.sessionId, trimmed)
            // Defer emitting queued follow-ups until actually dequeued for execution so
            // stopping a queued/starting spawn never leaves unexecuted messages in replay history.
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

        const config = this.getConfig(record.parentSessionId)
        let hydratedEntries: ConversationEntry[] | undefined
        if (config?.getEntries && (!runtime || runtime.entries.length === 0)) {
            try {
                const loaded = await config.getEntries(record.sessionId)
                if (Array.isArray(loaded) && loaded.length > 0) {
                    hydratedEntries = [...loaded]
                    if (runtime) {
                        runtime.entries = [...loaded]
                    }
                }
            } catch {
                // ignore
            }
        }

        const liveRuntime = this.runtimes.get(resolvedId)
        if (liveRuntime?.running) {
            const userEntry = this.makeUserEntry(record.sessionId, trimmed)
            if (liveRuntime.hydratingInitialEntries) {
                liveRuntime.deferredInboxIds = liveRuntime.deferredInboxIds ?? new Set()
                liveRuntime.deferredInboxIds.add(userEntry.id)
            } else {
                this.emitUserEntry(userEntry)
            }
            liveRuntime.inbox.push(userEntry)
            return textResult(
                formatAgentResult(
                    record.name,
                    resolvedId,
                    `Message sent to ${record.name}`,
                    this.resolveContextMetrics(resolvedId, liveRuntime.entries, {
                        inProgress: true,
                    }),
                ),
            )
        }

        const livePendingStart = this.pendingStarts.get(resolvedId)
        if (livePendingStart && !livePendingStart.runtimeAttached) {
            const userEntry = this.makeUserEntry(record.sessionId, trimmed)
            livePendingStart.inbox.push(userEntry)
            return textResult(
                formatAgentResult(
                    record.name,
                    resolvedId,
                    `Message sent to ${record.name}`,
                    this.resolveContextMetrics(resolvedId, liveRuntime?.entries, {
                        inProgress: true,
                    }),
                ),
            )
        }

        const candidateEntries =
            liveRuntime && liveRuntime.entries.length > 0
                ? liveRuntime.entries
                : (hydratedEntries ?? [])
        const replay = resolveInterruptedUserReplay(candidateEntries, trimmed)

        let userEntry: UserEntry
        let initialEntries: ConversationEntry[] | undefined = hydratedEntries
        if (replay) {
            userEntry = replay.userEntry
            initialEntries = replay.cleanedEntries
            if (liveRuntime) {
                liveRuntime.entries = replay.cleanedEntries
            }
        } else {
            userEntry = this.makeUserEntry(record.sessionId, trimmed)
            // Emit to UI immediately before starting a fresh idle follow-up turn.
            this.emitUserEntry(userEntry)
        }

        try {
            await this.runUntilIdle(resolvedId, userEntry, signal, {
                isNewSession: false,
                ...(initialEntries !== undefined ? { initialEntries } : {}),
            })
        } catch (error) {
            const current = this.agents.get(resolvedId)
            this.patch(resolvedId, {
                status: 'error',
                errorMessage: errorMessageOf(error),
                completedAt: current?.completedAt ?? this.now(),
            })
            return textResult(
                formatAgentResult(
                    record.name,
                    resolvedId,
                    errorMessageOf(error),
                    this.resolveContextMetrics(resolvedId),
                ),
                true,
            )
        }
        return this.formatTerminalAgentResult(
            record.name,
            resolvedId,
            `${record.name} finished without a text reply`,
        )
    }

    stop(agentId: string): ReturnType<typeof textResult> {
        const record = this.resolveAgent(agentId)
        if (!record) {
            return textResult(`Unknown sub-agent: ${agentId}`, true)
        }
        const resolvedId = record.id
        const pendingBeforeStop = this.pendingStarts.get(resolvedId)
        if (pendingBeforeStop && !pendingBeforeStop.runtimeAttached) {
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

    stopAgent(agentId: string): ReturnType<typeof textResult> {
        return this.stop(agentId)
    }

    abortAllForParent(parentSessionId: string): void {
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
            const pending = this.pendingStarts.get(record.id)
            if (pending && !pending.runtimeAttached) {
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
        for (const [pendingId, pending] of [...this.pendingStarts.entries()]) {
            if (!pending.runtimeAttached) {
                pending.abortStart()
                const pendingRecord = this.agents.get(pendingId)
                const pendingName = pendingRecord?.name ?? pendingId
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
            const runtime = this.runtimes.get(record.id)
            const droppedNotice = runtime?.running
                ? formatDroppedInboxNotice(runtime.inbox.length)
                : ''
            if (runtime?.running) {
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
            onUpdate?: (partial: {
                content: { type: 'text'; text: string }[]
                details?: unknown
                isError?: boolean
            }) => void
        } = {},
    ): Promise<ReturnType<typeof textResult>> {
        const record = this.agents.get(agentId)
        if (!record) {
            return textResult(`Unknown sub-agent: ${agentId}`, true)
        }
        const pendingStart = this.pendingStarts.get(agentId)
        if (pendingStart) {
            return pendingStart.completion
        }
        const existing = this.runtimes.get(agentId)
        if (existing?.running) {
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

        const config = this.getConfig(record.parentSessionId)
        let entries: ConversationEntry[] = options.entries ? [...options.entries] : []
        if (entries.length === 0 && config?.getEntries) {
            try {
                const loaded = await config.getEntries(record.sessionId)
                if (Array.isArray(loaded)) {
                    entries = [...loaded]
                }
            } catch {
                // ignore
            }
        }

        let userEntry = entries.find((e): e is UserEntry => e.kind === 'user')
        if (!userEntry) {
            if (options.initialPrompt) {
                userEntry = this.makeUserEntry(record.sessionId, options.initialPrompt)
                this.emitUserEntry(userEntry)
                entries.push(userEntry)
            } else {
                this.patch(agentId, { status: 'completed' })
                return textResult(`Sub-agent ${record.name} has no user prompt to resume`)
            }
        }

        const controller = new AbortController()
        const unlink = linkAbortSignals(options.signal, controller)
        const runtime: ChildRuntime = {
            controller,
            inbox: [],
            entries: entries,
            running: true,
            runChain: Promise.resolve(),
        }
        this.runtimes.set(agentId, runtime)

        this.transitionToRunning(agentId, { includeQueuedAsPaused: true })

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
                              : queued)
                        : undefined
                    if (nextUser && typeof queued === 'string') {
                        this.emitUserEntry(nextUser)
                    }
                }
                const completedAt = this.now()
                const isAborted = Boolean(controller.signal.aborted)
                const droppedNotice = isAborted ? formatDroppedInboxNotice(runtime.inbox.length) : ''
                if (isAborted) {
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
                    this.patch(agentId, { status: 'completed', errorMessage: undefined, completedAt })
                }
            } catch (error) {
                const completedAt = this.now()
                const isAbort = controller.signal.aborted || isAbortError(error)
                const droppedCount = runtime.inbox.length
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
                this.patch(agentId, {
                    status: 'error',
                    errorMessage: finalErrorMessage,
                    completedAt,
                })
                throw droppedCount > 0 ? new Error(finalErrorMessage) : error
            } finally {
                unlink()
                runtime.running = false
            }
        })()

        runtime.runChain = work
        try {
            await work
        } catch (error) {
            return textResult(
                formatAgentResult(
                    record.name,
                    agentId,
                    errorMessageOf(error),
                    this.resolveContextMetrics(agentId),
                ),
                true,
            )
        } finally {
            this.drainQueue()
        }

        return this.formatTerminalAgentResult(record.name, agentId)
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
            runtime.inbox.length = 0
            runtime.controller.abort()
        }
        this.runtimes.delete(agentId)
        this.resolvedContextWindows.delete(agentId)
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
            initialEntries?: readonly ConversationEntry[]
        },
    ): Promise<void> {
        const existing = this.runtimes.get(agentId)
        if (existing?.running) {
            existing.inbox.push(firstUser)
            await existing.runChain
            return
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

        const existingEntries =
            options?.initialEntries !== undefined
                ? options.initialEntries.slice()
                : (this.runtimes.get(agentId)?.entries.slice() ?? [])
        const record = this.agents.get(agentId)
        const config = record ? this.getConfig(record.parentSessionId) : null

        const shouldHydrateInitialEntries = Boolean(
            options?.initialEntries === undefined &&
                existingEntries.length === 0 &&
                record &&
                config?.getEntries,
        )
        const controller = new AbortController()
        const unlink = linkAbortSignals(outerSignal, controller)
        const runtime: ChildRuntime = {
            controller,
            inbox: preQueuedInbox,
            entries: existingEntries,
            running: true,
            runChain: Promise.resolve(),
            hydratingInitialEntries: shouldHydrateInitialEntries,
            deferredInboxIds: deferredPreQueuedIds,
        }
        this.runtimes.set(agentId, runtime)
        this.transitionToRunning(agentId)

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
                            const inboxIds = new Set(
                                runtime.inbox
                                    .filter((item): item is UserEntry => typeof item !== 'string')
                                    .map((item) => item.id),
                            )
                            const filtered = loaded.filter((entry) => !inboxIds.has(entry.id))
                            if (filtered.length > 0) {
                                runtime.entries = filtered
                            }
                        }
                    } catch {
                        // ignore
                    } finally {
                        runtime.hydratingInitialEntries = false
                    }
                } else {
                    runtime.hydratingInitialEntries = false
                }
                while (nextUser && !controller.signal.aborted) {
                    await this.runOneTurn(agentId, runtime, nextUser, turnIsNewSession)
                    turnIsNewSession = false
                    if (controller.signal.aborted) break
                    const queued = runtime.inbox.shift()
                    nextUser = queued
                        ? (typeof queued === 'string'
                              ? this.makeUserEntry(this.agents.get(agentId)?.sessionId ?? agentId, queued)
                              : queued)
                        : undefined
                    if (
                        nextUser &&
                        (typeof queued === 'string' || runtime.deferredInboxIds?.delete(nextUser.id))
                    ) {
                        this.emitUserEntry(nextUser)
                    }
                }
                const completedAt = this.now()
                const isAborted = Boolean(controller.signal.aborted)
                const droppedNotice = isAborted ? formatDroppedInboxNotice(runtime.inbox.length) : ''
                if (isAborted) {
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
                    this.patch(agentId, { status: 'completed', errorMessage: undefined, completedAt })
                }
            } catch (error) {
                const completedAt = this.now()
                const isAbort = controller.signal.aborted || isAbortError(error)
                const droppedCount = runtime.inbox.length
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
                this.patch(agentId, {
                    status: 'error',
                    errorMessage: finalErrorMessage,
                    completedAt,
                })
                throw droppedCount > 0 ? new Error(finalErrorMessage) : error
            } finally {
                unlink()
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
        const record = this.agents.get(agentId)
        const config = record ? this.getConfig(record.parentSessionId) : null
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
            sessionId: record.sessionId,
            runId: this.generateId(),
            prepared: config.prepared,
            entries: runtime.entries.slice(),
            userEntry,
            model,
            reasoningEffort: record.reasoningEffort,
            speed: config.prepared.speed,
            systemPrompt: hasEnhancedPrompt
                ? resolvedEnhancedPrompt!
                : fallbackSystemPrompt!,
            enhancedSystemPrompt: hasEnhancedPrompt ? resolvedEnhancedPrompt! : undefined,
            developerPrompt: developerPrompt || undefined,
            tools: effectiveTools,
            signal: runtime.controller.signal,
            // Sub-agents are strictly controlled by the parent agent's parameters,
            // and must not be overridden by the user UI's dynamic runtime settings.
        }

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
            this.emitEvent(event)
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
            }
        }

        const last = lastAssistantText(runtime.entries)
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
        const config = record ? this.getConfig(record.parentSessionId) : this.config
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
        options?: { includeQueuedAsPaused?: boolean },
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
            status: 'running',
            completedAt: undefined,
            ...(nextPausedMs > 0 ? { pausedMs: nextPausedMs } : {}),
        })
    }

    private patch(
        agentId: string,
        patch: Partial<Pick<SubAgentRecord, 'status' | 'lastMessage' | 'errorMessage' | 'completedAt' | 'pausedMs' | 'speed'>>,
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
        this.agents.set(agentId, next)
        this.emitState()
    }

    private emitState(): void {
        const snapshot = this.list()
        for (const listener of this.listeners) {
            listener.onStateChange(snapshot)
        }
    }

    private emitEvent(event: any): void {
        if (!this.isTrackedSession(event.sessionId)) return
        for (const listener of this.listeners) {
            listener.onEvent?.(event)
        }
    }

    private emitUserEntry(entry: UserEntry): void {
        if (!this.isTrackedSession(entry.sessionId)) return
        for (const listener of this.listeners) {
            listener.onUserEntry?.(entry)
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
