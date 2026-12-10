import { describe, expect, it } from 'vitest'
import type { DisplayMessagePart } from '../types.js'
import {
  expandNestedSubagentParts,
  extractBotBodySegments,
  groupCompactActivityParts,
  hasVisibleBotBody,
  hasVisibleTurnContent,
  isRenderableStandalonePart,
  isSkillRead,
  skillDisplayName,
  summarizeToolActivity,
  titleFromArgs,
  toolDisplayName,
  trailingAssistantText,
} from './toolActivity.js'

describe('skill detection', () => {
  it('treats SKILL.md reads as skill activity', () => {
    expect(
      isSkillRead('read', { path: '/skills/gh-issue/SKILL.md' }),
    ).toBe(true)
    expect(isSkillRead('read', { path: 'src/main.go' })).toBe(false)
    expect(isSkillRead('bash', { path: '/skills/gh-issue/SKILL.md' })).toBe(
      false,
    )
  })

  it('humanizes the skill folder name', () => {
    expect(skillDisplayName({ path: '/skills/gh-issue/SKILL.md' })).toBe(
      'Gh Issue',
    )
  })
})

describe('summarizeToolActivity', () => {
  const translations: Record<string, string> = {
    'tool.summary.skillRead': 'Read {{name}} skill',
    'tool.summary.runningCommand': 'Running {{command}}',
    'tool.summary.loadedCommand': 'Loaded tools and ran a command',
    'tool.summary.readingFile': 'Reading {{name}}',
    'tool.summary.settingSessionTitle': 'Setting session title to {{title}}',
    'tool.summary.settingSessionTitleGeneric': 'Setting session title',
    'tool.summary.setSessionTitle': 'Set session title to {{title}}',
    'tool.summary.setSessionTitleGeneric': 'Set session title',
    'tool.summary.updatingTodoList': 'Updating todo list',
    'tool.summary.readingMemory': 'Reading memory',
    'tool.summary.readMemory': 'Read memory',
    'tool.summary.searchingMemories': 'Searching memories',
    'tool.summary.searchedMemories': 'Searched memories',
    'tool.summary.writingMemory': 'Writing memory',
    'tool.summary.wroteMemory': 'Wrote memory',
    'tool.summary.searchingWeb': 'Searching the web',
    'tool.summary.searchedWeb': 'Searched the web',
    'tool.summary.using': 'Using {{name}}',
    'tool.summary.used': 'Used {{name}}',
    'tool.summary.executingCode': 'Running code mode: {{description}}',
    'tool.summary.executedCode': 'Ran code mode: {{description}}',
    'tool.summary.executingCodeGeneric': 'Running code mode',
    'tool.summary.executedCodeGeneric': 'Ran code mode',
    'tool.display.memories_search': 'Memory search',
    'tool.display.memories_add': 'Write memory',
    'tool.display.web_search': 'Web search',
  }
  const t: any = (key: string, options?: any) => {
    const template = translations[key]
    if (!template) return options?.defaultValue ?? key
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
      const value = options?.[name]
      return value == null ? '' : String(value)
    })
  }

  it('summarizes a completed skill read', () => {
    const summary = summarizeToolActivity(
      {
        id: '1',
        name: 'read',
        args: { path: '/skills/gh-issue/SKILL.md' },
        status: 'done',
      },
      t,
    )
    expect(summary.kind).toBe('skill')
    expect(summary.text).toBe('Read Gh Issue skill')
  })

  it('summarizes bash as a loaded command when done', () => {
    const summary = summarizeToolActivity(
      {
        id: '2',
        name: 'bash',
        args: { command: 'gh issue view 1' },
        status: 'done',
      },
      t,
    )
    expect(summary.text).toBe('Loaded tools and ran a command')
  })

  it('summarizes pwsh and powershell as command activity', () => {
    const pwshRunning = summarizeToolActivity(
      {
        id: '2a',
        name: 'pwsh',
        args: { command: 'Get-ChildItem' },
        status: 'running',
      },
      t,
    )
    expect(pwshRunning.kind).toBe('command')
    expect(pwshRunning.text).toBe('Running Get-ChildItem')

    const psDone = summarizeToolActivity(
      {
        id: '2b',
        name: 'powershell',
        args: { command: 'dir' },
        status: 'done',
      },
      t,
    )
    expect(psDone.kind).toBe('command')
    expect(psDone.text).toBe('Loaded tools and ran a command')
  })

  it('summarizes a running file read', () => {
    const summary = summarizeToolActivity(
      {
        id: '3',
        name: 'read',
        args: { path: 'openai_images_handlers.go' },
        status: 'running',
      },
      t,
    )
    expect(summary.text).toBe('Reading openai_images_handlers.go')
  })

  it('summarizes set_session_title and title when running and done', () => {
    const runningSummary = summarizeToolActivity(
      {
        id: '4a',
        name: 'title',
        args: { title: 'Fix bug and optimize performance' },
        status: 'running',
      },
      t,
    )
    expect(runningSummary.kind).toBe('other')
    expect(runningSummary.running).toBe(true)
    expect(runningSummary.text).toBe('Setting session title to Fix bug and optimize performance')

    const doneSummary = summarizeToolActivity(
      {
        id: '4b',
        name: 'title',
        args: { title: 'Fix bug and optimize performance' },
        status: 'done',
      },
      t,
    )
    expect(doneSummary.kind).toBe('other')
    expect(doneSummary.running).toBe(false)
    expect(doneSummary.text).toBe('Set session title to Fix bug and optimize performance')

    const runningTodo = summarizeToolActivity(
      {
        id: '4todo',
        name: 'todo',
        args: { operation: 'write' },
        status: 'running',
      },
      t,
    )
    expect(runningTodo.kind).toBe('other')
    expect(runningTodo.running).toBe(true)
    expect(runningTodo.text).toBe('Updating todo list')
  })

  it('summarizes set_session_title without title argument gracefully', () => {
    const runningNoTitle = summarizeToolActivity(
      {
        id: '4c',
        name: 'set_session_title',
        args: {},
        status: 'running',
      },
      t,
    )
    expect(runningNoTitle.text).toBe('Setting session title')

    const doneNoTitle = summarizeToolActivity(
      {
        id: '4d',
        name: 'set_session_title',
        args: {},
        status: 'done',
      },
      t,
    )
    expect(doneNoTitle.text).toBe('Set session title')
  })

  it('summarizes built-in memory and web search tools without function names', () => {
    const runningSearch = summarizeToolActivity(
      {
        id: 'm1',
        name: 'memories_search',
        args: { queries: ['preference'] },
        status: 'running',
      },
      t,
    )
    expect(runningSearch.kind).toBe('read')
    expect(runningSearch.text).toBe('Searching memories')
    expect(runningSearch.text).not.toContain('memories_search')

    const read = summarizeToolActivity(
      {
        id: 'm2',
        name: 'memories_read',
        args: { ids: [1] },
        status: 'done',
      },
      t,
    )
    expect(read.kind).toBe('read')
    expect(read.text).toBe('Read memory')

    const wrote = summarizeToolActivity(
      {
        id: 'm3',
        name: 'memories_add',
        args: { title: 'note', note: 'remember this' },
        status: 'done',
      },
      t,
    )
    expect(wrote.kind).toBe('write')
    expect(wrote.text).toBe('Wrote memory')

    const webSearch = summarizeToolActivity(
      {
        id: 'w1',
        name: 'web_search',
        args: { query: 'latest release' },
        status: 'running',
      },
      t,
    )
    expect(webSearch.text).toBe('Searching the web')
    expect(webSearch.text).not.toContain('web_search')
  })

  it('shows the exec description across running and completed activity', () => {
    const running = summarizeToolActivity(
      {
        id: 'e1',
        name: 'exec',
        args: { source: 'text(1)', description: '读取两个配置文件' },
        status: 'running',
      },
      t,
    )
    expect(running.running).toBe(true)
    expect(running.text).toBe('Running code mode: 读取两个配置文件')

    const done = summarizeToolActivity(
      {
        id: 'e2',
        name: 'exec',
        args: { source: 'text(1)', description: '读取两个配置文件\nignored' },
        status: 'done',
      },
      t,
    )
    expect(done.running).toBe(false)
    expect(done.text).toBe('Ran code mode: 读取两个配置文件')

    const missing = summarizeToolActivity(
      { id: 'e3', name: 'exec', args: { source: 'text(1)' }, status: 'queued' },
      t,
    )
    expect(missing.text).toBe('Running code mode')
  })

  it('uses localized display names for unknown tools instead of raw function names', () => {
    const summary = summarizeToolActivity(
      {
        id: 'u1',
        name: 'custom_plugin_tool',
        args: {},
        status: 'done',
      },
      t,
    )
    expect(summary.text).toBe('Used Custom Plugin Tool')
    expect(summary.text).not.toContain('custom_plugin_tool')
  })

  it('localizes built-in tool display names', () => {
    expect(toolDisplayName('memories_search', t)).toBe('Memory search')
    expect(toolDisplayName('web_search', t)).toBe('Web search')
    expect(toolDisplayName('memories_add', t)).toBe('Write memory')
  })

  it.each(['search', 'store'])('does not map the retired memory %s alias', (operation) => {
    const name = ['memory', operation].join('_')
    const displayName = `Memory ${operation === 'search' ? 'Search' : 'Store'}`
    expect(toolDisplayName(name, t)).toBe(displayName)
    for (const status of ['running', 'done']) {
      const summary = summarizeToolActivity({ id: 'legacy', name, args: {}, status }, t)
      expect(summary.kind).toBe('other')
      expect(summary.text).toBe(`${status === 'running' ? 'Using' : 'Used'} ${displayName}`)
    }
  })

  it('extracts and trims title from args with length truncation', () => {
    expect(titleFromArgs({ title: '  My New Session Title  ' })).toBe('My New Session Title')
    expect(titleFromArgs({})).toBeUndefined()
    expect(titleFromArgs({ title: '' })).toBeUndefined()
    const longTitle = 'a'.repeat(100)
    const truncated = titleFromArgs({ title: longTitle })
    expect(truncated?.length).toBe(62)
    expect(truncated?.endsWith('…')).toBe(true)
  })
})

describe('turn content helpers', () => {
  it('ignores thinking and skill reads when detecting first token', () => {
    const parts: DisplayMessagePart[] = [
      { type: 'thinking', thinking: 'plan' },
      {
        type: 'tool_call',
        id: 's1',
        name: 'read',
        args: { path: '/skills/x/SKILL.md' },
        status: 'done',
      },
    ]
    expect(hasVisibleTurnContent(parts)).toBe(false)
    expect(
      hasVisibleTurnContent([
        ...parts,
        { type: 'text', text: 'hello' },
      ]),
    ).toBe(true)
  })

  it('merges tools across thinking and blank text, but splits on body text', () => {
    const parts: DisplayMessagePart[] = [
      { type: 'thinking', thinking: 'plan' },
      {
        type: 'tool_call',
        id: 't1',
        name: 'read',
        args: { path: '/skills/gh-issue/SKILL.md' },
        status: 'done',
      },
      { type: 'thinking', thinking: 'next' },
      { type: 'text', text: '   ' },
      {
        type: 'tool_call',
        id: 't2',
        name: 'bash',
        args: { command: 'gh issue view 1' },
        status: 'done',
      },
      { type: 'text', text: 'Issue summary' },
      {
        type: 'tool_call',
        id: 't3',
        name: 'read',
        args: { path: 'main.go' },
        status: 'done',
      },
    ]
    expect(groupCompactActivityParts(parts)).toEqual([
      { type: 'tools', parts: [parts[1], parts[4]] },
      { type: 'text', text: 'Issue summary' },
      { type: 'tools', parts: [parts[6]] },
    ])
  })

  it('returns trailing text after the last tool', () => {
    const parts: DisplayMessagePart[] = [
      { type: 'text', text: 'first' },
      {
        type: 'tool_call',
        id: 't1',
        name: 'read',
        args: { path: 'a.go' },
        status: 'done',
      },
      { type: 'text', text: 'final answer' },
    ]
    expect(trailingAssistantText(parts)).toBe('final answer')
  })
})

describe('expandNestedSubagentParts', () => {
  it('lifts a running nested spawn but leaves send_message inside the exec', () => {
    const parts: DisplayMessagePart[] = [
      {
        type: 'tool_call',
        id: 'call_exec|fc',
        name: 'exec',
        args: { source: 'await tools.spawn_agent({})' },
        status: 'running',
      },
    ]
    const expanded = expandNestedSubagentParts(parts, {
      call_exec: {
        toolCallId: 'call_exec',
        details: {
          nestedTools: [
            {
              id: 'nested-spawn',
              name: 'spawn_agent',
              status: 'running',
              args: { name: 'Ada', prompt: 'review the diff' },
            },
            {
              id: 'nested-send',
              name: 'send_message',
              status: 'running',
              args: { agent_id: 'ag-1', message: 'continue' },
            },
            {
              id: 'nested-read',
              name: 'read',
              status: 'done',
              args: { path: 'a.go' },
            },
          ],
        },
      },
    })
    expect(expanded.map((part) => (part.type === 'tool_call' ? part.name : part.type))).toEqual([
      'exec',
      'spawn_agent',
    ])
    expect(groupCompactActivityParts(expanded).map((segment) => segment.type)).toEqual([
      'tools',
      'spawns',
    ])
  })
})

describe('Bot body extraction helpers', () => {
  const standaloneRenderers = [
    {
      id: 'bot-notify-card',
      target: 'part',
      priority: 40,
      groupKey: 'standalone',
      matches: (part: any) =>
        part?.type === 'tool_call' && part?.name === 'bot_notify_user',
    },
  ]

  it('drops thinking and all non-standalone tool calls including subagent tools', () => {
    const parts: DisplayMessagePart[] = [
      { type: 'thinking', thinking: 'Checking system...' },
      { type: 'tool_call', id: 't1', name: 'bash', args: { command: 'uptime' }, status: 'running' },
      { type: 'tool_call', id: 't2', name: 'read', args: { path: '/tmp/a.log' }, status: 'done' },
      { type: 'tool_call', id: 't3', name: 'spawn_agent', args: { name: 'helper' }, status: 'running' },
      { type: 'tool_call', id: 't4', name: 'bot_set_timer', args: { delay_seconds: 60 }, status: 'done' },
      { type: 'text', text: '   ' },
    ]
    expect(extractBotBodySegments(parts, '', standaloneRenderers)).toEqual([])
    expect(hasVisibleBotBody(parts, '', standaloneRenderers)).toBe(false)
  })

  it('joins body text separated by stripped tool calls with paragraph breaks while preserving adjacent text', () => {
    const parts: DisplayMessagePart[] = [
      { type: 'text', text: 'Hello' },
      { type: 'text', text: ' ' },
      { type: 'text', text: 'world.' },
      { type: 'tool_call', id: 't1', name: 'bash', args: { command: 'df -h' }, status: 'done' },
      { type: 'text', text: 'Disk usage is normal.' },
      { type: 'tool_call', id: 't2', name: 'bot_set_timer', args: { delay_seconds: 300 }, status: 'done' },
    ]
    expect(extractBotBodySegments(parts, '', standaloneRenderers)).toEqual([
      { type: 'text', text: 'Hello world.\n\nDisk usage is normal.' },
    ])
    expect(hasVisibleBotBody(parts, '', standaloneRenderers)).toBe(true)
  })

  it('keeps standalone notification parts only when they carry non-empty renderable content', () => {
    const emptyStreamingNotify: Extract<DisplayMessagePart, { type: 'tool_call' }> = {
      type: 'tool_call',
      id: 'tc-empty',
      name: 'bot_notify_user',
      args: {},
      status: 'running',
    }
    const blankNotify: Extract<DisplayMessagePart, { type: 'tool_call' }> = {
      type: 'tool_call',
      id: 'tc-blank',
      name: 'bot_notify_user',
      args: { message: '   ' },
      status: 'running',
    }
    const populatedNotify: Extract<DisplayMessagePart, { type: 'tool_call' }> = {
      type: 'tool_call',
      id: 'tc-ready',
      name: 'bot_notify_user',
      args: { message: 'Service recovered' },
      status: 'done',
    }

    expect(isRenderableStandalonePart(emptyStreamingNotify)).toBe(false)
    expect(isRenderableStandalonePart(blankNotify)).toBe(false)
    expect(isRenderableStandalonePart(populatedNotify)).toBe(true)
    expect(hasVisibleBotBody([emptyStreamingNotify, blankNotify], '', standaloneRenderers)).toBe(false)
    expect(extractBotBodySegments([emptyStreamingNotify, populatedNotify], '', standaloneRenderers)).toEqual([
      { type: 'standalone', part: populatedNotify },
    ])
  })
})
