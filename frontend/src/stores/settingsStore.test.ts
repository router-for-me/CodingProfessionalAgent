import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@/types/models'
import { useSettingsStore } from './settingsStore'

describe('settingsStore', () => {
  beforeEach(() => {
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } })
  })

  it('toggles resumeUnfinishedConversations', () => {
    expect(useSettingsStore.getState().settings.resumeUnfinishedConversations).toBe(true)
    useSettingsStore.getState().setResumeUnfinishedConversations(false)
    expect(useSettingsStore.getState().settings.resumeUnfinishedConversations).toBe(false)
    useSettingsStore.getState().setResumeUnfinishedConversations(true)
    expect(useSettingsStore.getState().settings.resumeUnfinishedConversations).toBe(true)
  })

  it('toggles preventSleep', () => {
    expect(useSettingsStore.getState().settings.preventSleep).toBe(true)
    useSettingsStore.getState().setPreventSleep(false)
    expect(useSettingsStore.getState().settings.preventSleep).toBe(false)
    useSettingsStore.getState().setPreventSleep(true)
    expect(useSettingsStore.getState().settings.preventSleep).toBe(true)
  })

  it('defaults and hydrates the configured skill trigger', () => {
    useSettingsStore.getState().hydrate({ skills: { defaultMode: 'auto', trigger: '#' } })
    expect(useSettingsStore.getState().settings.skills?.trigger).toBe('#')
    useSettingsStore.getState().hydrate({ skills: { defaultMode: 'auto', trigger: 'invalid' as any } })
    expect(useSettingsStore.getState().settings.skills?.trigger).toBe('#')
    useSettingsStore.getState().setSkillsSettings({ trigger: '/' })
    expect(useSettingsStore.getState().settings.skills?.trigger).toBe('/')
  })

  it('normalizes, updates, and hydrates pinnedSkills in skills settings', () => {
    expect(useSettingsStore.getState().settings.skills?.pinnedSkills).toEqual([])

    useSettingsStore.getState().setSkillsSettings({
      pinnedSkills: ['  gh-issue  ', 'fix-issue', 'GH-ISSUE', ''],
    })
    expect(useSettingsStore.getState().settings.skills?.pinnedSkills).toEqual([
      'gh-issue',
      'fix-issue',
    ])

    // Partial hydration without pinnedSkills preserves existing pinnedSkills
    useSettingsStore.getState().hydrate({ skills: { defaultMode: 'explicit' } })
    expect(useSettingsStore.getState().settings.skills?.defaultMode).toBe('explicit')
    expect(useSettingsStore.getState().settings.skills?.pinnedSkills).toEqual([
      'gh-issue',
      'fix-issue',
    ])

    // Full hydration with new pinnedSkills replaces and normalizes them
    useSettingsStore.getState().hydrate({
      skills: {
        defaultMode: 'auto',
        pinnedSkills: ['code-review', 'CODE-REVIEW', '  '],
      },
    })
    expect(useSettingsStore.getState().settings.skills?.pinnedSkills).toEqual(['code-review'])

    // Hydrating empty array clears all pinned skills
    useSettingsStore.getState().hydrate({
      skills: { defaultMode: 'auto', pinnedSkills: [] },
    })
    expect(useSettingsStore.getState().settings.skills?.pinnedSkills).toEqual([])
  })

  it('hydrates preventSleep properly', () => {
    useSettingsStore.getState().hydrate({ preventSleep: false })
    expect(useSettingsStore.getState().settings.preventSleep).toBe(false)

    useSettingsStore.getState().hydrate({ preventSleep: true })
    expect(useSettingsStore.getState().settings.preventSleep).toBe(true)
  })

  it('hydrates resumeUnfinishedConversations properly', () => {
    useSettingsStore.getState().hydrate({ resumeUnfinishedConversations: false })
    expect(useSettingsStore.getState().settings.resumeUnfinishedConversations).toBe(false)

    useSettingsStore.getState().hydrate({ resumeUnfinishedConversations: true })
    expect(useSettingsStore.getState().settings.resumeUnfinishedConversations).toBe(true)
  })

  it('updates git settings and hydrates properly', () => {
    expect(useSettingsStore.getState().settings.git?.branchPrefix).toBe('cpa/')
    useSettingsStore.getState().setGitSettings({
      branchPrefix: 'feat/',
      mergeMethod: 'squash',
      alwaysForcePush: true,
    })
    expect(useSettingsStore.getState().settings.git?.branchPrefix).toBe('feat/')
    expect(useSettingsStore.getState().settings.git?.mergeMethod).toBe('squash')
    expect(useSettingsStore.getState().settings.git?.alwaysForcePush).toBe(true)

    useSettingsStore.getState().hydrate({
      git: {
        branchPrefix: 'my-prefix/',
        mergeMethod: 'merge',
        alwaysForcePush: false,
        createDraftPr: false,
        reviewPresentation: 'inline',
        autoMergeWhenReady: true,
        autoMergeInstructions: 'merge when ready',
        commitInstructions: 'commit instructions',
        prInstructions: 'pr instructions',
      },
    })
    expect(useSettingsStore.getState().settings.git?.branchPrefix).toBe('my-prefix/')
    expect(useSettingsStore.getState().settings.git?.createDraftPr).toBe(false)
    expect(useSettingsStore.getState().settings.git?.reviewPresentation).toBe('inline')
    expect(useSettingsStore.getState().settings.git?.autoMergeWhenReady).toBe(true)
  })

  it('updates worktree settings and hydrates properly', () => {
    expect(useSettingsStore.getState().settings.worktrees?.rootDir).toBe(
      '~/.coding-professional-agent/worktrees'
    )
    useSettingsStore.getState().setWorktreeSettings({
      rootDir: '/custom/worktrees',
      fetchUpstream: true,
      autoDeleteOld: false,
      deleteLimit: 30,
    })
    expect(useSettingsStore.getState().settings.worktrees?.rootDir).toBe(
      '/custom/worktrees'
    )
    expect(useSettingsStore.getState().settings.worktrees?.fetchUpstream).toBe(
      true
    )
    expect(useSettingsStore.getState().settings.worktrees?.autoDeleteOld).toBe(
      false
    )
    expect(useSettingsStore.getState().settings.worktrees?.deleteLimit).toBe(30)

    useSettingsStore.getState().hydrate({
      worktrees: {
        rootDir: '/another/path',
        fetchUpstream: false,
        autoDeleteOld: true,
        deleteLimit: 5,
      },
    })
    expect(useSettingsStore.getState().settings.worktrees?.rootDir).toBe(
      '/another/path'
    )
    expect(useSettingsStore.getState().settings.worktrees?.deleteLimit).toBe(5)
  })

  it('updates editor settings and hydrates properly', () => {
    expect(useSettingsStore.getState().settings.editor).toEqual({
      showContextUsage: true,
      sendShortcut: 'cmdEnter',
      followUpMode: 'steer',
    })

    useSettingsStore.getState().setEditorSettings({
      showContextUsage: false,
      sendShortcut: 'enter',
    })
    expect(useSettingsStore.getState().settings.editor?.showContextUsage).toBe(false)
    expect(useSettingsStore.getState().settings.editor?.sendShortcut).toBe('enter')
    expect(useSettingsStore.getState().settings.editor?.followUpMode).toBe('steer')

    useSettingsStore.getState().hydrate({
      editor: {
        showContextUsage: true,
        sendShortcut: 'cmdEnter',
        followUpMode: 'queue',
      },
    })
    expect(useSettingsStore.getState().settings.editor).toEqual({
      showContextUsage: true,
      sendShortcut: 'cmdEnter',
      followUpMode: 'queue',
    })
  })

  it('updates subagent settings and hydrates roles properly', () => {
    expect(useSettingsStore.getState().settings.subagents?.enabled).toBe(true)
    expect(useSettingsStore.getState().settings.subagents?.concurrency).toBe(10)
    expect(Array.isArray(useSettingsStore.getState().settings.subagents?.roles)).toBe(true)

    const customRoles = [
      {
        id: 'tester-1',
        name: 'QA Specialist',
        description: 'Performs automated and manual testing verification.',
        modelId: 'gpt-5.5',
        reasoningEffort: 'high',
      },
    ]

    useSettingsStore.getState().setSubagentSettings({
      concurrency: 15,
      roles: customRoles,
    })

    expect(useSettingsStore.getState().settings.subagents?.concurrency).toBe(15)
    expect(useSettingsStore.getState().settings.subagents?.roles).toEqual(customRoles)

    // Hydrating partial subagents without roles preserves existing roles
    useSettingsStore.getState().hydrate({
      subagents: {
        enabled: true,
        concurrency: 20,
        maxPerSession: 5,
        maxDepth: 3,
      },
    })
    expect(useSettingsStore.getState().settings.subagents?.concurrency).toBe(20)
    expect(useSettingsStore.getState().settings.subagents?.roles).toEqual(customRoles)

    // Hydrating with explicit empty roles list preserves empty list
    useSettingsStore.getState().hydrate({
      subagents: {
        enabled: true,
        concurrency: 20,
        maxPerSession: 5,
        maxDepth: 3,
        roles: [],
      },
    })
    expect(useSettingsStore.getState().settings.subagents?.roles).toEqual([])
  })

  it('updates and hydrates modelSettings with defaultTtl, cacheWarming, and per-model ttl', () => {
    const initial = useSettingsStore.getState().settings.modelSettings
    expect(initial?.enableAll).toBe(true)
    expect(initial?.defaultTtl).toBe(300)
    expect(initial?.cacheWarming).toEqual({
      mode: 'off',
      maxWarmingTime: 3600,
    })

    useSettingsStore.getState().setModelSettings({
      defaultTtl: 600,
      cacheWarming: {
        mode: 'streaming',
        maxWarmingTime: 1800,
      },
      models: {
        'model-a': {
          enabled: true,
          ttl: 120,
        },
      },
    })

    const updated = useSettingsStore.getState().settings.modelSettings
    expect(updated?.defaultTtl).toBe(600)
    expect(updated?.cacheWarming).toEqual({
      mode: 'streaming',
      maxWarmingTime: 1800,
    })
    expect(updated?.models?.['model-a']?.ttl).toBe(120)

    useSettingsStore.getState().hydrate({
      modelSettings: {
        enableAll: false,
        defaultTtl: 450,
        models: {
          'model-b': {
            enabled: false,
            ttl: 200,
          },
        },
        cacheWarming: {
          mode: 'idle',
          maxWarmingTime: 7200,
        },
      },
    })

    const hydrated = useSettingsStore.getState().settings.modelSettings
    expect(hydrated?.enableAll).toBe(false)
    expect(hydrated?.defaultTtl).toBe(450)
    expect(hydrated?.models?.['model-b']?.ttl).toBe(200)
    expect(hydrated?.cacheWarming).toEqual({
      mode: 'idle',
      maxWarmingTime: 7200,
    })
  })

  it('updates and hydrates modelSettings.gemini4PeriodicTable while preserving omitted default semantics', () => {
    expect(useSettingsStore.getState().settings.modelSettings?.gemini4PeriodicTable).toBeUndefined()

    useSettingsStore.getState().setModelSettings({ gemini4PeriodicTable: false })
    expect(useSettingsStore.getState().settings.modelSettings?.gemini4PeriodicTable).toBe(false)

    useSettingsStore.getState().hydrate({
      modelSettings: {
        enableAll: true,
        models: {},
        gemini4PeriodicTable: true,
      },
    })
    expect(useSettingsStore.getState().settings.modelSettings?.gemini4PeriodicTable).toBe(true)
  })

  it('updates and hydrates headlessCloseAction correctly', () => {
    expect(useSettingsStore.getState().settings.headlessCloseAction).toBe('continue_headless')

    useSettingsStore.getState().setHeadlessCloseAction('quit')
    expect(useSettingsStore.getState().settings.headlessCloseAction).toBe('quit')

    useSettingsStore.getState().hydrate({
      headlessCloseAction: 'continue_headless',
    })
    expect(useSettingsStore.getState().settings.headlessCloseAction).toBe('continue_headless')
  })

  describe('systemPromptEnhancement settings', () => {
    it('initializes with disabled enhancement, alwaysEnhance false, and English-only default', () => {
      const enh = useSettingsStore.getState().settings.systemPromptEnhancement
      expect(enh).toEqual({
        enabled: false,
        alwaysEnhance: false,
        multilingualEnabled: false,
        allowedLanguages: ['en'],
        modelId: '',
      })
    })

    it('normalizes invalid or empty allowedLanguages back to ["en"] and normalizes alwaysEnhance on update and hydrate', () => {
      useSettingsStore.getState().setSystemPromptEnhancement({
        enabled: true,
        alwaysEnhance: true,
        multilingualEnabled: true,
        allowedLanguages: ['ja', 'invalid-lang' as any, 'ja', 'de'],
        modelId: '  gpt-6-astra  ',
      })
      expect(useSettingsStore.getState().settings.systemPromptEnhancement).toEqual({
        enabled: true,
        alwaysEnhance: true,
        multilingualEnabled: true,
        allowedLanguages: ['ja', 'de'],
        modelId: 'gpt-6-astra',
      })

      useSettingsStore.getState().setSystemPromptEnhancement({
        allowedLanguages: [],
      })
      expect(useSettingsStore.getState().settings.systemPromptEnhancement?.allowedLanguages).toEqual(['en'])

      useSettingsStore.getState().hydrate({
        systemPromptEnhancement: {
          enabled: 'yes' as any,
          alwaysEnhance: 'truthy' as any,
          multilingualEnabled: true,
          allowedLanguages: ['unknown' as any],
          modelId: 123 as any,
        },
      })
      expect(useSettingsStore.getState().settings.systemPromptEnhancement).toEqual({
        enabled: false,
        alwaysEnhance: false,
        multilingualEnabled: true,
        allowedLanguages: ['en'],
        modelId: '',
      })
    })
  })

  describe('bot independent subagent settings', () => {
    it('initializes with the 5 protected presets and prevents deleting them while supporting custom roles', () => {
      const initial = useSettingsStore.getState().settings.bot?.subagentRoles ?? []
      expect(initial.map((r) => r.id)).toEqual([
        'bot-role-explore',
        'bot-role-debug',
        'bot-role-architect',
        'bot-role-review',
        'bot-role-code',
      ])
      expect(initial.map((r) => r.name)).toEqual(['探索', '调试', '架构', '审查', '编码'])
      expect(initial.every((r) => r.preset === true)).toBe(true)

      // Attempt to overwrite with empty list or missing presets restores all 5 protected presets
      useSettingsStore.getState().setBotSettings({
        subagentRoles: [
          {
            id: 'bot-role-code',
            name: '编码',
            description: 'Custom code prompt',
            modelId: 'gpt-6.2-sol',
            reasoningEffort: 'xhigh',
          },
          {
            id: 'bot-custom-qa',
            name: 'QA',
            description: 'Run verification',
            modelId: 'claude-sonnet-4-6',
            reasoningEffort: 'medium',
          },
        ],
      })

      const updated = useSettingsStore.getState().settings.bot?.subagentRoles ?? []
      expect(updated).toHaveLength(6)
      expect(updated.slice(0, 5).map((r) => r.id)).toEqual([
        'bot-role-explore',
        'bot-role-debug',
        'bot-role-architect',
        'bot-role-review',
        'bot-role-code',
      ])
      expect(updated.find((r) => r.id === 'bot-role-code')).toMatchObject({
        modelId: 'gpt-6.2-sol',
        reasoningEffort: 'xhigh',
        description: 'Custom code prompt',
        preset: true,
      })
      expect(updated[5]).toMatchObject({
        id: 'bot-custom-qa',
        name: 'QA',
        modelId: 'claude-sonnet-4-6',
        reasoningEffort: 'medium',
      })

      // Hydrating with partial/empty bot roles still guarantees the 5 presets exist
      useSettingsStore.getState().hydrate({
        bot: { subagentRoles: [] },
      })
      const hydrated = useSettingsStore.getState().settings.bot?.subagentRoles ?? []
      expect(hydrated).toHaveLength(5)
      expect(hydrated.every((r) => r.preset === true)).toBe(true)
    })

    it('avoids ID collisions on malformed entries, canonicalizes preset IDs case-insensitively, deduplicates custom IDs case-insensitively, and preserves revision', () => {
      useSettingsStore.getState().setBotSettings({
        revision: 7,
        subagentRoles: [
          {
            id: '',
            name: 'Missing ID First',
            description: 'Recovered role',
            modelId: 'gpt-5.5',
            reasoningEffort: 'low',
          },
          {
            id: 'bot-role-custom-1',
            name: 'Explicit Custom 1',
            description: 'Must not be swallowed by generated ID',
            modelId: 'claude-sonnet-4-6',
            reasoningEffort: 'high',
          },
          {
            id: 'BOT-ROLE-CODE',
            name: '编码-大写ID',
            description: 'Canonicalized into built-in code preset',
            modelId: 'gpt-6.2-sol',
            reasoningEffort: 'xhigh',
          },
          {
            id: 'Custom-Alpha',
            name: 'Alpha 1',
            description: 'First wins',
            modelId: '',
            reasoningEffort: 'default',
          },
          {
            id: 'custom-alpha',
            name: 'Alpha Duplicate',
            description: 'Case-insensitive duplicate dropped',
            modelId: '',
            reasoningEffort: 'default',
          },
        ],
      })

      const bot = useSettingsStore.getState().settings.bot!
      expect(bot.revision).toBe(7)
      const roles = bot.subagentRoles
      // 5 presets + 3 distinct custom roles (Missing ID First, Explicit Custom 1, Custom-Alpha)
      expect(roles).toHaveLength(8)
      expect(roles.slice(0, 5).map((r) => r.id)).toEqual([
        'bot-role-explore',
        'bot-role-debug',
        'bot-role-architect',
        'bot-role-review',
        'bot-role-code',
      ])
      expect(roles.find((r) => r.id === 'bot-role-code')).toMatchObject({
        name: '编码-大写ID',
        modelId: 'gpt-6.2-sol',
        reasoningEffort: 'xhigh',
        preset: true,
      })
      expect(roles.some((r) => r.id === 'BOT-ROLE-CODE')).toBe(false)
      expect(roles.find((r) => r.id === 'bot-role-custom-1')).toMatchObject({
        name: 'Explicit Custom 1',
        modelId: 'claude-sonnet-4-6',
      })
      const recovered = roles.find((r) => r.name === 'Missing ID First')
      expect(recovered).toBeDefined()
      expect(recovered?.id).not.toBe('bot-role-custom-1')
      expect(roles.filter((r) => r.id.toLowerCase() === 'custom-alpha')).toHaveLength(1)
      expect(roles.find((r) => r.id === 'Custom-Alpha')?.name).toBe('Alpha 1')
    })

    it('defaults bot.enabled to true and preserves enabled=false across setBotSettings and hydrate', () => {
      expect(useSettingsStore.getState().settings.bot?.enabled).toBe(true)

      useSettingsStore.getState().setBotSettings({ enabled: false })
      expect(useSettingsStore.getState().settings.bot?.enabled).toBe(false)

      // Partial role update via setBotSettings preserves enabled=false
      useSettingsStore.getState().setBotSettings({ revision: 2 })
      expect(useSettingsStore.getState().settings.bot?.enabled).toBe(false)
      expect(useSettingsStore.getState().settings.bot?.revision).toBe(2)

      // Hydrating explicit enabled=false keeps it disabled while normalizing presets
      useSettingsStore.getState().hydrate({
        bot: { enabled: false, subagentRoles: [] },
      })
      expect(useSettingsStore.getState().settings.bot?.enabled).toBe(false)
      expect(useSettingsStore.getState().settings.bot?.subagentRoles).toHaveLength(5)
    })
  })
})


