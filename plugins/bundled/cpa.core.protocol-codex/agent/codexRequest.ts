/**
 * Build Codex Responses `response.create` request bodies.
 */

import type { ConversationEntry, ModelCatalogEntry } from '@cpa/plugin-api'
import {
    convertConversationToCodexInput,
    mapEffortToRequestValue,
    supportsConfigurationUpdate,
} from './codexMessages'
import {
    isPersistentReasoningEffort, toCodexWireReasoningEffort,
    type PersistentSessionState,
} from './persistentMode'
import type {
    CodexFunctionTool,
    CodexNativeTool,
    CodexResponseCreate,
    CodexToolDefinition,
} from './types'

export type CodexRequestSpeed = 'standard' | 'fast'

export interface BuildCodexRequestInput {
    model: ModelCatalogEntry
    sessionId: string
    systemPrompt: string
    developerPrompt?: string
    entries: readonly ConversationEntry[]
    tools?: readonly CodexToolDefinition[]
    nativeTools?: readonly { type: 'web_search' }[]
    toolChoice?: 'auto' | 'required' | 'none'
    /** Selected reasoning level ID or catalog request value. */
    reasoningEffort?: string
    /** Base reasoning effort pinned for request-level reasoning.effort to preserve prompt cache. */
    baseReasoningEffort?: string
    speed?: CodexRequestSpeed
    previousResponseId?: string
    isSubAgent?: boolean
    persistentSessionState?: PersistentSessionState
    persistentInstructionSnapshots?: Map<string, string | null>
    recordPersistentInstructionSnapshots?: boolean
    /**
     * Summary-only output budget. When positive, sets wire `max_output_tokens`.
     * Normal agent turns must leave this unset so the field is omitted.
     */
    maxOutputTokens?: number
    /** Explicit context summarization marker (never set by 1-token cache warming). */
    isSummary?: boolean
}

function convertTools(tools: readonly CodexToolDefinition[]): CodexFunctionTool[] {
    return tools.map((tool) => ({
        type: 'function' as const,
        name: tool.name,
        description: tool.description,
        // Reuse the original schema object; do not clone/mutate.
        parameters: tool.parameters,
        strict: null,
    }))
}

function shouldIncludeReasoning(effort: string | undefined): effort is string {
    if (effort === undefined) return false
    const normalized = effort.trim().toLowerCase()
    if (!normalized) return false
    return normalized !== 'off' && normalized !== 'none'
}

function resolveBaseReasoningEffort(
    entries: readonly ConversationEntry[],
    model: ModelCatalogEntry,
    currentEffort?: string,
    explicitBaseEffort?: string,
): string | undefined {
    const mappedCurrentEffort = mapEffortToRequestValue(currentEffort, model)
    if (explicitBaseEffort !== undefined) {
        return mapEffortToRequestValue(explicitBaseEffort, model) ?? mappedCurrentEffort
    }
    for (const entry of entries) {
        if (entry.kind !== 'user' && entry.kind !== 'assistant') continue
        const mappedEffort = mapEffortToRequestValue(entry.reasoningEffort, model)
        if (mappedEffort !== undefined) return mappedEffort
    }
    return mappedCurrentEffort
}

const DEFAULT_SYSTEM_INSTRUCTIONS = 'You are a helpful assistant.'

/**
 * Returns true when the model ID starts with `gpt-` (case-insensitive, trimmed).
 *
 * GPT Responses models place system instructions as the leading `developer`
 * message in `input` and omit top-level `instructions` so the prefix participates
 * in prompt caching and `previous_response_id` continuation.
 */
export function isGptModelId(modelId: string): boolean {
    return typeof modelId === 'string' && modelId.trim().toLowerCase().startsWith('gpt-')
}

/**
 * Construct a WebSocket `response.create` payload.
 *
 * Rules:
 * - `gpt-*` models write the system prompt as the first `role: 'developer'` message
 *   in `input` (before any `developerPrompt`) and omit top-level `instructions`;
 *   other models keep the system prompt in top-level `instructions`
 * - no maxTokens / max_tokens on normal turns; max_output_tokens only when
 *   maxOutputTokens is explicitly provided (summary-only)
 * - service_tier only when speed=fast and model.supportsFast
 * - tools / tool_choice / parallel_tool_calls only when tools are present
 * - Models supporting reasoning effort pin the base reasoning effort for prompt caching
 *   and inject mid-conversation changes at the next model request; non-reasoning models omit it
 */
export function buildCodexRequest(input: BuildCodexRequestInput): CodexResponseCreate {
    const {
        model,
        sessionId,
        systemPrompt,
        developerPrompt,
        entries,
        tools,
        nativeTools,
        toolChoice,
        reasoningEffort,
        baseReasoningEffort: explicitBaseEffort,
        speed,
        previousResponseId,
        isSubAgent,
        persistentSessionState,
        persistentInstructionSnapshots,
        recordPersistentInstructionSnapshots,
        maxOutputTokens,
        isSummary,
    } = input

    const isSummaryRequest = Boolean(isSummary)
    const canUpdateConfiguration = supportsConfigurationUpdate(model)
    const rawCurrentEffort = mapEffortToRequestValue(reasoningEffort, model)
    const currentEffort =
        isSummaryRequest && isPersistentReasoningEffort(rawCurrentEffort)
            ? undefined
            : rawCurrentEffort
    const resolvedBaseEffort = resolveBaseReasoningEffort(
        entries,
        model,
        isSummaryRequest && isPersistentReasoningEffort(rawCurrentEffort)
            ? undefined
            : reasoningEffort,
        explicitBaseEffort,
    )
    const toolNames =
        tools && tools.length > 0
            ? new Set(tools.map((tool) => tool.name))
            : undefined

    const codexInput = convertConversationToCodexInput(entries, model, {
        baseReasoningEffort: resolvedBaseEffort,
        targetReasoningEffort: currentEffort,
        toolNames,
        isSubAgent,
        isSummaryRequest,
        persistentSessionState,
        persistentInstructionSnapshots,
        recordPersistentInstructionSnapshots,
    })

    if (developerPrompt && developerPrompt.trim().length > 0) {
        codexInput.unshift({
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: developerPrompt.trim() }],
        })
    }

    const useDeveloperSystemPrompt = isGptModelId(model.id)
    if (useDeveloperSystemPrompt) {
        const developerSystemPrompt =
            systemPrompt && systemPrompt.trim().length > 0
                ? systemPrompt
                : DEFAULT_SYSTEM_INSTRUCTIONS
        codexInput.unshift({
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: developerSystemPrompt }],
        })
    }

    const body: CodexResponseCreate = {
        type: 'response.create',
        model: model.id,
        store: false,
        stream: true,
        ...(useDeveloperSystemPrompt
            ? {}
            : { instructions: systemPrompt || DEFAULT_SYSTEM_INSTRUCTIONS }),
        input: codexInput,
        text: { verbosity: 'low' },
        include: ['reasoning.encrypted_content'],
        prompt_cache_key: sessionId,
    }

    const functionTools = tools?.length ? convertTools(tools) : []
    const builtInTools: CodexNativeTool[] = nativeTools?.map(() => ({
        type: 'web_search',
    })) ?? []
    if (functionTools.length > 0 || builtInTools.length > 0) {
        body.tools = [...functionTools, ...builtInTools]
        body.tool_choice = toolChoice ?? 'auto'
        body.parallel_tool_calls = true
    }

    const requestEffort = canUpdateConfiguration ? resolvedBaseEffort : currentEffort
    if (shouldIncludeReasoning(requestEffort)) {
        const wireEffort = toCodexWireReasoningEffort(requestEffort) ?? requestEffort
        body.reasoning = {
            effort: wireEffort,
            summary: 'auto',
        }
    }

    if (speed === 'fast' && model.supportsFast) {
        body.service_tier = 'priority'
    }

    if (previousResponseId) {
        body.previous_response_id = previousResponseId
    }

    // Summary-only optional budget. Never set for ordinary agent turns.
    if (
        typeof maxOutputTokens === 'number' &&
        Number.isFinite(maxOutputTokens) &&
        maxOutputTokens > 0
    ) {
        body.max_output_tokens = Math.floor(maxOutputTokens)
    }

    return body
}
