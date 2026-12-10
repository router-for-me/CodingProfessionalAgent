import { create } from 'zustand'
import i18n from '@/i18n'
import {
  DEFAULT_PROFILE,
  DEFAULT_SETTINGS,
  DEFAULT_MODEL_SETTINGS,
  DEFAULT_GIT_SETTINGS,
  DEFAULT_WORKTREE_SETTINGS,
  DEFAULT_SUBAGENT_SETTINGS,
  DEFAULT_BOT_SETTINGS,
  DEFAULT_SKILLS_SETTINGS,
  normalizePinnedSkills,
  DEFAULT_EDITOR_SETTINGS,
  DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS,
  normalizeBotSettings,
  normalizeCompactionThresholdPercent,
  normalizeSystemPromptEnhancementSettings,
  type AppSettings,
  type BotSettings,
  type CliProxyApiSettings,
  type EditorSettings,
  type GitSettings,
  type HeadlessCloseAction,
  type Locale,
  type ModelSettingsConfig,
  type PersonalityTone,
  type ReasoningLevel,
  type SkillsSettings,
  type Speed,
  type SubagentsSettings,
  type SystemPromptEnhancementSettings,
  type TerminalPosition,
  type ThemeMode,
  type UserProfileSettings,
  type WebServerSettings,
  type WorktreeSettings,
} from '@/types/models'

interface SettingsState {
  settings: AppSettings
  setTheme: (theme: ThemeMode) => void
  setLocale: (locale: Locale) => void
  setModelId: (modelId: string) => void
  setReasoningLevel: (reasoningLevel: ReasoningLevel) => void
  setSpeed: (speed: Speed) => void
  setCompactionThresholdPercent: (percent: number) => void
  setFastContextCompaction: (enabled: boolean) => void
  setResumeUnfinishedConversations: (enabled: boolean) => void
  setPreventSleep: (enabled: boolean) => void
  setShowInMenuBar: (enabled: boolean) => void
  setHeadlessCloseAction: (action: HeadlessCloseAction) => void
  setShowBottomPanel: (enabled: boolean) => void
  setTerminalPosition: (position: TerminalPosition) => void
  setCliProxyApi: (partial: Partial<CliProxyApiSettings>) => void
  setWebServer: (partial: Partial<WebServerSettings>) => void
  setProfile: (partial: Partial<UserProfileSettings>) => void
  setModelSettings: (partial: Partial<ModelSettingsConfig>) => void
  setModelOrder: (modelOrder: string[]) => void
  setModelEnabled: (modelId: string, enabled: boolean) => void
  setModelReasoningLevelEnabled: (
    modelId: string,
    reasoningLevel: string,
    enabled: boolean,
    allReasoningLevels?: readonly string[],
  ) => void
  setThemePreset: (themePreset: string) => void
  setAccentColor: (accentColor: string) => void
  setBackgroundColor: (backgroundColor: string) => void
  setForegroundColor: (foregroundColor: string) => void
  setUiFontFamily: (uiFontFamily: string) => void
  setUiFontWeight: (uiFontWeight: string) => void
  setCodeFontFamily: (codeFontFamily: string) => void
  setCodeFontWeight: (codeFontWeight: string) => void
  setContrast: (contrast: number) => void
  setCompactMode: (compactMode: boolean) => void
  setShowLineNumbers: (showLineNumbers: boolean) => void
  setWordWrap: (wordWrap: boolean) => void
  setUiScale: (uiScale: number) => void
  setUiFontSize: (uiFontSize: number) => void
  setCodeFontSize: (codeFontSize: number) => void
  setFontSmoothing: (fontSmoothing: boolean) => void
  setLocalMemoryEnabled: (enabled: boolean) => void
  setToolAssistedMemoryEnabled: (enabled: boolean) => void
  setPersonality: (personality: PersonalityTone) => void
  setGitSettings: (partial: Partial<GitSettings>) => void
  setWorktreeSettings: (partial: Partial<WorktreeSettings>) => void
  setSubagentSettings: (partial: Partial<SubagentsSettings>) => void
  setBotSettings: (partial: Partial<BotSettings>) => void
  setSkillsSettings: (partial: Partial<SkillsSettings>) => void
  setEditorSettings: (partial: Partial<EditorSettings>) => void
  setSystemPromptEnhancement: (partial: Partial<SystemPromptEnhancementSettings>) => void
  setAppearance: (partial: Partial<AppSettings>) => void
  hydrate: (partial: Partial<AppSettings>) => void
}

export const useSettingsStore = create<SettingsState>((set) => ({
  settings: { ...DEFAULT_SETTINGS },

  setTheme: (theme) =>
    set((state) => ({
      settings: { ...state.settings, theme },
    })),

  setLocale: (locale) => {
    void i18n.changeLanguage(locale)
    set((state) => ({
      settings: { ...state.settings, locale },
    }))
  },

  setModelId: (modelId) =>
    set((state) => ({
      settings: { ...state.settings, modelId },
    })),

  setReasoningLevel: (reasoningLevel) =>
    set((state) => ({
      settings: { ...state.settings, reasoningLevel },
    })),

  setSpeed: (speed) =>
    set((state) => ({
      settings: { ...state.settings, speed },
    })),

  setCompactionThresholdPercent: (percent) =>
    set((state) => ({
      settings: {
        ...state.settings,
        compactionThresholdPercent: normalizeCompactionThresholdPercent(percent),
      },
    })),

  setFastContextCompaction: (enabled) =>
    set((state) => ({
      settings: {
        ...state.settings,
        fastContextCompaction: enabled,
      },
    })),

  setResumeUnfinishedConversations: (enabled) =>
    set((state) => ({
      settings: {
        ...state.settings,
        resumeUnfinishedConversations: enabled,
      },
    })),

  setPreventSleep: (enabled) =>
    set((state) => ({
      settings: {
        ...state.settings,
        preventSleep: enabled,
      },
    })),

  setShowInMenuBar: (showInMenuBar) =>
    set((state) => ({
      settings: {
        ...state.settings,
        showInMenuBar,
      },
    })),

  setHeadlessCloseAction: (headlessCloseAction) =>
    set((state) => ({
      settings: {
        ...state.settings,
        headlessCloseAction,
      },
    })),

  setShowBottomPanel: (showBottomPanel) =>
    set((state) => ({
      settings: {
        ...state.settings,
        showBottomPanel,
      },
    })),

  setTerminalPosition: (terminalPosition) =>
    set((state) => ({
      settings: {
        ...state.settings,
        terminalPosition,
      },
    })),

  setCliProxyApi: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        cliProxyApi: {
          ...state.settings.cliProxyApi,
          ...partial,
        },
      },
    })),

  setWebServer: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        webServer: {
          ...(state.settings.webServer ?? DEFAULT_SETTINGS.webServer!),
          ...partial,
        },
      },
    })),

  setProfile: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        profile: {
          ...(state.settings.profile ?? DEFAULT_PROFILE),
          ...partial,
        },
      },
    })),

  setModelSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        modelSettings: {
          ...(state.settings.modelSettings ?? DEFAULT_MODEL_SETTINGS),
          ...partial,
        },
      },
    })),

  setModelOrder: (modelOrder) =>
    set((state) => ({
      settings: {
        ...state.settings,
        modelSettings: {
          ...(state.settings.modelSettings ?? DEFAULT_MODEL_SETTINGS),
          modelOrder,
        },
      },
    })),

  setModelEnabled: (modelId, enabled) =>
    set((state) => {
      const current = state.settings.modelSettings ?? DEFAULT_MODEL_SETTINGS
      const modelConfig = current.models[modelId] ?? { enabled: true }
      return {
        settings: {
          ...state.settings,
          modelSettings: {
            ...current,
            models: {
              ...current.models,
              [modelId]: {
                ...modelConfig,
                enabled,
              },
            },
          },
        },
      }
    }),

  setModelReasoningLevelEnabled: (modelId, reasoningLevel, enabled, allReasoningLevels) =>
    set((state) => {
      const current = state.settings.modelSettings ?? DEFAULT_MODEL_SETTINGS
      const modelConfig = current.models[modelId] ?? { enabled: true }
      const currentLevels = modelConfig.enabledReasoningLevels
        ? [...modelConfig.enabledReasoningLevels]
        : allReasoningLevels
          ? [...allReasoningLevels]
          : [reasoningLevel]

      let nextLevels: string[]
      if (enabled) {
        if (!currentLevels.includes(reasoningLevel)) {
          nextLevels = [...currentLevels, reasoningLevel]
        } else {
          nextLevels = currentLevels
        }
      } else {
        nextLevels = currentLevels.filter((lvl) => lvl !== reasoningLevel)
      }

      return {
        settings: {
          ...state.settings,
          modelSettings: {
            ...current,
            models: {
              ...current.models,
              [modelId]: {
                ...modelConfig,
                enabledReasoningLevels: nextLevels,
              },
            },
          },
        },
      }
    }),

  setThemePreset: (themePreset) =>
    set((state) => ({
      settings: { ...state.settings, themePreset },
    })),

  setAccentColor: (accentColor) =>
    set((state) => ({
      settings: { ...state.settings, accentColor },
    })),

  setBackgroundColor: (backgroundColor) =>
    set((state) => ({
      settings: { ...state.settings, backgroundColor },
    })),

  setForegroundColor: (foregroundColor) =>
    set((state) => ({
      settings: { ...state.settings, foregroundColor },
    })),

  setUiFontFamily: (uiFontFamily) =>
    set((state) => ({
      settings: { ...state.settings, uiFontFamily },
    })),

  setUiFontWeight: (uiFontWeight) =>
    set((state) => ({
      settings: { ...state.settings, uiFontWeight },
    })),

  setCodeFontFamily: (codeFontFamily) =>
    set((state) => ({
      settings: { ...state.settings, codeFontFamily },
    })),

  setCodeFontWeight: (codeFontWeight) =>
    set((state) => ({
      settings: { ...state.settings, codeFontWeight },
    })),

  setContrast: (contrast) =>
    set((state) => ({
      settings: { ...state.settings, contrast },
    })),

  setCompactMode: (compactMode) =>
    set((state) => ({
      settings: { ...state.settings, compactMode },
    })),

  setShowLineNumbers: (showLineNumbers) =>
    set((state) => ({
      settings: { ...state.settings, showLineNumbers },
    })),

  setWordWrap: (wordWrap) =>
    set((state) => ({
      settings: { ...state.settings, wordWrap },
    })),

  setUiScale: (uiScale) =>
    set((state) => ({
      settings: { ...state.settings, uiScale },
    })),

  setUiFontSize: (uiFontSize) =>
    set((state) => ({
      settings: { ...state.settings, uiFontSize },
    })),

  setCodeFontSize: (codeFontSize) =>
    set((state) => ({
      settings: { ...state.settings, codeFontSize },
    })),

  setFontSmoothing: (fontSmoothing) =>
    set((state) => ({
      settings: { ...state.settings, fontSmoothing },
    })),

  setLocalMemoryEnabled: (localMemoryEnabled) =>
    set((state) => ({
      settings: { ...state.settings, localMemoryEnabled },
    })),

  setToolAssistedMemoryEnabled: (toolAssistedMemoryEnabled) =>
    set((state) => ({
      settings: { ...state.settings, toolAssistedMemoryEnabled },
    })),

  setPersonality: (personality) =>
    set((state) => ({
      settings: { ...state.settings, personality },
    })),

  setGitSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        git: {
          ...(state.settings.git ?? DEFAULT_GIT_SETTINGS),
          ...partial,
        },
      },
    })),

  setWorktreeSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        worktrees: {
          ...(state.settings.worktrees ?? DEFAULT_WORKTREE_SETTINGS),
          ...partial,
        },
      },
    })),

  setSubagentSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        subagents: {
          ...(state.settings.subagents ?? DEFAULT_SUBAGENT_SETTINGS),
          ...partial,
        },
      },
    })),

  setBotSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        bot: normalizeBotSettings({
          ...(state.settings.bot ?? DEFAULT_BOT_SETTINGS),
          ...partial,
        }),
      },
    })),

  setSkillsSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        skills: {
          ...(state.settings.skills ?? DEFAULT_SKILLS_SETTINGS),
          ...partial,
          ...(partial.pinnedSkills !== undefined
            ? { pinnedSkills: normalizePinnedSkills(partial.pinnedSkills) }
            : {}),
        },
      },
    })),

  setEditorSettings: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        editor: {
          ...(state.settings.editor ?? DEFAULT_EDITOR_SETTINGS),
          ...partial,
        },
      },
    })),

  setSystemPromptEnhancement: (partial) =>
    set((state) => ({
      settings: {
        ...state.settings,
        systemPromptEnhancement: normalizeSystemPromptEnhancementSettings({
          ...(state.settings.systemPromptEnhancement ?? DEFAULT_SYSTEM_PROMPT_ENHANCEMENT_SETTINGS),
          ...partial,
        }),
      },
    })),

  setAppearance: (partial) =>
    set((state) => ({
      settings: { ...state.settings, ...partial },
    })),

  hydrate: (partial) => {
    if (partial.locale) {
      void i18n.changeLanguage(partial.locale)
    }
    set((state) => {
      const settings = { ...state.settings, ...partial }
      settings.compactionThresholdPercent = normalizeCompactionThresholdPercent(
        settings.compactionThresholdPercent,
      )
      settings.fastContextCompaction =
        typeof settings.fastContextCompaction === 'boolean'
          ? settings.fastContextCompaction
          : DEFAULT_SETTINGS.fastContextCompaction
      settings.resumeUnfinishedConversations =
        typeof settings.resumeUnfinishedConversations === 'boolean'
          ? settings.resumeUnfinishedConversations
          : DEFAULT_SETTINGS.resumeUnfinishedConversations
      settings.preventSleep =
        typeof settings.preventSleep === 'boolean'
          ? settings.preventSleep
          : DEFAULT_SETTINGS.preventSleep
      settings.showInMenuBar =
        typeof settings.showInMenuBar === 'boolean'
          ? settings.showInMenuBar
          : DEFAULT_SETTINGS.showInMenuBar
      settings.headlessCloseAction =
        settings.headlessCloseAction === 'quit' || settings.headlessCloseAction === 'continue_headless'
          ? settings.headlessCloseAction
          : DEFAULT_SETTINGS.headlessCloseAction
      settings.showBottomPanel =
        typeof settings.showBottomPanel === 'boolean'
          ? settings.showBottomPanel
          : DEFAULT_SETTINGS.showBottomPanel
      settings.terminalPosition =
        settings.terminalPosition === 'right' || settings.terminalPosition === 'bottom'
          ? settings.terminalPosition
          : DEFAULT_SETTINGS.terminalPosition
      settings.localMemoryEnabled =
        typeof settings.localMemoryEnabled === 'boolean'
          ? settings.localMemoryEnabled
          : DEFAULT_SETTINGS.localMemoryEnabled
      settings.toolAssistedMemoryEnabled =
        typeof settings.toolAssistedMemoryEnabled === 'boolean'
          ? settings.toolAssistedMemoryEnabled
          : DEFAULT_SETTINGS.toolAssistedMemoryEnabled
      settings.personality =
        settings.personality || DEFAULT_SETTINGS.personality
      if (partial.webServer) {
        settings.webServer = {
          ...(state.settings.webServer ?? DEFAULT_SETTINGS.webServer!),
          ...partial.webServer,
        }
      }
      if (partial.profile) {
        settings.profile = {
          ...DEFAULT_PROFILE,
          ...partial.profile,
        }
      }
      if (partial.modelSettings) {
        settings.modelSettings = {
          enableAll:
            typeof partial.modelSettings.enableAll === 'boolean'
              ? partial.modelSettings.enableAll
              : DEFAULT_MODEL_SETTINGS.enableAll,
          defaultTtl:
            typeof partial.modelSettings.defaultTtl === 'number' &&
            Number.isFinite(partial.modelSettings.defaultTtl) &&
            partial.modelSettings.defaultTtl > 0
              ? Math.floor(partial.modelSettings.defaultTtl)
              : (DEFAULT_MODEL_SETTINGS.defaultTtl ?? 300),
          models:
            typeof partial.modelSettings.models === 'object' &&
            partial.modelSettings.models !== null
              ? partial.modelSettings.models
              : {},
          modelOrder: Array.isArray(partial.modelSettings.modelOrder)
            ? partial.modelSettings.modelOrder.filter(
                (id): id is string => typeof id === 'string',
              )
            : [],
          cacheWarming: {
            mode:
              partial.modelSettings.cacheWarming?.mode === 'streaming' ||
              partial.modelSettings.cacheWarming?.mode === 'idle' ||
              partial.modelSettings.cacheWarming?.mode === 'off'
                ? partial.modelSettings.cacheWarming.mode
                : (DEFAULT_MODEL_SETTINGS.cacheWarming?.mode ?? 'off'),
            maxWarmingTime:
              typeof partial.modelSettings.cacheWarming?.maxWarmingTime === 'number' &&
              Number.isFinite(partial.modelSettings.cacheWarming.maxWarmingTime) &&
              partial.modelSettings.cacheWarming.maxWarmingTime > 0
                ? Math.floor(partial.modelSettings.cacheWarming.maxWarmingTime)
                : (DEFAULT_MODEL_SETTINGS.cacheWarming?.maxWarmingTime ?? 3600),
          },
          ...(typeof partial.modelSettings.gemini4PeriodicTable === 'boolean'
            ? { gemini4PeriodicTable: partial.modelSettings.gemini4PeriodicTable }
            : {}),
        }
      }
      if (partial.git) {
        settings.git = {
          ...(state.settings.git ?? DEFAULT_GIT_SETTINGS),
          ...partial.git,
        }
      }
      if (partial.worktrees) {
        settings.worktrees = {
          ...(state.settings.worktrees ?? DEFAULT_WORKTREE_SETTINGS),
          ...partial.worktrees,
        }
      }
      if (partial.subagents) {
        settings.subagents = {
          ...(state.settings.subagents ?? DEFAULT_SUBAGENT_SETTINGS),
          ...partial.subagents,
          roles: Array.isArray(partial.subagents.roles)
            ? partial.subagents.roles
            : (state.settings.subagents?.roles ?? DEFAULT_SUBAGENT_SETTINGS.roles ?? []),
        }
      }
      if (partial.bot !== undefined) {
        settings.bot = normalizeBotSettings({
          ...(state.settings.bot ?? DEFAULT_BOT_SETTINGS),
          ...partial.bot,
        })
      } else if (!settings.bot) {
        settings.bot = normalizeBotSettings(undefined)
      }
      if (partial.skills) {
        settings.skills = {
          trigger:
            partial.skills.trigger === '#' || partial.skills.trigger === '/'
              ? partial.skills.trigger
              : partial.skills.trigger === '$'
                ? '$'
                : (state.settings.skills?.trigger ?? DEFAULT_SKILLS_SETTINGS.trigger),
          defaultMode:
            partial.skills.defaultMode === 'explicit' ||
            partial.skills.defaultMode === 'disabled' ||
            partial.skills.defaultMode === 'auto'
              ? partial.skills.defaultMode
              : (state.settings.skills?.defaultMode ?? DEFAULT_SKILLS_SETTINGS.defaultMode),
          skills:
            typeof partial.skills.skills === 'object' && partial.skills.skills !== null
              ? { ...(state.settings.skills?.skills ?? {}), ...partial.skills.skills }
              : (state.settings.skills?.skills ?? DEFAULT_SKILLS_SETTINGS.skills ?? {}),
          pinnedSkills: Array.isArray(partial.skills.pinnedSkills)
            ? normalizePinnedSkills(partial.skills.pinnedSkills)
            : [...(state.settings.skills?.pinnedSkills ?? DEFAULT_SKILLS_SETTINGS.pinnedSkills ?? [])],
        }
      }
      if (partial.editor) {
        settings.editor = {
          ...(state.settings.editor ?? DEFAULT_EDITOR_SETTINGS),
          ...partial.editor,
        }
      }
      settings.systemPromptEnhancement = normalizeSystemPromptEnhancementSettings(
        partial.systemPromptEnhancement ?? state.settings.systemPromptEnhancement,
      )
      return { settings }
    })
  },
}))
