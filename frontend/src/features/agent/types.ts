/**
 * Canonical agent service contracts for the production CLIProxyAPI runtime.
 * Production code streams AgentRunEvent only.
 */

import type { ModelCatalogEntry } from '@/features/models/types'
import type {
    GitSettings,
    ModelSettingsConfig,
    PersonalityTone,
    SkillsSettings,
    Speed,
    SubagentRole,
    SubagentsSettings,
    SystemPromptEnhancementSettings,
} from '@/types/models'
import type { CompactionSettings } from '@/features/agent-runtime/context/tokenEstimate'
import type { AgentRunEvent, AgentTool } from '@/features/agent-runtime/agent/types'
import type { WorktreeRunPolicy } from '@/features/agent-runtime/context/worktreeMode'
import type {
    CompactionEntry,
    ConversationEntry,
    UserEntry,
} from '@/features/agent-runtime/session/types'
import type {
    ResourceDiagnostic,
    ResourceSnapshot,
} from '@/features/agent-runtime/context/resourceLoader'

import type { EntryVisibility } from '@cpa/plugin-api'
import type { PromptTemplate, Skill } from '@cpa/plugin-sdk'
import type { AgentGenerationSnapshot } from '@/features/agent-runtime/providers/generationSnapshot'

export type AgentPreflightErrorCode =
    | 'worktree_persistence_failed'
    | 'invalid_worktree_policy'
    | 'invalid_base_url'
    | 'missing_api_key'
    | 'model_not_found'
    | 'invalid_reasoning'
    | 'disposed'
    | 'run_active'
    | 'message_gone'
    | 'compact_failed'
    | 'session_gone'
    | 'aborted'
    | 'connection_dispose_failed'
    | 'stale_prepare'
    | 'service_busy'
    | 'config_change_during_run'
    | 'system_prompt_enhancement_no_model'
    | 'system_prompt_enhancement_failed'

export class AgentPreflightError extends Error {
    readonly code: AgentPreflightErrorCode
    readonly i18nKey: string

    constructor(
        code: AgentPreflightErrorCode,
        message: string,
        i18nKey?: string,
    ) {
        super(message)
        this.name = 'AgentPreflightError'
        this.code = code
        this.i18nKey = i18nKey ?? `agent.preflight.${code}`
    }
}

export interface AgentPrepareInput {
    baseUrl: string
    apiKey: string
    modelId: string
    /** Global default model ID used for fallback resolution when enhancement.modelId is empty. */
    defaultModelId?: string
    models: readonly ModelCatalogEntry[]
    reasoningLevel: string
    speed: Speed
    requestApproval?: boolean
    /** Fail closed unless a matching tool-set policy is applied. */
    requiredToolPolicy?: string
    /** Auto-compact when context exceeds this percent of the model window. */
    compactionThresholdPercent?: number
    /** Lower expensive reasoning levels for context summarization. Defaults to true. */
    fastContextCompaction?: boolean
    /** Primary absolute project path; retained for single-path callers. */
    projectPath?: string | null
    /** All absolute source folders available to this project. */
    projectPaths?: readonly string[] | null
    /** Abort prepare (resource load / config rotation wait). */
    signal?: AbortSignal
    /** User's UI language / locale (e.g. 'zh-CN', 'en'). */
    language?: string
    /** User's selected personality tone constraint. */
    personality?: PersonalityTone
    /** Enable local memory context injection and tools. Defaults to true. */
    localMemoryEnabled?: boolean
    /** Optional schedule identifier for scheduled task sessions. */
    scheduleId?: string | null
    /** Optional target session identifier. */
    sessionId?: string | null
    /** Whether this run represents a brand-new session created from scratch (from 0). */
    isNewSession?: boolean
    /** Prepare parent context only to resume subagents, without a parent model request. */
    resumeSubAgentsOnly?: boolean
    /** Optional loader for session entries used by subagent resume/spawn. */
    getEntries?: (sessionId: string) => Promise<ConversationEntry[]> | ConversationEntry[]
    /** Optional Git worktree runtime policy constraints. */
    worktreePolicy?: WorktreeRunPolicy
    /** Optional protocol provider ID (e.g. 'codex-responses-ws'). */
    protocolProviderId?: string
    /** Optional model catalog entry override (useful in tests). */
    model?: ModelCatalogEntry
    /** Optional Subagents execution settings. */
    subagentsSettings?: SubagentsSettings
    /** Optional Skills settings containing default mode and per-skill modes. */
    skillsSettings?: Partial<SkillsSettings>
    /** Optional Git settings. */
    gitSettings?: Partial<GitSettings>
    /** Optional model and cache warming settings. */
    modelSettings?: ModelSettingsConfig
    /** Optional per-session unique system prompt enhancement settings. */
    systemPromptEnhancement?: SystemPromptEnhancementSettings
    /** Optional standalone working directory enabling tools without a user project binding. */
    workingDirectory?: string | null
    /** Optional tool allowlist applied to the main agent toolset (subagents keep role tools). */
    allowedToolNames?: readonly string[]
    /** Optional session-level custom base system prompt overriding default / SYSTEM.md. */
    customSystemPrompt?: string
    /** Optional session-level append system prompt. */
    appendSystemPrompt?: string
    /** Skip global SYSTEM.md / APPEND_SYSTEM.md while retaining global AGENTS.md. */
    ignoreGlobalSystemFiles?: boolean
    /** Optional per-run retry delay schedule overriding AgentLoop default retryDelaysMs. */
    retryDelaysMs?: readonly number[]
    /** When true, retry any non-aborted model/enhancement error using retryDelaysMs. */
    retryOnAllErrors?: boolean
    /** Optional active execution lease token forwarded into ToolExecutionContext. */
    claimToken?: string
    /** Optional revision key for custom system prompts; changing it invalidates cached enhanced prompts. */
    systemPromptRevision?: string
    /** Optional numeric prompt revision verified atomically by SQLite during SessionSetSystemPrompt. */
    expectedPromptRevision?: number
    /** When true, title tool remains declared and callable as a no-op to preserve an explicit session title. */
    preserveTitle?: boolean
    /** Controls whether subagents wait synchronously or execute asynchronously in the background. */
    subagentExecutionMode?: 'sync' | 'async'
    /** When true, ensures subagent orchestration remains enabled for this prepared run. */
    ensureSubagentsEnabled?: boolean
    /** Optional session-scoped subagent role presets replacing global subagent roles. */
    subagentRoles?: readonly SubagentRole[]
}

/**
 * Immutable prepared run bundle. Consumers must not mutate nested refs;
 * the service owns tools/snapshot for the upcoming stream/compact call.
 */
export interface PreparedAgentRun {
    readonly baseUrl: string
    readonly apiKey: string
    readonly model: ModelCatalogEntry
    /** Global default model ID captured during prepare for enhancement fallback resolution. */
    readonly defaultModelId?: string
    /** Immutable authorized model catalog captured during prepare. */
    readonly models?: readonly ModelCatalogEntry[]
    /** Mapped catalog requestValue; omitted when model has no reasoning options. */
    readonly reasoningEffort?: string
    readonly speed: 'standard' | 'fast' | string
    readonly requestApproval?: boolean
    readonly requiredToolPolicy?: string
    readonly compactionSettings?: CompactionSettings
    readonly fastContextCompaction: boolean
    readonly agentDir: string
    /** Valid absolute existing primary directory, or undefined for pure chat. */
    readonly projectCwd?: string
    /** Valid absolute existing source folders available to the run. */
    readonly projectPaths: readonly string[]
    readonly tools: readonly AgentTool[]
    readonly snapshot: ResourceSnapshot
    readonly diagnostics: readonly ResourceDiagnostic[]
    readonly systemPrompt: string
    readonly supportsImages: boolean
    readonly skills: readonly Skill[]
    readonly prompts: readonly PromptTemplate[]
    /** User's UI language / locale (e.g. 'zh-CN', 'en'). */
    readonly language?: string
    /** User's selected personality tone constraint. */
    readonly personality?: PersonalityTone
    readonly protocolProviderId?: string
    readonly worktreePolicy?: WorktreeRunPolicy
    readonly subagentsSettings?: SubagentsSettings
    readonly gitSettings?: Partial<GitSettings>
    readonly skillsSettings?: Partial<SkillsSettings>
    readonly modelSettings?: ModelSettingsConfig
    readonly systemPromptEnhancement?: SystemPromptEnhancementSettings
    /** Whether this prepared run represents a brand-new session created from scratch (from 0). */
    readonly isNewSession?: boolean
    /** Optional tool allowlist frozen for this prepared run. */
    readonly allowedToolNames?: readonly string[]
    /** Optional per-run retry delay schedule frozen for this prepared run. */
    readonly retryDelaysMs?: readonly number[]
    /** Whether non-aborted model/enhancement errors retry using retryDelaysMs. */
    readonly retryOnAllErrors?: boolean
    /** Optional active execution lease token forwarded into ToolExecutionContext. */
    readonly claimToken?: string
    /** Optional numeric prompt revision verified atomically by SQLite during SessionSetSystemPrompt. */
    readonly expectedPromptRevision?: number
    /** When true, title tool remains declared and callable as a no-op to preserve an explicit session title. */
    readonly preserveTitle?: boolean
    /** Subagent execution mode frozen for this prepared run. */
    readonly subagentExecutionMode?: 'sync' | 'async'
    /** Whether subagent orchestration was explicitly forced enabled for this run. */
    readonly ensureSubagentsEnabled?: boolean
    /** Optional session-scoped subagent role presets frozen for this prepared run. */
    readonly subagentRoles?: readonly SubagentRole[]
    /** Frozen snapshot of providers, tools, resources, hooks, middleware, and lease for this run. */
    readonly generationSnapshot?: AgentGenerationSnapshot
}

export interface AgentStreamChatInput {
    prepared: PreparedAgentRun
    sessionId: string
    runId: string
    /** Existing conversation entries (before or including userEntry). */
    entries: readonly ConversationEntry[]
    userEntry?: UserEntry
    /** Whether this stream represents the initial turn of a brand-new session created from scratch. */
    isNewSession?: boolean
    /** Optional entry visibility marker ('visible' | 'internal') for entries created in this turn. */
    turnVisibility?: EntryVisibility
    /** Optional visibility override stamped onto newly created compaction entries in this run. */
    compactionVisibility?: EntryVisibility
    signal?: AbortSignal
    /** Reports when this run starts or finishes building a new enhanced system prompt. */
    onSystemPromptBuildChange?: (active: boolean) => void
    /** Resolves live settings for model requests, including background cache refreshes. */
    getRuntimeSettings?: () => {
        reasoningEffort?: string
        reasoningLevel?: string
        speed?: string
        modelSettings?: ModelSettingsConfig
        systemPromptEnhancement?: SystemPromptEnhancementSettings
    } | undefined
    /** Optional callback returning a pending steer user entry to inject after the current LLM request or tool execution */
    consumeSteerEntry?: () => UserEntry | undefined
    /** Optional callback returning all pending steer user entries to inject after the current LLM request or tool execution */
    consumeSteerEntries?: () => UserEntry[] | undefined
}

export interface AgentCompactInput {
    prepared: PreparedAgentRun
    sessionId: string
    runId: string
    entries: readonly ConversationEntry[]
    customInstructions?: string
    /** Optional visibility marker stamped onto the resulting compaction entry. */
    compactionVisibility?: EntryVisibility
    signal?: AbortSignal
    onSystemPromptBuildChange?: (active: boolean) => void
}

export type AgentCompactResult =
    | {
          ok: true
          entry: CompactionEntry
          events: readonly AgentRunEvent[]
      }
    | {
          ok: false
          message: string
          code?: string
          events?: readonly AgentRunEvent[]
      }

/** Legacy events retained for isolated unit fixtures. Not used in production. */
export type AgentEvent =
    | { type: 'text-delta'; text: string }
    | {
          type: 'tool-start'
          id: string
          name: string
          args: Record<string, unknown>
      }
    | { type: 'tool-approval-required'; id: string }
    | { type: 'tool-result'; id: string; result: string }
    | { type: 'message-end' }
    | { type: 'error'; message: string }

/** Legacy mock stream input. */
export interface StreamChatInput {
    sessionId: string
    messages: import('@/types/models').Message[]
    modelId: string
    requestApproval?: boolean
    signal?: AbortSignal
    locale?: import('@/types/models').Locale
    kind?: import('./templates').QuickActionKind | 'general'
}

export type ToolDecision = 'approved' | 'rejected'
