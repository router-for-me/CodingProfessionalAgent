import type {
  AppSettings,
  EditorSettings,
  GitSettings,
  ModelSettingsConfig,
  SubagentsSettings,
  UserProfileSettings,
  WorktreeSettings,
} from '@cpa/plugin-api'
import {
  getAppConfigDirName,
  DEFAULT_SUBAGENT_ROLES,
  BOT_PRESET_SUBAGENT_ROLE_IDS,
  DEFAULT_BOT_SUBAGENT_ROLES,
  DEFAULT_BOT_SUBAGENT_ROLES_EN,
  DEFAULT_BOT_SETTINGS,
  getBotPresetRoleDefault,
  isDefaultBotPresetRoleName,
  isDefaultBotPresetRoleDescription,
  isBotPresetSubagentRoleId,
  normalizeBotSettings,
  DEFAULT_SKILLS_SETTINGS,
  normalizePinnedSkills,
  normalizeSkillsSettings,
  ALL_SYSTEM_PROMPT_LANGUAGES,
  DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS,
  normalizeSystemPromptEnhancementSettings,
} from '@cpa/plugin-api'

export type {
  ActionPlatform,
  ActiveRunInfo,
  AgentRunStatus,
  AppSettings,
  BotSettings,
  CacheWarmingMode,
  CacheWarmingSettings,
  CliProxyApiSettings,
  CliProxyTunnelPhase,
  CliProxyTunnelService,
  CliProxyTunnelStatus,
  CommandHookHandlerConfig,
  EditorFollowUpMode,
  EditorSendShortcut,
  EditorSettings,
  GitMergeMethod,
  GitReviewPresentation,
  GitSettings,
  HeadlessCloseAction,
  HookConfiguration,
  HookEventName,
  HookHandlerConfig,
  HookMetadata,
  HooksConfigFile,
  HostServices,
  HookService,
  Locale,
  MatcherGroup,
  MessageRole,
  MessageStatus,
  ModelCustomConfig,
  ModelSettingsConfig,
  NavigationService,
  NotificationInput,
  NotificationService,
  PersonalityTone,
  Project,
  ProjectEnvironmentAction,
  ProjectEnvironmentScripts,
  ProjectService,
  PromptHookHandlerConfig,
  ReasoningLevel,
  SavedShortcutItem,
  SessionItem,
  SessionRightSidebarState,
  SessionService,
  SessionUnreadState,
  SettingsService,
  ShortcutItem,
  ShortcutKeyBinding,
  ShortcutsConfig,
  ShortcutsMap,
  SkillItemMode,
  SkillMode,
  SkillsSettings,
  Speed,
  SubagentRole,
  SubagentsSettings,
  SystemPromptEnhancementSettings,
  SystemPromptLanguage,
  TerminalPosition,
  ThemeMode,
  ToolStatus,
  TunnelSyncConfig,
  UserProfileSettings,
  WebServerSettings,
  WorktreeService,
  WorktreeSessionSetup,
  WorktreeSettings,
  WorktreeSetupInput,
  WorktreeSetupResult,
  WorktreeSetupStatus,
  WorktreeSetupStepStatus,
} from '@cpa/plugin-api'

export type Session = import('@cpa/plugin-api').SessionItem

export type MessagePart =
  | { type: 'text'; text: string }
  | {
      type: 'tool_call'
      id: string
      name: string
      args: Record<string, unknown>
      status: import('@cpa/plugin-api').ToolStatus
      result?: string
    }

export interface Message {
  id: string
  sessionId: string
  role: import('@cpa/plugin-api').MessageRole
  content: string
  parts?: MessagePart[]
  status?: import('@cpa/plugin-api').MessageStatus
  createdAt: number
}

export const DEFAULT_COMPACTION_THRESHOLD_PERCENT = 95
export const MIN_COMPACTION_THRESHOLD_PERCENT = 1
export const MAX_COMPACTION_THRESHOLD_PERCENT = 100

export function normalizeCompactionThresholdPercent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_COMPACTION_THRESHOLD_PERCENT
  }
  const rounded = Math.round(value)
  if (rounded <= 0) {
    return DEFAULT_COMPACTION_THRESHOLD_PERCENT
  }
  return Math.min(
    MAX_COMPACTION_THRESHOLD_PERCENT,
    Math.max(MIN_COMPACTION_THRESHOLD_PERCENT, rounded),
  )
}

export const DEFAULT_PROFILE: UserProfileSettings = {
  displayName: 'Luis Pater',
  handle: 'luispater',
  avatarUrl: '/avatar.png',
  isPrivate: true,
  tier: 'Pro',
}

export const DEFAULT_MODEL_SETTINGS: ModelSettingsConfig = {
  enableAll: true,
  defaultTtl: 300,
  models: {},
  modelOrder: [],
  cacheWarming: {
    mode: 'off',
    maxWarmingTime: 3600,
  },
}

export const DEFAULT_GIT_SETTINGS: GitSettings = {
  branchPrefix: 'cpa/',
  mergeMethod: 'merge',
  alwaysForcePush: false,
  createDraftPr: true,
  reviewPresentation: 'separate',
  autoMergeWhenReady: false,
  autoMergeInstructions: '',
  commitInstructions: '',
  prInstructions: '',
}

export const DEFAULT_WORKTREE_SETTINGS: WorktreeSettings = {
  rootDir: `~/${getAppConfigDirName()}/worktrees`,
  fetchUpstream: false,
  autoDeleteOld: true,
  deleteLimit: 15,
}

export const DEFAULT_SUBAGENT_SETTINGS: SubagentsSettings = {
  enabled: true,
  concurrency: 10,
  maxPerSession: 3,
  maxDepth: 1,
  roles: [...DEFAULT_SUBAGENT_ROLES],
}

export {
  DEFAULT_SUBAGENT_ROLES,
  BOT_PRESET_SUBAGENT_ROLE_IDS,
  DEFAULT_BOT_SUBAGENT_ROLES,
  DEFAULT_BOT_SUBAGENT_ROLES_EN,
  DEFAULT_BOT_SETTINGS,
  getBotPresetRoleDefault,
  isDefaultBotPresetRoleName,
  isDefaultBotPresetRoleDescription,
  isBotPresetSubagentRoleId,
  normalizeBotSettings,
  DEFAULT_SKILLS_SETTINGS,
  normalizePinnedSkills,
  normalizeSkillsSettings,
  ALL_SYSTEM_PROMPT_LANGUAGES,
  DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS,
  normalizeSystemPromptEnhancementSettings,
}

export const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  showContextUsage: true,
  sendShortcut: 'cmdEnter',
  followUpMode: 'steer',
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  locale: 'zh-CN',
  modelId: '',
  reasoningLevel: '',
  speed: 'standard',
  compactionThresholdPercent: DEFAULT_COMPACTION_THRESHOLD_PERCENT,
  fastContextCompaction: true,
  resumeUnfinishedConversations: true,
  preventSleep: true,
  showInMenuBar: true,
  headlessCloseAction: 'continue_headless',
  showBottomPanel: true,
  terminalPosition: 'bottom',
  cliProxyApi: { baseUrl: '', apiKey: '' },
  webServer: {
    enabled: false,
    host: '127.0.0.1',
    port: 18080,
    password: '',
  },
  profile: DEFAULT_PROFILE,
  themePreset: 'codex',
  accentColor: '#339CFF',
  backgroundColor: '#181818',
  foregroundColor: '#FFFFFF',
  uiFontFamily: 'system',
  uiFontWeight: 'normal',
  codeFontFamily: 'system',
  codeFontWeight: 'normal',
  contrast: 60,
  compactMode: false,
  showLineNumbers: true,
  wordWrap: true,
  uiScale: 100,
  uiFontSize: 14,
  codeFontSize: 12,
  fontSmoothing: true,
  localMemoryEnabled: true,
  toolAssistedMemoryEnabled: false,
  personality: 'pragmatic',
  modelSettings: DEFAULT_MODEL_SETTINGS,
  git: DEFAULT_GIT_SETTINGS,
  worktrees: DEFAULT_WORKTREE_SETTINGS,
  subagents: DEFAULT_SUBAGENT_SETTINGS,
  bot: normalizeBotSettings(undefined),
  skills: DEFAULT_SKILLS_SETTINGS,
  editor: DEFAULT_EDITOR_SETTINGS,
  systemPromptEnhancement: {
    ...DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS,
    allowedLanguages: [...DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS.allowedLanguages],
  },
}

export const MOCK_MODELS: readonly { id: string; label: string }[] = []

export type {
  AssistantEntry,
  CompactionEntry,
  ContentBlock,
  ConversationEntry,
  DisplayMessage,
  StopReason,
  ToolResultEntry,
  Usage,
  UserEntry,
} from '@/features/agent-runtime/session/types'
