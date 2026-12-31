/**
 * Host Services and Shared Domain Transfer Objects (DTOs)
 * Universal Plugin Platform
 */

import type {
    ChatRendererContribution,
    ChatRendererTarget,
    ComposerAttachment,
    HookEventName,
    NavigationContribution,
} from './contributions.js'
import type { EntryVisibility } from './protocol.js'
import type {
    PluginSummary,
} from './manifest.js'
import type {
    ResolvedPluginGraphDTO,
} from './graph.js'
import type {
    ShortcutKeyBinding,
    SavedShortcutItem,
    ShortcutItem,
    ShortcutsMap,
    ShortcutsConfig,
} from './shortcuts.js'

export type {
    ShortcutKeyBinding,
    SavedShortcutItem,
    ShortcutItem,
    ShortcutsMap,
    ShortcutsConfig,
}

export type ThemeMode = 'dark' | 'light' | 'system'
export type Locale = 'zh-CN' | 'en'
export type HeadlessCloseAction = 'continue_headless' | 'quit'
export type MessageRole = 'user' | 'assistant' | 'system' | 'tool'
export type MessageStatus = 'streaming' | 'done' | 'error' | 'aborted'
export type ToolStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'done'
  | 'rejected'
  | 'error'
  | 'aborted'

export type ReasoningLevel = string
export type Speed = 'standard' | 'fast' | 'max'
export type TerminalPosition = 'bottom' | 'right'
export type PersonalityTone =
  | 'pragmatic'
  | 'casual'
  | 'professional'
  | 'enthusiastic'
  | 'humorous'
  | 'concise'

export type ActionPlatform = 'darwin' | 'linux' | 'win32'

export type AgentRunStatus = 'running' | 'thinking' | 'tool' | 'retrying' | 'building-system-prompt' | 'idle' | 'error'

export type ComposerAttachmentKind = 'image' | 'file' | 'folder'

export interface ComposerImage {
    id: string
    name: string
    mimeType: string
    data: string
    width: number
    height: number
    kind?: 'image'
    path?: string
}

export type ComposerRunStatus =
    | 'idle'
    | 'loading-resources'
    | 'compacting'
    | 'connecting'
    | 'retrying'
    | 'streaming'
    | 'awaiting_approval'
    | 'running_tools'
    | 'done'
    | 'error'
    | 'aborted'
    | (string & {})

export interface ActiveRunInfo {
  sessionId: string
  runId: string
  clientId: string
  status: AgentRunStatus
  error?: string
  updatedAt: number
}

export interface ProjectDirectorySelection {
  name: string
  path: string
}

export interface ProjectEnvironmentAction {
  id: string
  name: string
  script: string
  command?: string
  platform?: ActionPlatform
  icon?: string
}

export interface ProjectEnvironmentScripts {
  default?: string
  macos?: string
  linux?: string
  windows?: string
}

export interface Project {
  id: string
  name: string
  /** Primary source folder kept for persisted-state compatibility. */
  path?: string
  /** All source folders available to sessions in this project. */
  paths?: string[]
  pinned: boolean
  createdAt: number
  updatedAt: number
  setupScript?: string
  cleanupScript?: string
  setupScripts?: ProjectEnvironmentScripts
  cleanupScripts?: ProjectEnvironmentScripts
  setupPlatform?: 'default' | 'macos' | 'linux' | 'windows'
  cleanupPlatform?: 'default' | 'macos' | 'linux' | 'windows'
  actions?: ProjectEnvironmentAction[]
  workLocation?: 'local' | 'worktree'
  environmentId?: string | null
}

export interface SessionRightSidebarState {
    collapsed?: boolean
    maximized?: boolean
    width?: number | null
    activeTab?: string | null
    openTabs?: string[]
    tabParams?: Record<string, Record<string, unknown>>
}

export type SessionUnreadState = boolean | 'unread' | 'error'

export type WorktreeSetupStepStatus = 'pending' | 'running' | 'done' | 'error'
export type WorktreeSetupStatus =
    | 'idle'
    | 'preparing'
    | 'checking_out'
    | 'setting_up'
    | 'ready'
    | 'error'

export interface WorktreeSessionSetup {
    sessionId: string
    status: WorktreeSetupStatus
    stepWorkspace: WorktreeSetupStepStatus
    stepCheckout: WorktreeSetupStepStatus
    stepEnvironment: WorktreeSetupStepStatus
    worktreePath?: string
    sourceTreePath?: string
    branch?: string
    baseBranch?: string
    environmentId?: string | null
    environmentName?: string
    logs: string
    exitCode?: number
    error?: string
    expandedDetails: boolean
}

export type BotStatus = 'active' | 'paused'
export type BotPauseReason = 'user' | 'consecutive_failures'
export type BotTriggerKind = 'initial' | 'self' | 'fallback'

export interface BotItem {
    id: string
    name: string
    modelId: string
    reasoningEffort?: string
    systemPrompt: string
    sessionId: string
    status: BotStatus
    pauseReason?: BotPauseReason | null
    nextTriggerAt?: number | null
    triggerKind?: BotTriggerKind | null
    triggerNote?: string | null
    lastTimerDelayMs?: number | null
    activeClaimToken?: string | null
    activeClaimedAt?: number | null
    timerSetInCurrentRun: boolean
    consecutiveFallbackFailures: number
    lastRunAt?: number | null
    lastError?: string | null
    promptRevision?: number
    workingDirectory: string
    createdAt: number
    updatedAt: number
}

export interface CreateBotInput {
    name: string
    modelId: string
    reasoningEffort?: string
    systemPrompt: string
}

export interface UpdateBotInput {
    name?: string
    modelId?: string
    reasoningEffort?: string | null
    systemPrompt?: string
}

export interface BotClaimResult {
    bot: BotItem
    claimToken: string
    triggerKind: BotTriggerKind | 'user'
    triggerNote?: string | null
    workingDirectory: string
}

export interface BotSettleInput {
    botId: string
    claimToken: string
    succeeded: boolean
    aborted?: boolean
    error?: string | null
    finishedAt?: number
}

export interface SystemAlertNotificationPayload {
    sessionId: string
    title?: string
    body: string
}

export interface SessionItem {
    id: string
    /** Persisted inheritance barrier, resolved atomically before any prompt is returned. */
    pendingSystemPromptFrom?: string
    projectId?: string
    scheduleId?: string
    botId?: string
    parentSessionId?: string
    branch?: string
    baseBranch?: string
    title: string
    pinned: boolean
    archivedAt?: number
    unread?: SessionUnreadState
    rightSidebar?: SessionRightSidebarState
    firstPromptAt?: number
    modelId?: string
    reasoningEffort?: string
    speed?: Speed
    workLocation?: 'local' | 'worktree'
    worktreePath?: string
    environmentId?: string | null
    worktreeSetup?: WorktreeSessionSetup
    pinnedSummaryVisible?: boolean
    createdAt: number
    updatedAt: number
}


export interface CliProxyApiSettings {
  baseUrl: string
  apiKey: string
  tunnelEnabled?: boolean
  tunnelUuid?: string
}

export interface WebServerSettings {
  enabled: boolean
  host: string
  port: number
  password: string
}

export interface UserProfileSettings {
  displayName: string
  handle: string
  avatarUrl: string
  isPrivate: boolean
  tier: string
}

export type CacheWarmingMode = 'off' | 'streaming' | 'idle'

export interface CacheWarmingSettings {
  mode: CacheWarmingMode
  maxWarmingTime: number
}

export interface ModelCustomConfig {
  enabled: boolean
  enabledReasoningLevels?: string[]
  ttl?: number
  contextWindow?: number
}

export interface ModelSettingsConfig {
  enableAll: boolean
  defaultTtl?: number
  models: Record<string, ModelCustomConfig>
  modelOrder?: string[]
  cacheWarming?: CacheWarmingSettings
  /** Whether to group Gemini 4 models into the periodic table selector (defaults to true when omitted). */
  gemini4PeriodicTable?: boolean
}

export type GitMergeMethod = 'merge' | 'squash'
export type GitReviewPresentation = 'inline' | 'separate'

export interface GitSettings {
  branchPrefix: string
  mergeMethod: GitMergeMethod
  alwaysForcePush: boolean
  createDraftPr: boolean
  reviewPresentation: GitReviewPresentation
  autoMergeWhenReady: boolean
  autoMergeInstructions: string
  commitInstructions: string
  prInstructions: string
}

export interface WorktreeSettings {
  rootDir: string
  fetchUpstream: boolean
  autoDeleteOld: boolean
  deleteLimit: number
}

export interface SubagentRole {
  id: string
  name: string
  description: string
  modelId: string
  reasoningEffort: string
  /** When true, marks a built-in preset role that cannot be deleted. */
  preset?: boolean
  /** When true, indicates the user explicitly customized a built-in preset's display name. */
  customizedName?: boolean
  /** When true, indicates the user explicitly customized a built-in preset's prompt description. */
  customizedDescription?: boolean
}

export const DEFAULT_SUBAGENT_ROLES: readonly SubagentRole[] = Object.freeze([])

export interface SubagentsSettings {
  enabled: boolean
  concurrency: number
  maxPerSession: number
  maxDepth: number
  roles?: SubagentRole[]
}

export const BOT_PRESET_ROLE_EXPLORE_ID = 'bot-role-explore'
export const BOT_PRESET_ROLE_DEBUG_ID = 'bot-role-debug'
export const BOT_PRESET_ROLE_ARCHITECT_ID = 'bot-role-architect'
export const BOT_PRESET_ROLE_REVIEW_ID = 'bot-role-review'
export const BOT_PRESET_ROLE_CODE_ID = 'bot-role-code'

export const BOT_PRESET_SUBAGENT_ROLE_IDS: readonly string[] = Object.freeze([
  BOT_PRESET_ROLE_EXPLORE_ID,
  BOT_PRESET_ROLE_DEBUG_ID,
  BOT_PRESET_ROLE_ARCHITECT_ID,
  BOT_PRESET_ROLE_REVIEW_ID,
  BOT_PRESET_ROLE_CODE_ID,
])

const BOT_PRESET_ID_BY_LOWER = new Map<string, string>(
  BOT_PRESET_SUBAGENT_ROLE_IDS.map((id) => [id.toLowerCase(), id]),
)

export function isBotPresetSubagentRoleId(id: string | undefined | null): boolean {
  if (typeof id !== 'string') return false
  return BOT_PRESET_ID_BY_LOWER.has(id.trim().toLowerCase())
}

export const DEFAULT_BOT_SUBAGENT_ROLES: readonly SubagentRole[] = Object.freeze([
  Object.freeze({
    id: BOT_PRESET_ROLE_EXPLORE_ID,
    name: '探索',
    description: '负责快速探索代码库、检索文件与符号、梳理模块依赖关系与上下文信息，提供准确、结构化的调研结论。',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
  Object.freeze({
    id: BOT_PRESET_ROLE_DEBUG_ID,
    name: '调试',
    description: '负责分析错误日志与异常堆栈、复现故障、定位问题根本原因，并给出经过验证的修复方案。',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
  Object.freeze({
    id: BOT_PRESET_ROLE_ARCHITECT_ID,
    name: '架构',
    description: '负责高层系统架构设计、模块边界划分、技术方案选型、接口契约定义与可扩展性评估。',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
  Object.freeze({
    id: BOT_PRESET_ROLE_REVIEW_ID,
    name: '审查',
    description: '负责代码变更审查，检查安全性、逻辑缺陷、边界条件、性能隐患与工程最佳实践。',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
  Object.freeze({
    id: BOT_PRESET_ROLE_CODE_ID,
    name: '编码',
    description: '负责日常功能开发、代码实现、重构与测试编写，严格遵循项目规范并确保变更完整可用。',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
])

export const DEFAULT_BOT_SUBAGENT_ROLES_EN: readonly SubagentRole[] = Object.freeze([
  Object.freeze({
    id: BOT_PRESET_ROLE_EXPLORE_ID,
    name: 'Explore',
    description: 'Rapidly explore codebases, locate files and symbols, trace module dependencies and context, and return clear structured findings.',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
  Object.freeze({
    id: BOT_PRESET_ROLE_DEBUG_ID,
    name: 'Debug',
    description: 'Analyze error logs and stack traces, reproduce failures, isolate root causes, and provide verified fixes.',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
  Object.freeze({
    id: BOT_PRESET_ROLE_ARCHITECT_ID,
    name: 'Architect',
    description: 'Focus on high-level system design, module boundaries, technology selection, interface contracts, and scalability.',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
  Object.freeze({
    id: BOT_PRESET_ROLE_REVIEW_ID,
    name: 'Review',
    description: 'Review code changes for security issues, logic defects, edge cases, performance risks, and engineering best practices.',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
  Object.freeze({
    id: BOT_PRESET_ROLE_CODE_ID,
    name: 'Code',
    description: 'Handle feature implementation, coding, refactoring, and test authoring while adhering to project conventions.',
    modelId: '',
    reasoningEffort: 'default',
    preset: true,
  }),
])

const BOT_PRESET_ZH_BY_ID = new Map<string, SubagentRole>(
  DEFAULT_BOT_SUBAGENT_ROLES.map((role) => [role.id, role]),
)
const BOT_PRESET_EN_BY_ID = new Map<string, SubagentRole>(
  DEFAULT_BOT_SUBAGENT_ROLES_EN.map((role) => [role.id, role]),
)

export function getBotPresetRoleDefault(
  roleId: string,
  locale?: string,
): { name: string; description: string } | undefined {
  const canonicalId = BOT_PRESET_ID_BY_LOWER.get(roleId.trim().toLowerCase())
  if (!canonicalId) return undefined
  const isEnglish = typeof locale === 'string' && locale.trim().toLowerCase().startsWith('en')
  const role = isEnglish
    ? BOT_PRESET_EN_BY_ID.get(canonicalId)
    : BOT_PRESET_ZH_BY_ID.get(canonicalId)
  return role ? { name: role.name, description: role.description } : undefined
}

export function isDefaultBotPresetRoleName(roleId: string, value: string): boolean {
  const canonicalId = BOT_PRESET_ID_BY_LOWER.get(roleId.trim().toLowerCase())
  if (!canonicalId) return false
  const zh = BOT_PRESET_ZH_BY_ID.get(canonicalId)
  const en = BOT_PRESET_EN_BY_ID.get(canonicalId)
  return value === zh?.name || value === en?.name
}

export function isDefaultBotPresetRoleDescription(roleId: string, value: string): boolean {
  const canonicalId = BOT_PRESET_ID_BY_LOWER.get(roleId.trim().toLowerCase())
  if (!canonicalId) return false
  const zh = BOT_PRESET_ZH_BY_ID.get(canonicalId)
  const en = BOT_PRESET_EN_BY_ID.get(canonicalId)
  return value === zh?.description || value === en?.description
}

export interface BotSettings {
  /** Whether the Bot feature is globally enabled (defaults to true). */
  enabled?: boolean
  subagentRoles: SubagentRole[]
  /** Optional monotonic revision stamped by Main on authoritative writes to prevent cross-client stale overwrites. */
  revision?: number
}

export type BotSettingsPatchInput =
  | {
      op: 'set-enabled'
      enabled: boolean
    }
  | {
      op: 'upsert-role'
      roleId: string
      patch: Partial<SubagentRole>
    }
  | {
      op: 'add-role'
      role: SubagentRole
    }
  | {
      op: 'delete-role'
      roleId: string
    }
  | {
      op?: 'replace'
      enabled?: boolean
      subagentRoles: SubagentRole[]
      /** Required when replacing an existing versioned Bot settings record to prevent stale overwrites. */
      expectedRevision?: number
      revision?: number
    }

export interface BotSettingsBotSnapshot {
  id: string
  sessionId: string
  modelId: string
  reasoningEffort: string
  systemPrompt: string
  workingDirectory: string
  promptRevision: number
  status?: 'active' | 'paused'
  pauseReason?: 'user' | 'consecutive_failures' | null
}

export interface BotSettingsLookupResult extends BotSettings {
  /** Atomic promptRevision snapshot for the requested Bot ID captured in the same critical section. */
  botPromptRevision?: number
  /** Atomic Bot runtime metadata snapshot paired with roles and promptRevision. */
  botSnapshot?: BotSettingsBotSnapshot
}

export const DEFAULT_BOT_SETTINGS: BotSettings = Object.freeze({
  enabled: true,
  subagentRoles: DEFAULT_BOT_SUBAGENT_ROLES as SubagentRole[],
}) as BotSettings

export function normalizeBotSettings(raw: unknown): BotSettings {
  const source =
    typeof raw === 'object' && raw !== null
      ? (raw as { enabled?: unknown; subagentRoles?: unknown; revision?: unknown })
      : undefined
  const enabled = typeof source?.enabled === 'boolean' ? source.enabled : true
  const rawRoles = Array.isArray(source?.subagentRoles) ? source.subagentRoles : []
  const revision =
    typeof source?.revision === 'number' &&
    Number.isInteger(source.revision) &&
    source.revision >= 0
      ? source.revision
      : undefined

  // Pass 1: reserve all explicit non-empty IDs (case-insensitive) plus built-in preset IDs
  // so generated fallback IDs for malformed entries never collide with valid subsequent entries.
  const reservedLowerIds = new Set<string>(BOT_PRESET_ID_BY_LOWER.keys())
  for (const item of rawRoles) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const rec = item as Partial<Record<keyof SubagentRole, unknown>>
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (rawId) {
      reservedLowerIds.add(rawId.toLowerCase())
    }
  }

  const presetOverrides = new Map<string, SubagentRole>()
  const customRoles: SubagentRole[] = []
  const seenCustomLowerIds = new Set<string>()
  let generatedIndex = 0

  const allocateCustomId = (): string => {
    while (true) {
      generatedIndex += 1
      const candidate = `bot-role-custom-${generatedIndex}`
      const lower = candidate.toLowerCase()
      if (!reservedLowerIds.has(lower) && !seenCustomLowerIds.has(lower)) {
        reservedLowerIds.add(lower)
        return candidate
      }
    }
  }

  for (const item of rawRoles) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const rec = item as Partial<Record<keyof SubagentRole, unknown>>
    const rawId = typeof rec.id === 'string' ? rec.id.trim() : ''
    const modelId = typeof rec.modelId === 'string' ? rec.modelId.trim() : ''
    const reasoningEffort =
      typeof rec.reasoningEffort === 'string' && rec.reasoningEffort.trim().length > 0
        ? rec.reasoningEffort.trim()
        : 'default'

    const canonicalPresetId = rawId ? BOT_PRESET_ID_BY_LOWER.get(rawId.toLowerCase()) : undefined
    if (canonicalPresetId) {
      if (presetOverrides.has(canonicalPresetId)) continue
      const fallback = BOT_PRESET_ZH_BY_ID.get(canonicalPresetId)!
      presetOverrides.set(canonicalPresetId, {
        id: canonicalPresetId,
        name: typeof rec.name === 'string' ? rec.name : fallback.name,
        description: typeof rec.description === 'string' ? rec.description : fallback.description,
        modelId,
        reasoningEffort,
        preset: true,
        ...(rec.customizedName === true ? { customizedName: true } : {}),
        ...(rec.customizedDescription === true ? { customizedDescription: true } : {}),
      })
      continue
    }

    const id = rawId || allocateCustomId()
    const lowerId = id.toLowerCase()
    if (seenCustomLowerIds.has(lowerId)) continue
    seenCustomLowerIds.add(lowerId)
    customRoles.push({
      id,
      name: typeof rec.name === 'string' ? rec.name : '',
      description: typeof rec.description === 'string' ? rec.description : '',
      modelId,
      reasoningEffort,
    })
  }

  const normalizedPresets = DEFAULT_BOT_SUBAGENT_ROLES.map((preset) => {
    const override = presetOverrides.get(preset.id)
    return override ? { ...override, preset: true } : { ...preset }
  })

  return {
    enabled,
    subagentRoles: [...normalizedPresets, ...customRoles],
    ...(revision !== undefined ? { revision } : {}),
  }
}

export type SkillMode = 'auto' | 'explicit' | 'disabled'
export type SkillItemMode = 'default' | 'auto' | 'explicit' | 'disabled'
export type SkillTrigger = '$' | '#' | '/'
export interface SkillReference {
  start: number
  name: string
}

export interface SkillsSettings {
  defaultMode: SkillMode
  trigger?: SkillTrigger
  skills?: Record<string, SkillItemMode>
  pinnedSkills?: string[]
}

export const DEFAULT_SKILLS_SETTINGS: SkillsSettings = Object.freeze({
  defaultMode: 'auto',
  trigger: '$',
  skills: Object.freeze({}),
  pinnedSkills: Object.freeze([]) as unknown as string[],
})

export function normalizePinnedSkills(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

export function normalizeSkillsSettings(raw: unknown): SkillsSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {
      defaultMode: DEFAULT_SKILLS_SETTINGS.defaultMode,
      trigger: DEFAULT_SKILLS_SETTINGS.trigger,
      skills: {},
      pinnedSkills: [],
    }
  }
  const source = raw as Partial<Record<keyof SkillsSettings, unknown>>
  const trigger: SkillTrigger =
    source.trigger === '#' || source.trigger === '/'
      ? source.trigger
      : (DEFAULT_SKILLS_SETTINGS.trigger ?? '$')
  const defaultMode: SkillMode =
    source.defaultMode === 'explicit' || source.defaultMode === 'disabled'
      ? source.defaultMode
      : DEFAULT_SKILLS_SETTINGS.defaultMode
  const skills: Record<string, SkillItemMode> = {}
  if (
    typeof source.skills === 'object' &&
    source.skills !== null &&
    !Array.isArray(source.skills)
  ) {
    for (const [key, val] of Object.entries(source.skills as Record<string, unknown>)) {
      if (
        typeof key === 'string' &&
        key.trim().length > 0 &&
        (val === 'default' || val === 'auto' || val === 'explicit' || val === 'disabled')
      ) {
        skills[key] = val
      }
    }
  }
  return {
    trigger,
    defaultMode,
    skills,
    pinnedSkills: normalizePinnedSkills(source.pinnedSkills),
  }
}

export type EditorSendShortcut = 'enter' | 'cmdEnter'
export type EditorFollowUpMode = 'queue' | 'steer'

export interface EditorSettings {
  showContextUsage: boolean
  sendShortcut: EditorSendShortcut
  followUpMode: EditorFollowUpMode
}

export type SystemPromptLanguage =
  | 'en'
  | 'zh-CN'
  | 'zh-TW'
  | 'ja'
  | 'de'
  | 'es'
  | 'pt'
  | 'it'

export const ALL_SYSTEM_PROMPT_LANGUAGES: readonly SystemPromptLanguage[] = Object.freeze([
  'en',
  'zh-CN',
  'zh-TW',
  'ja',
  'de',
  'es',
  'pt',
  'it',
])

const VALID_SYSTEM_PROMPT_LANGUAGES = new Set<string>(ALL_SYSTEM_PROMPT_LANGUAGES)

export interface SystemPromptEnhancementSettings {
  /** Whether per-session unique system prompt enhancement is enabled. */
  enabled: boolean
  /** Whether every new session created from scratch (including newly spawned sub-agents) synthesizes its own enhanced system prompt. */
  alwaysEnhance?: boolean
  /** Whether multilingual construction is allowed; when false only English ('en') is used. */
  multilingualEnabled: boolean
  /** Allowed target languages sampled when multilingual construction is enabled (minimum 1 item). */
  allowedLanguages: SystemPromptLanguage[]
  /** Model ID used to synthesize the enhanced system prompt; empty falls back to default enabled model. */
  modelId: string
  /** Models that use the enhanced prompt. Omitted or null means all; [] means none. */
  appliedModelIds?: string[] | null
}

export const DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS: SystemPromptEnhancementSettings = Object.freeze({
  enabled: false,
  alwaysEnhance: false,
  multilingualEnabled: false,
  allowedLanguages: Object.freeze(['en']) as SystemPromptLanguage[],
  modelId: '',
}) as SystemPromptEnhancementSettings

export function normalizeSystemPromptEnhancementSettings(raw: unknown): SystemPromptEnhancementSettings {
  if (typeof raw !== 'object' || raw === null) {
    return {
      ...DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS,
      allowedLanguages: [...DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS.allowedLanguages],
    }
  }
  const value = raw as Partial<Record<keyof SystemPromptEnhancementSettings, unknown>>
  const enabled = typeof value.enabled === 'boolean'
    ? value.enabled
    : DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS.enabled
  const alwaysEnhance = typeof value.alwaysEnhance === 'boolean'
    ? value.alwaysEnhance
    : Boolean(DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS.alwaysEnhance)
  const multilingualEnabled = typeof value.multilingualEnabled === 'boolean'
    ? value.multilingualEnabled
    : DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS.multilingualEnabled

  const allowedLanguages: SystemPromptLanguage[] = []
  const seen = new Set<SystemPromptLanguage>()
  if (Array.isArray(value.allowedLanguages)) {
    for (const item of value.allowedLanguages) {
      if (typeof item === 'string' && VALID_SYSTEM_PROMPT_LANGUAGES.has(item)) {
        const lang = item as SystemPromptLanguage
        if (!seen.has(lang)) {
          seen.add(lang)
          allowedLanguages.push(lang)
        }
      }
    }
  }
  if (allowedLanguages.length === 0) {
    allowedLanguages.push('en')
  }

  const modelId = typeof value.modelId === 'string' ? value.modelId.trim() : ''
  const appliedModelIds = Array.isArray(value.appliedModelIds)
    ? [...new Set(value.appliedModelIds.flatMap((id) =>
        typeof id === 'string' && id.trim() ? [id.trim()] : [],
      ))]
    : value.appliedModelIds === null ? null : undefined

  return {
    enabled,
    alwaysEnhance,
    multilingualEnabled,
    allowedLanguages,
    modelId,
    ...(appliedModelIds !== undefined ? { appliedModelIds } : {}),
  }
}

export interface AppSettings {
  toolMode?: 'direct' | 'code' | 'code-only'
  defaultExecYieldMs?: number
  defaultWaitYieldMs?: number
  maxOutputTokens?: number
  excludedToolNames?: string[]
  directOnlyToolNames?: string[]
  disableWhenUnavailable?: boolean
  theme: ThemeMode
  locale: Locale
  modelId: string
  reasoningLevel: ReasoningLevel
  speed: Speed
  compactionThresholdPercent: number
  fastContextCompaction: boolean
  resumeUnfinishedConversations?: boolean
  preventSleep?: boolean
  showInMenuBar: boolean
  headlessCloseAction?: HeadlessCloseAction
  showBottomPanel: boolean
  terminalPosition: TerminalPosition
  cliProxyApi: CliProxyApiSettings
  webServer?: WebServerSettings
  profile?: UserProfileSettings
  themePreset?: string
  accentColor?: string
  backgroundColor?: string
  foregroundColor?: string
  uiFontFamily?: string
  uiFontWeight?: string
  codeFontFamily?: string
  codeFontWeight?: string
  contrast?: number
  compactMode?: boolean
  showLineNumbers?: boolean
  wordWrap?: boolean
  uiScale?: number
  uiFontSize?: number
  codeFontSize?: number
  fontSmoothing?: boolean
  localMemoryEnabled?: boolean
  toolAssistedMemoryEnabled?: boolean
  personality?: PersonalityTone
  shortcuts?: Record<string, ShortcutKeyBinding[]>
  modelSettings?: ModelSettingsConfig
  git?: GitSettings
  worktrees?: WorktreeSettings
  subagents?: SubagentsSettings
  bot?: BotSettings
  skills?: SkillsSettings
  editor?: EditorSettings
  systemPromptEnhancement?: SystemPromptEnhancementSettings
}

export interface WorktreeSetupInput {
    sessionId: string
    sourceTreePath: string
    worktreePath?: string
    branch?: string | null
    baseBranch?: string | null
    branchPrefix?: string | null
    environmentId?: string | null
    worktreeRootDir?: string
    fetchUpstream?: boolean
    /** When false, preserves project entity defaults instead of overwriting workLocation/environmentId. */
    updateProjectDefaults?: boolean
    onProgress?: (step: 'preparing' | 'checking_out' | 'setting_up' | 'ready' | 'error') => void
    onLog?: (chunk: string) => void
}

export interface WorktreeSetupResult {
    ok: boolean
    worktreePath?: string
    branch?: string
    error?: string
    exitCode?: number
}

export type { HookEventName } from './contributions.js'

export type HookHandlerType = 'command' | 'mcp_tool' | 'prompt' | 'agent'
export type HookSource = 'user' | 'project' | 'plugin' | 'system'
export type HookTrustStatus = 'managed' | 'untrusted' | 'trusted' | 'modified'

export interface CommandHookHandlerConfig {
    type: 'command'
    command: string
    timeout?: number
    async?: boolean
    statusMessage?: string
    additionalContextLimit?: number
}

export interface McpToolHookHandlerConfig {
    type: 'mcp_tool'
    server: string
    tool: string
    input?: Record<string, unknown>
    timeout?: number
    statusMessage?: string
}

export interface PromptHookHandlerConfig {
    type: 'prompt'
}

export interface AgentHookHandlerConfig {
    type: 'agent'
}

export type HookHandlerConfig =
    | CommandHookHandlerConfig
    | McpToolHookHandlerConfig
    | PromptHookHandlerConfig
    | AgentHookHandlerConfig

export interface MatcherGroup {
    matcher?: string
    hooks: HookHandlerConfig[]
}

export type HookEventsConfig = {
    [K in HookEventName]?: MatcherGroup[]
}

export interface HookState {
    enabled?: boolean
    trusted_hash?: string
}

export interface HooksConfigFile {
    description?: string
    hooks?: HookEventsConfig
    state?: Record<string, HookState>
}

export interface HookMetadata {
    key: string
    eventName: HookEventName
    matcher: string | null
    timeoutSec: number
    statusMessage: string | null
    additionalContextLimit: number | null
    sourcePath: string
    source: HookSource
    pluginId: string | null
    displayOrder: number
    enabled: boolean
    isManaged: boolean
    currentHash: string
    trustStatus: HookTrustStatus
    handler: HookHandlerConfig
    id?: string
    groupIndex?: number
    handlerIndex?: number
    trustedHash?: string
}

export interface HookConfiguration {
    file?: HooksConfigFile
    path?: string
    userConfigFile?: HooksConfigFile | null
    userConfigPath?: string | null
    userHooks?: HookMetadata[]
    projectHooks?: HookMetadata[]
    projectConfigs?: Record<string, { file: HooksConfigFile; path: string; hooks: HookMetadata[] }>
    [key: string]: unknown
}

export interface NotificationInput {
    message: string
    type?: 'info' | 'success' | 'warning' | 'error'
    title?: string
    durationMs?: number
}

export interface ScheduledTaskItem {
    skillReferences?: SkillReference[]
    id: string
    title: string
    schedule: string
    description?: string
    prompt: string
    enabled: boolean
    status?: 'active' | 'paused' | 'completed'
    unread?: boolean
    createdAt: number
    lastRunAt?: number | null
    lastAttemptAt?: number | null
    lastRunError?: string | null
    runIn?: string
    chatSessionId?: string | null
    chatTitle?: string
    notification?: string
    projectId?: string | null
    projectName?: string
    projectPath?: string
    modelId?: string
    modelLabel?: string
    reasoningLevel?: string
}

export interface ScheduleService {
    list(): Promise<readonly ScheduledTaskItem[]>
    save(tasks: readonly ScheduledTaskItem[]): Promise<void>
    claimRun?(taskId: string, schedule: string, period: number): Promise<string | null>
    settleRun?(taskId: string, period: number, claim: string, acceptedAt: number | null): Promise<void>
    recoverRun?(taskId: string): Promise<boolean>
}

export interface SkillUsageService {
    fetchUsageCounts(): Promise<Record<string, number>>
    recordUsage(skillName: string, delta?: number): void
    /** Latest composer-discovered skills shared with other plugins (e.g. chat edit). */
    getAvailableSkills?(): readonly any[]
    /** Publish composer-discovered skills for cross-plugin consumers. */
    setAvailableSkills?(skills: readonly any[]): void
    /** Subscribe to available skill catalog changes independently of usage counts. */
    subscribeAvailableSkills?(listener: () => void): () => void
    /** Current usage counts snapshot for React subscriptions. */
    getSnapshot?(): Record<string, number>
    /** Subscribe to usage count changes. */
    subscribe?(listener: () => void): () => void
}

export interface PersistenceService {
    init(): Promise<void>
    flush(): Promise<void>
}

export interface PendingSessionContext {
    projectId: string | null
    branch: string | null
    workLocation?: 'local' | 'worktree'
    environmentId?: string | null
    speed?: Speed
    standalone?: boolean
}

export interface UiService {
    getPendingSessionContext(): PendingSessionContext
    setPendingSessionContext(context: Partial<PendingSessionContext>): void
    isGroupCollapsed(groupKey: string): boolean
    toggleGroup(groupKey: string): void
    setSidebarCollapsed(collapsed: boolean): void
    isSidebarCollapsed?(): boolean
    toggleSidebar?(): void
    togglePinnedSummaryVisible?(): void
    setPinnedSummaryVisible?(visible: boolean, options?: { syncSession?: boolean }): void
    openSettings(section?: string, options?: unknown): void
    closeSettings?(): void
    pushToast(message: string, type?: 'info' | 'success' | 'warning' | 'error'): void
    subscribe?(listener: () => void): () => void
    getSnapshot?(): any
    emitEvent?(eventName: string, payload?: unknown): void
    writeClipboard?(text: string): Promise<void>
    getComposerDraft?(key: string): string | undefined
    getComposerDraftReferences?(key: string): SkillReference[] | undefined
    setComposerDraft?(key: string, draft: string, references?: readonly SkillReference[]): void
    clearComposerDraft?(key: string): void
    getComposerDraftAttachments?(key: string): readonly ComposerAttachment[] | undefined
    setComposerDraftAttachments?(
        key: string,
        attachments:
            | readonly ComposerAttachment[]
            | ((prev: readonly ComposerAttachment[]) => readonly ComposerAttachment[]),
    ): void
    clearComposerDraftAttachments?(key: string): void
    consumeComposerRestoredAttachments?(key: string): readonly ComposerImage[]
    openRightPanelTab?(tabId: string, options?: { activate?: boolean; params?: Record<string, unknown> }): void
    closeRightPanelTab?(tabId: string): void
    toggleRightSidebarCollapsed?(): void
    setRightSidebarCollapsed?(collapsed: boolean): void
    toggleBottomPanelVisible?(): void
    setBottomPanelVisible?(visible: boolean): void
    setBottomPanelHeight?(height: number): void
}

export interface ForkSessionExtraOptions {
    workLocation?: 'local' | 'worktree'
    worktreePath?: string
    environmentId?: string | null
    branch?: string | null
}

export interface SessionUnreadRevealRequest {
    /** Monotonic nonce so repeated unread reveals on the same session always trigger. */
    nonce: number
    /** Last visible assistant message ID seen before the session became unread, if known. */
    afterMessageId?: string
}

export interface SessionService {
    list(): Promise<readonly SessionItem[]>
    get(sessionId: string): Promise<SessionItem | undefined>
    create?(input?: {
        id?: string
        title?: string
        projectId?: string
        scheduleId?: string
        branch?: string
        workLocation?: string
        environmentId?: string | null
        modelId?: string
        reasoningEffort?: string
        /** When false, creates the session silently without changing currentSessionId. Defaults to true. */
        activate?: boolean
        /** When false, avoids overwriting project default workLocation/environmentId. Defaults to true. */
        updateProjectDefaults?: boolean
        [key: string]: unknown
    }): string | Promise<string>
    update(sessionId: string, patch: Partial<SessionItem>): Promise<void>
    broadcastRunStatus(sessionId: string, status: AgentRunStatus): Promise<void>
    getSnapshot?(): readonly SessionItem[]
    subscribe?(listener: (sessions: readonly SessionItem[]) => void): () => void
    getCurrentSessionId?(): string | null
    setCurrentSessionId?(id: string | null): void
    delete?(sessionId: string): Promise<void>
    setProject?(sessionId: string, projectId: string | null): Promise<void> | void
    setBranch?(sessionId: string, branch: string | null): Promise<void> | void
    setWorktree?(sessionId: string, setup: Partial<WorktreeSessionSetup>): Promise<void> | void
    renameSession?(sessionId: string, title: string): Promise<void> | void
    togglePin?(sessionId: string): Promise<void> | void
    markUnread?(sessionId: string, unread: SessionUnreadState): Promise<void> | void
    markRead?(sessionId: string): Promise<void> | void
    markUnreadManually?(sessionId: string): Promise<void> | void
    isManuallyMarkedUnread?(sessionId: string): boolean
    getUnreadRevealRequest?(sessionId: string): SessionUnreadRevealRequest | undefined
    consumeUnreadRevealRequest?(sessionId: string, nonce: number): void
    setLastReadAssistantMessageId?(sessionId: string, messageId: string): void
    getEntriesBySession?(): Record<string, any[]>
    getActiveRun?(sessionId: string): ActiveRunInfo | undefined
    subscribeRuns?(listener: () => void): () => void
    setSessionRuntimeSettings?(
        sessionId: string,
        settings: { modelId?: string; reasoningEffort?: string; speed?: Speed },
    ): void
    forkSession?(
        sessionId: string,
        atEntryId?: string,
        options?: ForkSessionExtraOptions,
    ): Promise<string | undefined>
}

export interface ProjectService {
    list(): Promise<readonly Project[]>
    save(project: Project): Promise<void>
    remove(projectPath: string): Promise<void>
    getSnapshot?(): readonly Project[]
    subscribe?(listener: (projects: readonly Project[]) => void): () => void
    togglePin?(projectId: string): Promise<void> | void
    update?(id: string, patch: Partial<Project>): Promise<void> | void
    selectDirectory?(title?: string): Promise<ProjectDirectorySelection | null>
    revealPath?(path: string): Promise<void>
}

export interface SettingsService {
    get(): Promise<AppSettings>
    update(patch: Partial<AppSettings>): Promise<void>
    getSnapshot?(): AppSettings
    subscribe?(listener: (settings: AppSettings) => void): () => void
    setTheme?(theme: ThemeMode): void
    setLocale?(locale: Locale): void
    setModelId?(modelId: string): void
    setReasoningLevel?(reasoningLevel: ReasoningLevel): void
    setSpeed?(speed: Speed): void
    setCompactionThresholdPercent?(percent: number): void
    setFastContextCompaction?(enabled: boolean): void
    setResumeUnfinishedConversations?(enabled: boolean): void
    setPreventSleep?(enabled: boolean): void
    setShowInMenuBar?(enabled: boolean): void
    setHeadlessCloseAction?(action: HeadlessCloseAction): void
    setShowBottomPanel?(enabled: boolean): void
    setTerminalPosition?(position: TerminalPosition): void
    setCliProxyApi?(partial: Partial<CliProxyApiSettings>): void
    setWebServer?(partial: Partial<WebServerSettings>): void
    setProfile?(partial: Partial<UserProfileSettings>): void
    setModelSettings?(partial: Partial<ModelSettingsConfig>): void
    setModelOrder?(modelOrder: string[]): void
    setModelEnabled?(modelId: string, enabled: boolean): void
    setModelReasoningLevelEnabled?(
        modelId: string,
        reasoningLevel: string,
        enabled: boolean,
        allReasoningLevels?: readonly string[],
    ): void
    setThemePreset?(themePreset: string): void
    setAccentColor?(accentColor: string): void
    setBackgroundColor?(backgroundColor: string): void
    setForegroundColor?(foregroundColor: string): void
    setUiFontFamily?(uiFontFamily: string): void
    setUiFontWeight?(uiFontWeight: string): void
    setCodeFontFamily?(codeFontFamily: string): void
    setCodeFontWeight?(codeFontWeight: string): void
    setContrast?(contrast: number): void
    setCompactMode?(compactMode: boolean): void
    setShowLineNumbers?(showLineNumbers: boolean): void
    setWordWrap?(wordWrap: boolean): void
    setUiScale?(uiScale: number): void
    setUiFontSize?(uiFontSize: number): void
    setCodeFontSize?(codeFontSize: number): void
    setFontSmoothing?(fontSmoothing: boolean): void
    setLocalMemoryEnabled?(enabled: boolean): void
    setToolAssistedMemoryEnabled?(enabled: boolean): void
    setPersonality?(personality: PersonalityTone): void
    setGitSettings?(partial: Partial<GitSettings>): void
    setWorktreeSettings?(partial: Partial<WorktreeSettings>): void
    setSubagentSettings?(partial: Partial<SubagentsSettings>): void
    setBotSettings?(partial: Partial<BotSettings>): void
    setSkillsSettings?(partial: Partial<SkillsSettings>): void
    setEditorSettings?(partial: Partial<EditorSettings>): void
    setSystemPromptEnhancement?(partial: Partial<SystemPromptEnhancementSettings>): void
    setAppearance?(partial: Partial<AppSettings>): void
    hydrate?(partial: Partial<AppSettings>): void
    /** Registers an in-flight settings save promise so cross-client actions can await confirmation. */
    registerPendingSave?(promise: Promise<unknown>): void
    /** Waits for all registered in-flight settings saves in this runtime to settle. */
    flushPendingSaves?(): Promise<void>
}

export interface DiscoveredWorktree {
    name: string
    path: string
    branch?: string
    headSha?: string
    mainRepo?: string
    mainRepoPath?: string
    gitDir?: string
    isGitWorktree?: boolean
}

export interface WorktreeDeleteResult {
    ok: boolean
    error?: string
}

export interface WorktreeService {
    setup(input: WorktreeSetupInput): Promise<WorktreeSetupResult>
    listWorktrees?(rootDir?: string): Promise<DiscoveredWorktree[]>
    deleteWorktree?(worktree: DiscoveredWorktree): Promise<WorktreeDeleteResult>
    resolveRootDir?(configuredRootDir?: string): Promise<string>
}

export interface HookService {
    load(projectPath: string): Promise<HookConfiguration>
    save(projectPath: string, config: HookConfiguration): Promise<void>
}

export interface NavigationService {
    navigate(to: string | { to: string; params?: Record<string, string> }): Promise<void>
    getNavigationItems?(): readonly NavigationContribution[]
    subscribe?(listener: () => void): () => void
}

export interface NotificationService {
    show(input: NotificationInput): void
}

export interface WebServerStatus {
    running: boolean
    host: string
    port: number
    url: string
    error?: string
}

export interface WebServerService {
    getStatus(): Promise<WebServerStatus>
    configure?(config: Partial<WebServerSettings>): Promise<void>
    start(config?: Partial<WebServerSettings>): Promise<WebServerStatus>
    stop(): Promise<WebServerStatus>
}

export type CliProxyTunnelPhase =
    | 'stopped'
    | 'connecting'
    | 'connected'
    | 'reconnecting'
    | 'error'

export interface CliProxyTunnelStatus {
    enabled: boolean
    phase: CliProxyTunnelPhase
    serverUuid: string
    serverName: string
    tunnelUrl: string
    connectedClients: number
    retryAttempt: number
    error?: string
    errorCode?: string
}

export interface TunnelSyncConfig {
    enabled: boolean
    baseUrl: string
    apiKey: string
    tunnelUuid?: string
    webPassword?: string
}

export interface CliProxyTunnelService {
    getStatus(): Promise<CliProxyTunnelStatus>
    syncConfig(config: TunnelSyncConfig): Promise<CliProxyTunnelStatus>
    subscribeStatus?(listener: (status: CliProxyTunnelStatus) => void): () => void
}

export interface FileSystemService {
    readFile(path: string): Promise<{ dataBase64: string }>
    readFileIfExists?(path: string): Promise<{ dataBase64: string } | null>
    writeFile(path: string, dataBase64: string): Promise<void>
    mkdirAll?(path: string): Promise<void>
    readDir?(path: string): Promise<{ name: string; isDirectory: boolean; isFile: boolean; path: string; isSymbolicLink?: boolean }[]>
    stat?(path: string): Promise<any>
    removeDir?(path: string): Promise<void>
    removeFile?(path: string): Promise<void>
    selectFilesAndFolders?(title?: string): Promise<Array<{ name: string; path: string; isDirectory: boolean }>>
    revealInFileManager?(path: string): Promise<void>
    getRuntimeInfo?(): Promise<{ platform: string; homeDir: string; userConfigDir: string; tempDir: string; isDebug?: boolean; appConfigDirName?: string }>
}

export interface ProcessRunOptions {
    command: string
    args: readonly string[]
    cwd?: string
    env?: Record<string, string>
    timeout?: number
}

export interface ProcessRunResult {
    exitCode: number
    stdout: string
    stderr: string
}

export interface ProcessService {
    run(options: ProcessRunOptions): Promise<ProcessRunResult>
}

export interface QueryMetricsOptions {
    timeGranularity?: 'hour' | 'day' | 'week' | 'month' | 'year'
    projectId?: string
    modelId?: string
    startTimeMs?: number
    endTimeMs?: number
    topSkillsLimit?: number
    topModelsLimit?: number
    groupBy?: 'project' | 'model'
    subAgentMode?: 'exclude' | 'include' | 'rollup'
}

export interface SessionMetricsService {
    queryMetrics(options?: QueryMetricsOptions): Promise<any>
}

export interface ChatSendPayload {
    text: string
    skillReferences?: SkillReference[]
    sessionId: string
    editMessageId?: string
    userEntryId?: string
    userEntryCreatedAt?: number
    images?: ComposerImage[]
    projectId?: string | null
    branch?: string | null
    workLocation?: 'local' | 'worktree'
    environmentId?: string | null
    followUpMode?: 'steer' | 'queue'
    modelId?: string
    reasoningEffort?: string
    onSessionAccepted?: (sessionId: string) => void
    onRunFinish?: (succeeded: boolean, errorMessage?: string, meta?: { aborted?: boolean }) => void | Promise<void>
    botId?: string | null
    claimToken?: string
    workingDirectory?: string
    clearProjectContext?: boolean
    customSystemPrompt?: string
    appendSystemPrompt?: string
    systemPromptRevision?: string
    expectedPromptRevision?: number
    ignoreGlobalSystemFiles?: boolean
    allowedToolNames?: readonly string[]
    retryDelaysMs?: readonly number[]
    retryOnAllErrors?: boolean
    turnVisibility?: EntryVisibility
    /** Optional visibility stamped specifically on the created user entry (defaults to turnVisibility). */
    userEntryVisibility?: EntryVisibility
    /** Optional trigger source forwarded to BeforeSessionRun hooks. */
    trigger?: 'user' | 'bot' | 'subagent-callback'
    /** Controls whether subagents execute synchronously or asynchronously in the background. */
    subagentExecutionMode?: 'sync' | 'async'
    /** When true, ensures subagent orchestration remains enabled for this run. */
    ensureSubagentsEnabled?: boolean
    /** Optional session-scoped subagent role presets overriding global subagent roles. */
    subagentRoles?: readonly SubagentRole[]
    requestApproval?: boolean
    /** When true, preserves the session's existing title and makes title-tool renames a no-op for this run. */
    preserveTitle?: boolean
    /** When false, avoids overwriting project default workLocation/environmentId during send/worktree setup. */
    updateProjectDefaults?: boolean
}

export interface AgentRunState {
    isStreaming: boolean
    activeRunId: string | null
    runState?: any
}

export interface ChatMessageService {
    getDisplayMessages(sessionId: string): readonly any[]
    getEntries(sessionId: string): readonly any[]
    /** Stable, deeply immutable entries for readers. Use getEntries for an editable copy. */
    getEntriesSnapshot?(sessionId: string): readonly any[]
    /** Only explicit user edits/retries/clears may authorize truncation; snapshots must omit options. */
    replaceSessionEntries(sessionId: string, entries: readonly any[], options?: { historyMutation: 'truncate' }): void
    subscribeMessages?(sessionId: string, listener: () => void): () => void
    ensureSessionLoaded?(sessionId: string): Promise<void>
    schedulePersist?(immediate?: boolean): void
    forkSession?(
        sessionId: string,
        atEntryId?: string,
        options?: ForkSessionExtraOptions,
    ): Promise<string | undefined>
    executeHook?(hookName: string, sessionId: string, context?: unknown): Promise<void>
    getToolOverlays?(sessionId: string): Readonly<Record<string, any>>
    subscribeToolOverlays?(sessionId: string, listener: () => void): () => void
    isCompacting?(sessionId: string): boolean
    subscribeCompaction?(sessionId: string, listener: () => void): () => void
    isBuildingSystemPrompt?(sessionId: string): boolean
    subscribeSystemPromptBuild?(sessionId: string, listener: () => void): () => void
    getWorktreeSetup?(sessionId: string): any
    subscribeWorktreeSetup?(sessionId: string, listener: () => void): () => void
    retryWorktreeSetup?(sessionId: string): Promise<{ ok: boolean }>
    continueAnywayWorktreeSetup?(sessionId: string): Promise<void>
    autoFixWorktreeSetup?(sessionId: string): Promise<void>
    toggleWorktreeSetupDetails?(sessionId: string): void
    approveTool?(toolId: string): void
    rejectTool?(toolId: string): void
    dequeueMessage?(sessionId: string, messageId: string): Promise<{ text: string; images?: any[] } | null | undefined>
    send?(payload: ChatSendPayload): Promise<string | null | undefined>
    stop?(sessionId?: string | null): void
    abort?(sessionId?: string | null): void
    compact?(focus: string, sessionId?: string | null): Promise<void>
    retrySession?(sessionId: string): Promise<void>
    resumeSession?(sessionId: string): Promise<string | null>
    isSessionResumable?(sessionId: string): boolean
    subscribeSessionResumable?(sessionId: string, listener: () => void): () => void
    getAgentRunState?(sessionId: string): AgentRunState
    subscribeAgentRunState?(sessionId: string, listener: () => void): () => void
    getSupportsImages?(sessionId?: string | null): boolean
    subscribeSupportsImages?(sessionId: string | null, listener: () => void): () => void
    getPrompts?(): readonly any[]
    subscribePrompts?(listener: () => void): () => void
}

export interface AgentRunService {
    send(payload: ChatSendPayload): Promise<string | null | undefined>
    stop(sessionId?: string | null): void
    isRemoteDelegated?(): boolean
    abort(sessionId?: string | null): void
    compact?(focus: string, sessionId?: string | null): Promise<void>
    retrySession?(sessionId: string): Promise<void>
    resumeSession?(sessionId: string): Promise<string | null>
    getRunState(sessionId: string): AgentRunState
    subscribeRunState(sessionId: string, listener: () => void): () => void
    getSupportsImages?(sessionId?: string | null): boolean
    subscribeSupportsImages?(sessionId: string | null, listener: () => void): () => void
    getPrompts?(): readonly any[]
    subscribePrompts?(listener: () => void): () => void
}

export interface ModelCatalogService {
    getModels(): readonly any[]
    getStatus?(): 'idle' | 'loading' | 'success' | 'error' | 'ready'
    getError?(): string | null
    subscribe?(listener: () => void): () => void
    refresh?(): Promise<void>
}

export interface SlotContributionItem<T = Record<string, unknown>> {
    id: string
    pluginId?: string
    slotName?: string
    order?: number
    component: any
    visible?: boolean | ((props: T) => boolean)
}

export interface SelectChatRendererOptions {
    target?: ChatRendererTarget | string
    scope?: ChatRendererTarget | string
    excludeIds?: readonly string[]
}

export interface RendererContributionsService {
    getSlotContributions<T = Record<string, unknown>>(slotName: string): readonly SlotContributionItem<T>[]
    subscribeSlot?(slotName: string, listener: () => void): () => void
    getChatRenderers?<T = unknown>(): readonly ChatRendererContribution<T>[]
    selectChatRenderer?<T = unknown>(value: T, options?: SelectChatRendererOptions): ChatRendererContribution<T> | undefined
    subscribeChatRenderers?(listener: () => void): () => void
    getComposerControls?(placement?: 'context' | 'toolbar-left' | 'toolbar-right'): readonly any[]
    subscribeComposerControls?(listener: () => void): () => void
    getAttachmentProviders?(): readonly any[]
    subscribeAttachmentProviders?(listener: () => void): () => void
    getSubmitPreprocessors?(): readonly any[]
    subscribeSubmitPreprocessors?(listener: () => void): () => void
    runSubmitPreprocessors?(payload: any, context?: any): Promise<any> | any
    getComponentWrappers?<P extends object = Record<string, unknown>>(componentName: string): readonly any[]
    subscribeComponentWrappers?(componentName: string, listener: () => void): () => void
}

export interface PersonalizationService {
    loadInstructions(): Promise<string>
    saveInstructions(content: string): Promise<void>
    deleteMemories?(): Promise<void>
}

export type SubAgentStatus =
    | 'queued'
    | 'running'
    | 'completed'
    | 'error'
    | 'aborted'

export type SubAgentIconId =
    | 'sparkle'
    | 'atom'
    | 'flower'
    | 'sun'
    | 'hexagon'
    | 'orbit'
    | 'flame'
    | 'brain'

export interface SubAgentAppearance {
    color: string
    icon: SubAgentIconId
}

export interface SubAgentRecord {
    id: string
    name: string
    color: string
    icon: SubAgentIconId
    parentSessionId: string
    sessionId: string
    modelId: string
    reasoningEffort?: string
    /** Execution speed captured from the prepared run, not current UI preferences. */
    speed?: string
    status: SubAgentStatus
    createdAt: number
    updatedAt: number
    parentToolCallId?: string
    lastMessage?: string
    errorMessage?: string
    completedAt?: number
    pausedMs?: number
    depth?: number
    parentAgentId?: string
    roleId?: string
    roleName?: string
    rolePrompt?: string
    /** Whether this subagent was dispatched in synchronous or asynchronous background mode. */
    executionMode?: 'sync' | 'async'
    /** Whether this subagent task originated from a user conversation turn or an internal background turn. */
    triggerOrigin?: 'user' | 'internal'
    /** Durable SubagentStart admission state so restarts never bypass pending or rejected start hooks. */
    startHookState?: 'pending' | 'accepted' | 'rejected'
    /** Timestamp (ms) when this subagent was permanently cleared from the session subagent list UI. */
    clearedAt?: number
}

/**
 * Returns true when a subagent has been cleared from UI lists and is not actively running/queued.
 */
export function isSubAgentCleared(
    agent: Pick<SubAgentRecord, 'status' | 'clearedAt'> | undefined | null,
): boolean {
    if (!agent) return false
    if (agent.status === 'running' || agent.status === 'queued') return false
    return typeof agent.clearedAt === 'number' && Number.isFinite(agent.clearedAt)
}

export interface SubAgentService {
    getAgents(parentSessionId?: string): readonly SubAgentRecord[]
    getAgent(agentId: string): SubAgentRecord | undefined
    isLive?(agentId: string): boolean
    subscribe(listener: () => void): () => void
    openTab(parentSessionId: string, agentId: string): void
    closeTab(parentSessionId: string, agentId: string): void
    focusTab(parentSessionId: string, agentId: string | null): void
    getOpenTabIds(parentSessionId: string): readonly string[]
    getFocusedId(parentSessionId: string): string | null
    getClearablePreCompactionCount?(parentSessionId: string): number
    subscribeClearablePreCompaction?(parentSessionId: string, listener: () => void): () => void
    clearPreCompactionCompleted?(parentSessionId: string): Promise<readonly string[]>
    spawn?(prompt: string, options?: any): Promise<any>
    sendMessage?(agentId: string, message: string): Promise<any>
    stopAgent?(agentId: string): Promise<any>
}

export interface PluginManagementInstallOptions {
    expectedRevision?: string
}

export interface PluginManagementActionOptions {
    expectedRevision?: string
}

export interface PluginManagementService {
    getPluginSummaries(): readonly PluginSummary[]
    subscribe?(listener: () => void): () => void
    activatePlugin(id: string, options?: PluginManagementActionOptions): Promise<void>
    deactivatePlugin(id: string, options?: PluginManagementActionOptions): Promise<void>
    enablePlugin?(id: string, options?: PluginManagementActionOptions): Promise<void>
    disablePlugin?(id: string, options?: PluginManagementActionOptions): Promise<void>
    reloadPlugin(id: string, options?: PluginManagementActionOptions): Promise<void>
    installPlugin?(spec: string, options?: PluginManagementInstallOptions): Promise<void>
    uninstallPlugin?(id: string, options?: PluginManagementActionOptions): Promise<void>
    isPluginActive(id: string): boolean
    getGraphDTO?(): ResolvedPluginGraphDTO | undefined
    refresh?(): Promise<void>
}

export interface DiscoveredGateway {
    instanceName: string
    host: string
    port: number
    addresses: string[]
    primaryAddress: string
    baseUrl: string
    product?: string
    version?: string
    authRequired: boolean
    authMethods?: string[]
    protocols?: string[]
    /** Legacy CPA advertisements only; draft advertisements omit this field. */
    features?: string[]
    endpoints?: Record<string, string>
    rawTxt?: Record<string, string>
    /** Draft mount path (e.g. "/" or "/ai"); present for draft advertisements. */
    path?: string
    /** Whether the gateway origin uses TLS; mirrors the TXT tls flag. */
    tls?: boolean
    /** Draft "id" / legacy "instance_id" value when advertised. */
    instanceId?: string
    /** Draft "role" / legacy "node_role" value when advertised. */
    nodeRole?: string
}

export interface GatewayDiscoveryService {
    discover(timeoutMs?: number): Promise<DiscoveredGateway[]>
}

export interface ServiceToken<T = unknown> {
    readonly id: string
    readonly __serviceType?: T
}

export function createServiceToken<T = unknown>(id: string): ServiceToken<T> {
    return { id }
}

export const SessionServiceToken = createServiceToken<SessionService>('host.services.sessions')
export const ProjectServiceToken = createServiceToken<ProjectService>('host.services.projects')
export const SettingsServiceToken = createServiceToken<SettingsService>('host.services.settings')
export const WorktreeServiceToken = createServiceToken<WorktreeService>('host.services.worktrees')
export const HookServiceToken = createServiceToken<HookService>('host.services.hooks')
export const NavigationServiceToken = createServiceToken<NavigationService>('host.services.navigation')
export const NotificationServiceToken = createServiceToken<NotificationService>('host.services.notifications')
export const ScheduleServiceToken = createServiceToken<ScheduleService>('host.services.schedule')
export const SkillUsageServiceToken = createServiceToken<SkillUsageService>('host.services.skillUsage')
export const PersistenceServiceToken = createServiceToken<PersistenceService>('host.services.persistence')
export const UiServiceToken = createServiceToken<UiService>('host.services.ui')
export const WebServerServiceToken = createServiceToken<WebServerService>('host.services.webserver')
export const FileSystemServiceToken = createServiceToken<FileSystemService>('host.services.filesystem')
export const PersonalizationServiceToken = createServiceToken<PersonalizationService>('host.services.personalization')
export const PluginManagementServiceToken = createServiceToken<PluginManagementService>('host.services.pluginManagement')
export const SessionMetricsServiceToken = createServiceToken<SessionMetricsService>('host.services.sessionMetrics')
export const ProcessServiceToken = createServiceToken<ProcessService>('host.services.process')
export const ChatMessageServiceToken = createServiceToken<ChatMessageService>('host.services.chatMessages')
export const AgentRunServiceToken = createServiceToken<AgentRunService>('host.services.agentRun')
export const AgentRuntimeServiceToken = createServiceToken<AgentRunService>('host.services.agentRuntime')
export const SubAgentServiceToken = createServiceToken<SubAgentService>('host.services.subAgents')
export const ModelCatalogServiceToken = createServiceToken<ModelCatalogService>('host.services.modelCatalog')
export const RendererContributionsServiceToken = createServiceToken<RendererContributionsService>('host.services.rendererContributions')
export const GatewayDiscoveryServiceToken = createServiceToken<GatewayDiscoveryService>('cpa.service.gateway-discovery')
export const TunnelServiceToken = createServiceToken<CliProxyTunnelService>('host.services.tunnel')

export const HOST_SERVICE_TOKENS = {
    sessions: SessionServiceToken,
    projects: ProjectServiceToken,
    settings: SettingsServiceToken,
    models: ModelCatalogServiceToken,
    modelCatalog: ModelCatalogServiceToken,
    worktrees: WorktreeServiceToken,
    hooks: HookServiceToken,
    navigation: NavigationServiceToken,
    notifications: NotificationServiceToken,
    schedule: ScheduleServiceToken,
    skillUsage: SkillUsageServiceToken,
    persistence: PersistenceServiceToken,
    ui: UiServiceToken,
    webServer: WebServerServiceToken,
    fileSystem: FileSystemServiceToken,
    personalization: PersonalizationServiceToken,
    pluginManagement: PluginManagementServiceToken,
    sessionMetrics: SessionMetricsServiceToken,
    process: ProcessServiceToken,
    chatMessages: ChatMessageServiceToken,
    agentRun: AgentRunServiceToken,
    agentRuntime: AgentRuntimeServiceToken,
    subAgents: SubAgentServiceToken,
    rendererContributions: RendererContributionsServiceToken,
    gatewayDiscovery: GatewayDiscoveryServiceToken,
    tunnel: TunnelServiceToken,
} as const

export interface HostServices {
    sessions: SessionService
    projects: ProjectService
    settings: SettingsService
    worktrees: WorktreeService
    hooks: HookService
    navigation: NavigationService
    notifications: NotificationService
    schedule: ScheduleService
    skillUsage: SkillUsageService
    persistence: PersistenceService
    ui?: UiService
    webServer?: WebServerService
    fileSystem?: FileSystemService
    personalization?: PersonalizationService
    pluginManagement?: PluginManagementService
    sessionMetrics?: SessionMetricsService
    process?: ProcessService
    chatMessages?: ChatMessageService
    agentRun?: AgentRunService
    models?: ModelCatalogService
    rendererContributions?: RendererContributionsService
    subAgents?: SubAgentService
    gatewayDiscovery?: GatewayDiscoveryService
    tunnel?: CliProxyTunnelService
}
