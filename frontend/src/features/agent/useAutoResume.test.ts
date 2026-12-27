import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSessionRunStore } from '@/stores/sessionRunStore'
import { useMessageStore } from '@/stores/messageStore'
import { useSubAgentStore } from '@/stores/subAgentStore'
import { useResumePromptStore } from '@/stores/resumePromptStore'
import { useWorktreeSetupStore } from '@/stores/worktreeSetupStore'
import { useAutoResume, scanUnfinishedTasks, __resetAutoResumedForTests } from './useAutoResume'
import { setHostBridge } from '@/application/services/hostTransport'
import type { ConversationEntry } from '@/features/agent-runtime/session/types'

describe('useAutoResume', () => {
  let userAgentSpy: any

  beforeEach(() => {
    vi.useFakeTimers()
    userAgentSpy = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Electron/30.0.0')
    __resetAutoResumedForTests()
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        resumeUnfinishedConversations: true,
      },
    })
    useSessionStore.setState({
      sessions: [],
      currentSessionId: null,
    })
    useSessionRunStore.setState({
      activeRuns: {},
    })
    useMessageStore.setState({
      entriesBySession: {},
    })
    useSubAgentStore.setState({
      agents: [],
    })
  })

  afterEach(() => {
    setHostBridge(null)
    userAgentSpy?.mockRestore()
    vi.useRealTimers()
  })

  it('does not open prompt when resumeUnfinishedConversations is disabled', async () => {
    useSettingsStore.getState().setResumeUnfinishedConversations(false)
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Unfinished', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
  })

  it('does not open prompt when all sessions are completed normally', async () => {
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Done Session', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
      {
        id: 'a1',
        sessionId: 's1',
        createdAt: 1001,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Completed.' }],
        stopReason: 'stop',
        status: 'done',
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
  })

  it('opens prompt with countdown when unfinished tasks exist, and auto-resumes after countdown', async () => {
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Unfinished', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))
    expect(useResumePromptStore.getState().totalCount).toBe(1)
    expect(useResumePromptStore.getState().countdown).toBe(30)
    expect(resumeSession).not.toHaveBeenCalled()

    // Advance 10 seconds
    await vi.advanceTimersByTimeAsync(10000)
    expect(useResumePromptStore.getState().countdown).toBe(20)
    expect(resumeSession).not.toHaveBeenCalled()

    // Advance remaining 20 seconds (countdown reaches 0)
    await vi.advanceTimersByTimeAsync(20000)
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).toHaveBeenCalledWith('s1', { allowedSubAgentIds: [] })
  })

  it('immediately resumes when onContinue is invoked', async () => {
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Unfinished', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))

    const onContinue = useResumePromptStore.getState().onContinueAction
    expect(onContinue).toBeDefined()

    await onContinue?.()
    expect(resumeSession).toHaveBeenCalledWith('s1', { allowedSubAgentIds: [] })
    expect(useResumePromptStore.getState().isOpen).toBe(false)
  })

  it('resumes every unfinished main session with the current session first', async () => {
    const resumeSession = vi.fn(async (sessionId?: string) => sessionId ?? null)

    useSessionStore.setState({
      sessions: [
        {
          id: 'gpt-session',
          title: 'GPT unfinished',
          pinned: false,
          modelId: 'gpt-5.6-sol',
          reasoningEffort: 'xhigh',
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'gemini-session',
          title: 'Gemini unfinished',
          pinned: false,
          modelId: 'gemini-3.7-flash',
          reasoningEffort: 'high',
          createdAt: 2,
          updatedAt: 2,
        },
      ],
      currentSessionId: 'gemini-session',
    })
    useMessageStore.getState().replaceSessionEntries('gpt-session', [
      {
        id: 'gpt-user',
        sessionId: 'gpt-session',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Continue with GPT' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('gemini-session', [
      {
        id: 'gemini-user',
        sessionId: 'gemini-session',
        createdAt: 1001,
        kind: 'user',
        content: [{ type: 'text', text: 'Continue with Gemini' }],
      },
    ])

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().totalCount).toBe(2))
    await useResumePromptStore.getState().onContinueAction?.()

    expect(resumeSession.mock.calls).toEqual([
      ['gemini-session', { allowedSubAgentIds: [] }],
      ['gpt-session', { allowedSubAgentIds: [] }],
    ])
  })

  it('resumes unfinished session in background when on new chat page (currentSessionId is null) without desyncing currentSessionId', async () => {
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Unfinished', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: null,
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))

    const onContinue = useResumePromptStore.getState().onContinueAction
    expect(onContinue).toBeDefined()

    await onContinue?.()
    expect(resumeSession).toHaveBeenCalledWith('s1', { allowedSubAgentIds: [] })
    expect(useSessionStore.getState().currentSessionId).toBeNull()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
  })

  it('marks all unfinished tasks as aborted when onAbort is invoked', async () => {
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Unfinished', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa1',
          name: 'Worker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 's1',
          sessionId: 'sa1',
          modelId: 'gpt-4',
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))
    expect(useResumePromptStore.getState().totalCount).toBe(1)

    const onAbort = useResumePromptStore.getState().onAbortAction
    expect(onAbort).toBeDefined()

    await onAbort?.()
    expect(resumeSession).not.toHaveBeenCalled()
    expect(useResumePromptStore.getState().isOpen).toBe(false)

    // SubAgent should be aborted
    expect(useSubAgentStore.getState().agents[0].status).toBe('aborted')

    // Session entries should now have an aborted assistant entry
    const s1Entries = useMessageStore.getState().getEntries('s1')
    expect(s1Entries[s1Entries.length - 1].kind).toBe('assistant')
    expect((s1Entries[s1Entries.length - 1] as any).status).toBe('aborted')
  })

  it('opens prompt when assistant was interrupted by session restart', async () => {
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Interrupted Session', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
      {
        id: 'a1',
        sessionId: 's1',
        createdAt: 1001,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Partial text' }],
        stopReason: 'aborted',
        status: 'aborted',
        errorMessage: 'Interrupted by session restart',
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))
    expect(useResumePromptStore.getState().totalCount).toBe(1)
  })

  it('resumes parent session when subagent was unfinished and onContinue is invoked', async () => {
    const resumeSession = vi.fn().mockResolvedValue('p1')

    useSessionStore.setState({
      sessions: [{ id: 'p1', title: 'Parent', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 'p1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 'p1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Parent prompt' }],
      },
      {
        id: 'a1',
        sessionId: 'p1',
        createdAt: 1001,
        kind: 'assistant',
        model: 'gpt-4',
        content: [
          {
            type: 'toolCall',
            id: 'tc-1',
            name: 'spawn_agent',
            arguments: { name: 'Child', prompt: 'Work', model: 'gpt-4' },
          },
        ],
        stopReason: 'toolUse',
        status: 'done',
      },
    ]
    useMessageStore.getState().replaceSessionEntries('p1', entries)
    useSubAgentStore.setState({
      agents: [
        {
          id: 'child-1',
          name: 'Child',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'p1',
          sessionId: 'child-1',
          modelId: 'gpt-4',
          parentToolCallId: 'tc-1',
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))

    const onContinue = useResumePromptStore.getState().onContinueAction
    expect(onContinue).toBeDefined()

    await onContinue?.()
    expect(resumeSession).toHaveBeenCalledWith('p1', { allowedSubAgentIds: ['child-1'] })
  })

  it('counts one resumable parent when duplicate subagents belong to the same pending tool call', async () => {
    const resumeSession = vi.fn().mockResolvedValue('p1')

    useSessionStore.setState({
      sessions: [{ id: 'p1', title: 'Parent', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 'p1',
    })
    useMessageStore.getState().replaceSessionEntries('p1', [
      {
        id: 'u1',
        sessionId: 'p1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Review the changes' }],
      },
      {
        id: 'a1',
        sessionId: 'p1',
        createdAt: 1001,
        kind: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'spawn-1|function-1',
            name: 'spawn_agent',
            arguments: { name: 'Reviewer', prompt: 'Review', model: 'gpt-4' },
          },
        ],
        stopReason: 'toolUse',
        status: 'done',
      },
    ])
    for (const childId of ['child-old', 'child-duplicate']) {
      useMessageStore.getState().replaceSessionEntries(childId, [
        {
          id: `u-${childId}`,
          sessionId: childId,
          createdAt: 1002,
          kind: 'user',
          content: [{ type: 'text', text: 'Review' }],
        },
      ])
    }
    useSubAgentStore.setState({
      agents: ['child-old', 'child-duplicate'].map((id, index) => ({
        id,
        name: 'Reviewer',
        color: '#fff',
        icon: 'sparkle' as const,
        parentSessionId: 'p1',
        sessionId: id,
        modelId: 'gpt-4',
        parentToolCallId: 'spawn-1|function-1',
        status: 'running' as const,
        createdAt: 1002 + index,
        updatedAt: 1002 + index,
      })),
    })

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))
    expect(useResumePromptStore.getState().totalCount).toBe(1)
    expect(useResumePromptStore.getState().unfinishedSessionIds).toEqual(['p1'])
    expect(useResumePromptStore.getState().unfinishedSubAgentIds).toEqual([
      'child-old',
      'child-duplicate',
    ])
  })

  it('aborts an active subagent whose parent history does not contain its tool call', async () => {
    const resumeSession = vi.fn().mockResolvedValue('p1')

    useSessionStore.setState({
      sessions: [{ id: 'p1', title: 'Parent', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 'p1',
    })
    useMessageStore.getState().replaceSessionEntries('p1', [
      {
        id: 'u1',
        sessionId: 'p1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Original task' }],
      },
      {
        id: 'a1',
        sessionId: 'p1',
        createdAt: 1001,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Completed' }],
        stopReason: 'stop',
        status: 'done',
      },
    ])
    useMessageStore.getState().replaceSessionEntries('orphan-child', [
      {
        id: 'u-child',
        sessionId: 'orphan-child',
        createdAt: 1002,
        kind: 'user',
        content: [{ type: 'text', text: 'Wrongly linked child task' }],
      },
      {
        id: 'a-child',
        sessionId: 'orphan-child',
        createdAt: 1003,
        kind: 'assistant',
        content: [],
        stopReason: 'pending',
        status: 'streaming',
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'orphan-child',
          name: 'Reviewer',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'p1',
          sessionId: 'orphan-child',
          modelId: 'gpt-4',
          parentToolCallId: 'call-from-another-session',
          status: 'running',
          createdAt: 1002,
          updatedAt: 1002,
        },
      ],
    })

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
    expect(useSubAgentStore.getState().agents[0].status).toBe('aborted')
  })

  it('ignores completed subagent even if its child session has streaming entry', async () => {
    const resumeSession = vi.fn().mockResolvedValue('p1')

    useSessionStore.setState({
      sessions: [{ id: 'p1', title: 'Parent', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 'p1',
    })
    const parentEntries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 'p1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
      {
        id: 'a1',
        sessionId: 'p1',
        createdAt: 1001,
        kind: 'assistant',
        content: [{ type: 'text', text: 'All done' }],
        stopReason: 'stop',
        status: 'done',
      },
    ]
    useMessageStore.getState().replaceSessionEntries('p1', parentEntries)

    // Child session has dangling streaming entry
    const childEntries: ConversationEntry[] = [
      {
        id: 'u-child',
        sessionId: 'child-1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Child task' }],
      },
      {
        id: 'a-child',
        sessionId: 'child-1',
        createdAt: 1001,
        kind: 'assistant',
        content: [{ type: 'thinking', thinking: 'Thinking...' }],
        stopReason: 'pending',
        status: 'streaming',
      },
    ]
    useMessageStore.getState().replaceSessionEntries('child-1', childEntries)

    useSubAgentStore.setState({
      agents: [
        {
          id: 'child-1',
          name: 'Child',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'p1',
          sessionId: 'child-1',
          modelId: 'gpt-4',
          status: 'completed',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
  })

  it('self-heals running subagent whose child session was cleanly completed', async () => {
    const resumeSession = vi.fn().mockResolvedValue('p1')

    useSessionStore.setState({
      sessions: [{ id: 'p1', title: 'Parent', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 'p1',
    })

    const parentEntries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 'p1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
      {
        id: 'a1',
        sessionId: 'p1',
        createdAt: 1001,
        kind: 'assistant',
        content: [{ type: 'text', text: 'All done' }],
        stopReason: 'stop',
        status: 'done',
      },
    ]
    useMessageStore.getState().replaceSessionEntries('p1', parentEntries)

    // Child session has clean completed entries
    const childEntries: ConversationEntry[] = [
      {
        id: 'u-child',
        sessionId: 'child-1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Child task' }],
      },
      {
        id: 'a-child',
        sessionId: 'child-1',
        createdAt: 1001,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Child result' }],
        stopReason: 'stop',
        status: 'done',
      },
    ]
    useMessageStore.getState().replaceSessionEntries('child-1', childEntries)

    useSubAgentStore.setState({
      agents: [
        {
          id: 'child-1',
          name: 'Child',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'p1',
          sessionId: 'child-1',
          modelId: 'gpt-4',
          status: 'running',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    })

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
    // SubAgent should be self-healed to completed
    expect(useSubAgentStore.getState().agents[0].status).toBe('completed')
    expect(useSubAgentStore.getState().agents[0].updatedAt).toBe(1001)
  })

  it('ignores archived sessions and their subagents', async () => {
    const resumeSession = vi.fn().mockResolvedValue('archived-1')

    useSessionStore.setState({
      sessions: [
        {
          id: 'archived-1',
          title: 'Archived Session',
          pinned: false,
          archivedAt: Date.now(),
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: null,
    })
    // Unfinished entries in archived session
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 'archived-1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Unfinished work' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('archived-1', entries)

    useSubAgentStore.setState({
      agents: [
        {
          id: 'child-archived',
          name: 'Child',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'archived-1',
          sessionId: 'child-archived',
          modelId: 'gpt-4',
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
  })

  it('does not scan or open prompt in web browser environment', async () => {
    userAgentSpy.mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36')
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Unfinished Session', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
  })

  it('ignores sessions that currently have active running tasks', async () => {
    const resumeSession = vi.fn().mockResolvedValue('s1')

    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Running Session', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'In flight' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    // Set active run in sessionRunStore
    useSessionRunStore.getState().setRun('s1', {
      sessionId: 's1',
      runId: 'run-1',
      clientId: 'desktop-main',
      status: 'running',
      updatedAt: Date.now(),
    })

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
  })

  it('broadcasts prompt state to host bridge on state changes', async () => {
    const mockBroadcast = vi.fn().mockResolvedValue(undefined)
    setHostBridge({
      SessionBroadcastResumePromptState: mockBroadcast,
    } as any)

    const resumeSession = vi.fn().mockResolvedValue('s1')
    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Unfinished Session', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))
    expect(mockBroadcast).toHaveBeenCalledWith({
      isOpen: true,
      totalCount: 1,
      countdown: 30,
      unfinishedSessionIds: ['s1'],
      unfinishedSubAgentIds: [],
    })

    // Advance 1 second
    await vi.advanceTimersByTimeAsync(1000)
    expect(mockBroadcast).toHaveBeenCalledWith({
      isOpen: true,
      totalCount: 1,
      countdown: 29,
      unfinishedSessionIds: ['s1'],
      unfinishedSubAgentIds: [],
    })
  })

  it('handles session:resume-prompt-action native event from web clients', async () => {
    let nativeListener: ((event: any) => void) | null = null
    setHostBridge({
      onNativeEvent: vi.fn((cb) => {
        nativeListener = cb
        return () => {
          nativeListener = null
        }
      }),
      SessionBroadcastResumePromptState: vi.fn().mockResolvedValue(undefined),
    } as any)

    const resumeSession = vi.fn().mockResolvedValue('s1')
    useSessionStore.setState({
      sessions: [{ id: 's1', title: 'Unfinished Session', pinned: false, createdAt: 1, updatedAt: 1 }],
      currentSessionId: 's1',
    })
    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId: 's1',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Hello' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries('s1', entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))
    expect(nativeListener).toBeDefined()

    // Trigger continue action from web client
    nativeListener!({
      kind: 'session:resume-prompt-action',
      data: JSON.stringify({ action: 'continue' }),
    })

    await vi.waitFor(() =>
      expect(resumeSession).toHaveBeenCalledWith('s1', { allowedSubAgentIds: [] }),
    )
    expect(useResumePromptStore.getState().isOpen).toBe(false)
  })

  it('does not prompt to resume when worktree setup failed (checkout or environment error)', async () => {
    const resumeSession = vi.fn().mockResolvedValue('s-wt-fail')
    const sessionId = 's-wt-fail'

    useSessionStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'Failed Worktree',
          pinned: false,
          workLocation: 'worktree',
          worktreePath: '/worktrees/proj-wt-fail',
          worktreeSetup: {
            sessionId,
            status: 'error',
            stepWorkspace: 'done',
            stepCheckout: 'done',
            stepEnvironment: 'error',
            worktreePath: '/worktrees/proj-wt-fail',
            logs: 'Environment setup script failed with exit code 1',
            exitCode: 1,
            error: 'Exit code 1',
            expandedDetails: true,
          },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: sessionId,
    })
    useWorktreeSetupStore.setState({
      setups: {
        [sessionId]: {
          sessionId,
          status: 'error',
          stepWorkspace: 'done',
          stepCheckout: 'done',
          stepEnvironment: 'error',
          worktreePath: '/worktrees/proj-wt-fail',
          logs: 'Environment setup script failed with exit code 1',
          exitCode: 1,
          error: 'Exit code 1',
          expandedDetails: true,
        },
      },
    })

    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId,
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Help me refactor' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries(sessionId, entries)

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
  })

  it('waits for isReady to become true before initiating auto-resume scan and countdown', async () => {
    const sessionId = 'sess-deferred'
    const resumeSession = vi.fn().mockResolvedValue(sessionId)

    useSessionStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'Deferred Session',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      currentSessionId: sessionId,
    })

    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId,
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Unfinished prompt' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries(sessionId, entries)

    // Initially isReady = false (e.g. model catalog verification pending or error)
    const { rerender } = renderHook(
      ({ ready }: { ready: boolean }) => useAutoResume(resumeSession, ready),
      { initialProps: { ready: false } },
    )

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()

    // Model catalog verified and ready -> isReady becomes true
    rerender({ ready: true })

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).toHaveBeenCalledWith(sessionId, { allowedSubAgentIds: [] })
  })

  it('keeps countdown ticking continuously across re-renders with changing resumeSession reference', async () => {
    const sessionId = 'sess-continuous-tick'
    const resumeSession1 = vi.fn().mockResolvedValue(sessionId)
    const resumeSession2 = vi.fn().mockResolvedValue(sessionId)

    useSessionStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'Continuous Tick Session',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      currentSessionId: sessionId,
    })

    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId,
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Unfinished prompt' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries(sessionId, entries)

    const { rerender } = renderHook(
      ({ fn, ready }: { fn: any; ready: boolean }) => useAutoResume(fn, ready),
      { initialProps: { fn: resumeSession1, ready: true } },
    )

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))
    expect(useResumePromptStore.getState().countdown).toBe(30)

    // Advance 5 seconds -> countdown should be 25
    await vi.advanceTimersByTimeAsync(5000)
    expect(useResumePromptStore.getState().countdown).toBe(25)

    // Component re-renders with a new resumeSession function reference
    rerender({ fn: resumeSession2, ready: true })

    // Advance another 5 seconds -> countdown must continue ticking down to 20 without stopping
    await vi.advanceTimersByTimeAsync(5000)
    expect(useResumePromptStore.getState().countdown).toBe(20)

    // Advance remaining 20 seconds -> should reach 0 and auto-resume with latest function reference
    await vi.advanceTimersByTimeAsync(20000)
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession2).toHaveBeenCalledWith(sessionId, { allowedSubAgentIds: [] })
  })

  it('keeps prompt and timer intact if a temporary unready state occurs after auto-resume has activated', async () => {
    const sessionId = 'sess-relogin-active'
    const resumeSession = vi.fn().mockResolvedValue(sessionId)

    useSessionStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'Re-login Session',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      currentSessionId: sessionId,
    })

    const entries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId,
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Unfinished prompt' }],
      },
    ]
    useMessageStore.getState().replaceSessionEntries(sessionId, entries)

    // Initially unready (model catalog failed)
    const { rerender } = renderHook(
      ({ ready }: { ready: boolean }) => useAutoResume(resumeSession, ready),
      { initialProps: { ready: false } },
    )

    expect(useResumePromptStore.getState().isOpen).toBe(false)

    // User successfully logs in / model catalog becomes ready
    rerender({ ready: true })

    await vi.waitFor(() => expect(useResumePromptStore.getState().isOpen).toBe(true))
    expect(useResumePromptStore.getState().countdown).toBe(30)

    // Advance 5 seconds
    await vi.advanceTimersByTimeAsync(5000)
    expect(useResumePromptStore.getState().countdown).toBe(25)

    // Suppose a background service or bootstrap state briefly flickers ready: false
    rerender({ ready: false })

    // Prompt MUST NOT be closed and timer MUST continue ticking
    await vi.advanceTimersByTimeAsync(5000)
    expect(useResumePromptStore.getState().isOpen).toBe(true)
    expect(useResumePromptStore.getState().countdown).toBe(20)

    // Advance remaining time -> reaches 0 and resumes
    await vi.advanceTimersByTimeAsync(20000)
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).toHaveBeenCalledWith(sessionId, { allowedSubAgentIds: [] })
  })

  it('scanUnfinishedTasks does not pollute useMessageStore with entries from unhydrated sessions', async () => {
    const sessionId = 'sess-unhydrated-remote'
    useSessionStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'Remote Session',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      currentSessionId: 'other-session',
    })

    const remoteEntries: ConversationEntry[] = [
      {
        id: 'u1',
        sessionId,
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Prompt' }],
      },
    ]

    setHostBridge({
      SessionGet: vi.fn().mockResolvedValue({
        id: sessionId,
        entries: remoteEntries,
      }),
    } as any)

    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([])

    const { scanUnfinishedTasks } = await import('./useAutoResume')
    const result = await scanUnfinishedTasks()
    expect(result.unfinishedSessionIds).toContain(sessionId)

    // Crucial memory optimization: scanning must NOT pollute useMessageStore for background sessions
    expect(useMessageStore.getState().getEntries(sessionId)).toEqual([])
  })

  it('uses SessionFindUnfinished fast scan without calling SessionGet on unhydrated finished sessions', async () => {
    useSessionStore.setState({
      sessions: [
        { id: 's-finished', title: 'Finished', pinned: false, createdAt: 1000, updatedAt: 1000 },
        { id: 's-unfinished', title: 'Unfinished', pinned: false, createdAt: 1001, updatedAt: 1001 },
        { id: 's-inmem-done', title: 'InMem Done', pinned: false, createdAt: 1002, updatedAt: 1002 },
      ],
      currentSessionId: 's-inmem-done',
    })

    // In-memory entries for current session override disk status
    useMessageStore.getState().replaceSessionEntries('s-inmem-done', [
      { id: 'u0', sessionId: 's-inmem-done', createdAt: 1000, kind: 'user', content: [{ type: 'text', text: 'hi' }] },
      { id: 'a0', sessionId: 's-inmem-done', createdAt: 1001, kind: 'assistant', content: [{ type: 'text', text: 'done' }], status: 'done', stopReason: 'stop' },
    ])

    const sessionGetSpy = vi.fn()
    const findUnfinishedSpy = vi.fn().mockResolvedValue({
      unfinishedSessionIds: ['s-unfinished', 's-inmem-done'],
      fallbackSessionIds: [],
      activeSubAgents: [],
    })

    setHostBridge({
      SessionFindUnfinished: findUnfinishedSpy,
      SessionGet: sessionGetSpy,
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
    } as any)

    const { scanUnfinishedTasks } = await import('./useAutoResume')
    const copy = vi.spyOn(useMessageStore.getState(), 'getEntries')
    try {
        const result = await scanUnfinishedTasks()
        expect(copy).not.toHaveBeenCalled()
        expect(findUnfinishedSpy).toHaveBeenCalledTimes(1)
        expect(sessionGetSpy).not.toHaveBeenCalled()
        expect(result.unfinishedSessionIds).toEqual(['s-unfinished'])
        expect(result.totalCount).toBe(1)
    } finally {
        copy.mockRestore()
    }
  })

  it('falls back to SessionGet only for fallbackSessionIds and loads activeSubAgents returned by fast scan', async () => {
    useSessionStore.setState({
      sessions: [
        { id: 's-fallback', title: 'Fallback', pinned: false, createdAt: 1000, updatedAt: 1000 },
        { id: 's-parent', title: 'Parent', pinned: false, createdAt: 1001, updatedAt: 1001 },
      ],
      currentSessionId: null,
    })

    const sessionGetSpy = vi.fn(async (id: string) => {
      if (id === 's-fallback') {
        return {
          id: 's-fallback',
          entries: [
            { id: 'u-fb', sessionId: 's-fallback', createdAt: 1000, kind: 'user', content: [{ type: 'text', text: 'fb' }] },
          ],
        }
      }
      if (id === 's-parent') {
        return {
          id: 's-parent',
          entries: [
            { id: 'u-p', sessionId: 's-parent', createdAt: 1000, kind: 'user', content: [{ type: 'text', text: 'spawn' }] },
            {
              id: 'a-p',
              sessionId: 's-parent',
              createdAt: 1001,
              kind: 'assistant',
              content: [{ type: 'toolCall', id: 'tc-bg', name: 'spawn_agent', arguments: { name: 'Bg', prompt: 'work', model: 'gpt-4' } }],
              status: 'done',
              stopReason: 'toolUse',
            },
          ],
        }
      }
      if (id === 'sa-bg-sess') {
        return {
          id: 'sa-bg-sess',
          entries: [
            { id: 'u-sa', sessionId: 'sa-bg-sess', createdAt: 1002, kind: 'user', content: [{ type: 'text', text: 'work' }] },
          ],
        }
      }
      return null
    })

    setHostBridge({
      SessionFindUnfinished: vi.fn().mockResolvedValue({
        unfinishedSessionIds: [],
        fallbackSessionIds: ['s-fallback'],
        activeSubAgents: [
          {
            id: 'sa-bg',
            sessionId: 'sa-bg-sess',
            parentSessionId: 's-parent',
            parentToolCallId: 'tc-bg',
            name: 'Bg',
            status: 'running',
            createdAt: 1002,
            updatedAt: 1002,
          },
        ],
      }),
      SessionGet: sessionGetSpy,
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
    } as any)

    const { scanUnfinishedTasks } = await import('./useAutoResume')
    const result = await scanUnfinishedTasks()

    expect(result.unfinishedSessionIds).toEqual(['s-fallback'])
    expect(result.unfinishedSubAgentIds).toEqual(['sa-bg'])
    expect(result.totalCount).toBe(2)
    expect(useSubAgentStore.getState().agents.some((a) => a.id === 'sa-bg')).toBe(true)
  })

  it('auto-resumes non-paused Bot sessions immediately without prompting the user', async () => {
    const resumeSession = vi.fn().mockResolvedValue('bot-sess-active')
    const broadcastPromptSpy = vi.fn().mockResolvedValue(undefined)

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-active',
          botId: 'bot-active',
          title: 'Active Bot',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      currentSessionId: 'bot-sess-active',
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-active', [
      {
        id: 'u-bot-1',
        sessionId: 'bot-sess-active',
        createdAt: 1000,
        kind: 'user',
        visibility: 'internal',
        content: [{ type: 'text', text: '[CPA Bot Self-Trigger Wakeup]' }],
      },
    ])

    setHostBridge({
      BotList: vi.fn().mockResolvedValue([
        {
          id: 'bot-active',
          sessionId: 'bot-sess-active',
          name: 'Active Bot',
          status: 'active',
          pauseReason: null,
        },
      ]),
      SessionBroadcastResumePromptState: broadcastPromptSpy,
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
    } as any)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() =>
      expect(resumeSession).toHaveBeenCalledWith('bot-sess-active', { allowedSubAgentIds: [] }),
    )
    expect(resumeSession).toHaveBeenCalledTimes(1)
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(broadcastPromptSpy).toHaveBeenCalledWith({
      isOpen: false,
      totalCount: 0,
      countdown: 0,
      unfinishedSessionIds: [],
      unfinishedSubAgentIds: [],
    })
  })

  it('skips paused Bot sessions without prompting or auto-resuming', async () => {
    const resumeSession = vi.fn().mockResolvedValue(null)
    const broadcastPromptSpy = vi.fn().mockResolvedValue(undefined)

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-paused-user',
          botId: 'bot-paused-user',
          title: 'Paused User Bot',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'bot-sess-paused-fail',
          botId: 'bot-paused-fail',
          title: 'Paused Failure Bot',
          pinned: false,
          createdAt: 1001,
          updatedAt: 1001,
        },
      ],
      currentSessionId: 'bot-sess-paused-user',
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-paused-user', [
      {
        id: 'u-p1',
        sessionId: 'bot-sess-paused-user',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Paused user turn' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('bot-sess-paused-fail', [
      {
        id: 'u-p2',
        sessionId: 'bot-sess-paused-fail',
        createdAt: 1001,
        kind: 'user',
        content: [{ type: 'text', text: 'Paused failure turn' }],
      },
    ])

    setHostBridge({
      BotList: vi.fn().mockResolvedValue([
        {
          id: 'bot-paused-user',
          sessionId: 'bot-sess-paused-user',
          name: 'Paused User Bot',
          status: 'paused',
          pauseReason: 'user',
        },
        {
          id: 'bot-paused-fail',
          sessionId: 'bot-sess-paused-fail',
          name: 'Paused Failure Bot',
          status: 'paused',
          pauseReason: 'consecutive_failures',
        },
      ]),
      SessionBroadcastResumePromptState: broadcastPromptSpy,
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
    } as any)

    renderHook(() => useAutoResume(resumeSession))

    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).not.toHaveBeenCalled()
    expect(broadcastPromptSpy).toHaveBeenCalledWith({
      isOpen: false,
      totalCount: 0,
      countdown: 0,
      unfinishedSessionIds: [],
      unfinishedSubAgentIds: [],
    })
  })

  it('auto-resumes active Bot immediately while prompting only for normal sessions and isolating abort from Bot sessions', async () => {
    const resumeSession = vi.fn(async (sessionId?: string) => sessionId ?? null)
    const broadcastPromptSpy = vi.fn().mockResolvedValue(undefined)

    useSessionStore.setState({
      sessions: [
        {
          id: 'normal-sess',
          title: 'Normal Unfinished',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'bot-sess-active',
          botId: 'bot-active',
          title: 'Active Bot',
          pinned: false,
          createdAt: 1001,
          updatedAt: 1001,
        },
        {
          id: 'bot-sess-paused',
          botId: 'bot-paused',
          title: 'Paused Bot',
          pinned: false,
          createdAt: 1002,
          updatedAt: 1002,
        },
      ],
      currentSessionId: 'normal-sess',
    })
    useMessageStore.getState().replaceSessionEntries('normal-sess', [
      {
        id: 'u-normal',
        sessionId: 'normal-sess',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Normal prompt' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('bot-sess-active', [
      {
        id: 'u-bot-active',
        sessionId: 'bot-sess-active',
        createdAt: 1001,
        kind: 'user',
        content: [{ type: 'text', text: 'Bot active prompt' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('bot-sess-paused', [
      {
        id: 'u-bot-paused',
        sessionId: 'bot-sess-paused',
        createdAt: 1002,
        kind: 'user',
        content: [{ type: 'text', text: 'Bot paused prompt' }],
      },
    ])

    setHostBridge({
      BotList: vi.fn().mockResolvedValue([
        {
          id: 'bot-active',
          sessionId: 'bot-sess-active',
          name: 'Active Bot',
          status: 'active',
          pauseReason: null,
        },
        {
          id: 'bot-paused',
          sessionId: 'bot-sess-paused',
          name: 'Paused Bot',
          status: 'paused',
          pauseReason: 'user',
        },
      ]),
      SessionBroadcastResumePromptState: broadcastPromptSpy,
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
    } as any)

    renderHook(() => useAutoResume(resumeSession))

    // Active Bot auto-resumes immediately while prompt banner counts ONLY the normal session
    await vi.waitFor(() => {
      expect(resumeSession).toHaveBeenCalledWith('bot-sess-active', { allowedSubAgentIds: [] })
      expect(useResumePromptStore.getState().isOpen).toBe(true)
    })
    expect(resumeSession).toHaveBeenCalledTimes(1)
    expect(useResumePromptStore.getState().totalCount).toBe(1)
    expect(useResumePromptStore.getState().unfinishedSessionIds).toEqual(['normal-sess'])
    expect(broadcastPromptSpy).toHaveBeenCalledWith({
      isOpen: true,
      totalCount: 1,
      countdown: 30,
      unfinishedSessionIds: ['normal-sess'],
      unfinishedSubAgentIds: [],
    })

    // User clicks "Do not resume" -> ONLY normal session is marked aborted; Bot sessions remain untouched
    await useResumePromptStore.getState().onAbortAction?.()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    const normalEntries = useMessageStore.getState().getEntries('normal-sess')
    expect(normalEntries[normalEntries.length - 1]).toMatchObject({
      kind: 'assistant',
      status: 'aborted',
      stopReason: 'aborted',
    })
    expect(useMessageStore.getState().getEntries('bot-sess-paused')).toHaveLength(1)
    expect(useMessageStore.getState().getEntries('bot-sess-active')).toHaveLength(1)
    expect(resumeSession).toHaveBeenCalledTimes(1)
  })

  it('still auto-resumes active Bot sessions without prompting when resumeUnfinishedConversations is disabled', async () => {
    useSettingsStore.getState().setResumeUnfinishedConversations(false)
    const resumeSession = vi.fn(async (sessionId?: string) => sessionId ?? null)

    useSessionStore.setState({
      sessions: [
        {
          id: 'normal-sess',
          title: 'Normal Unfinished',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'bot-sess-active',
          botId: 'bot-active',
          title: 'Active Bot',
          pinned: false,
          createdAt: 1001,
          updatedAt: 1001,
        },
        {
          id: 'bot-sess-paused',
          botId: 'bot-paused',
          title: 'Paused Bot',
          pinned: false,
          createdAt: 1002,
          updatedAt: 1002,
        },
      ],
      currentSessionId: 'normal-sess',
    })
    useMessageStore.getState().replaceSessionEntries('normal-sess', [
      {
        id: 'u-normal',
        sessionId: 'normal-sess',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Normal prompt' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('bot-sess-active', [
      {
        id: 'u-bot-active',
        sessionId: 'bot-sess-active',
        createdAt: 1001,
        kind: 'user',
        content: [{ type: 'text', text: 'Bot active prompt' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('bot-sess-paused', [
      {
        id: 'u-bot-paused',
        sessionId: 'bot-sess-paused',
        createdAt: 1002,
        kind: 'user',
        content: [{ type: 'text', text: 'Bot paused prompt' }],
      },
    ])

    setHostBridge({
      BotList: vi.fn().mockResolvedValue([
        {
          id: 'bot-active',
          sessionId: 'bot-sess-active',
          name: 'Active Bot',
          status: 'active',
          pauseReason: null,
        },
        {
          id: 'bot-paused',
          sessionId: 'bot-sess-paused',
          name: 'Paused Bot',
          status: 'paused',
          pauseReason: 'user',
        },
      ]),
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
    } as any)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() =>
      expect(resumeSession).toHaveBeenCalledWith('bot-sess-active', { allowedSubAgentIds: [] }),
    )
    await vi.runAllTimersAsync()
    expect(useResumePromptStore.getState().isOpen).toBe(false)
    expect(resumeSession).toHaveBeenCalledTimes(1)
  })

  it('handles unfinished subagents owned by active vs paused Bot sessions without prompting', async () => {
    const resumeSession = vi.fn(async (sessionId?: string) => sessionId ?? null)

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-active',
          botId: 'bot-active',
          title: 'Active Bot',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'bot-sess-paused',
          botId: 'bot-paused',
          title: 'Paused Bot',
          pinned: false,
          createdAt: 1001,
          updatedAt: 1001,
        },
      ],
      currentSessionId: null,
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-active', [
      {
        id: 'u-ba',
        sessionId: 'bot-sess-active',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Run worker' }],
      },
      {
        id: 'a-ba',
        sessionId: 'bot-sess-active',
        createdAt: 1001,
        kind: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'tc-bot-active',
            name: 'spawn_agent',
            arguments: { name: 'BotWorker', prompt: 'work', model: 'gpt-4' },
          },
        ],
        status: 'done',
        stopReason: 'toolUse',
      },
    ])
    useMessageStore.getState().replaceSessionEntries('bot-sess-paused', [
      {
        id: 'u-bp',
        sessionId: 'bot-sess-paused',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Run paused worker' }],
      },
      {
        id: 'a-bp',
        sessionId: 'bot-sess-paused',
        createdAt: 1001,
        kind: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'tc-bot-paused',
            name: 'spawn_agent',
            arguments: { name: 'PausedWorker', prompt: 'work', model: 'gpt-4' },
          },
        ],
        status: 'done',
        stopReason: 'toolUse',
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-bot-active',
          name: 'BotWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-active',
          parentToolCallId: 'tc-bot-active',
          sessionId: 'sa-bot-active-sess',
          modelId: 'gpt-4',
          status: 'running',
          createdAt: 1002,
          updatedAt: 1002,
        },
        {
          id: 'sa-bot-paused',
          name: 'PausedWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-paused',
          parentToolCallId: 'tc-bot-paused',
          sessionId: 'sa-bot-paused-sess',
          modelId: 'gpt-4',
          status: 'running',
          createdAt: 1002,
          updatedAt: 1002,
        },
      ],
    })

    setHostBridge({
      BotList: vi.fn().mockResolvedValue([
        {
          id: 'bot-active',
          sessionId: 'bot-sess-active',
          name: 'Active Bot',
          status: 'active',
          pauseReason: null,
        },
        {
          id: 'bot-paused',
          sessionId: 'bot-sess-paused',
          name: 'Paused Bot',
          status: 'paused',
          pauseReason: 'user',
        },
      ]),
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
    } as any)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() =>
      expect(resumeSession).toHaveBeenCalledWith('bot-sess-active', {
        allowedSubAgentIds: ['sa-bot-active'],
      }),
    )
    await vi.runAllTimersAsync()
    expect(resumeSession).toHaveBeenCalledTimes(1)
    expect(useResumePromptStore.getState().isOpen).toBe(false)
  })

  it('does NOT self-heal away interrupted async Bot subagents whose parent Bot turn already fulfilled', async () => {
    const resumeSession = vi.fn().mockResolvedValue('bot-sess-async-bg')
    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-async-bg',
          title: 'Async Bot',
          botId: 'bot-async-bg',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-async-bg',
    })
    // Parent Bot turn already received toolResult ("status=running") and sent final acknowledgment (fulfilled!)
    useMessageStore.getState().replaceSessionEntries('bot-sess-async-bg', [
      {
        id: 'u-bot-async',
        sessionId: 'bot-sess-async-bg',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Investigate flaky CI' }],
      },
      {
        id: 'a-bot-spawn',
        sessionId: 'bot-sess-async-bg',
        createdAt: 1001,
        kind: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'tc-async-1',
            name: 'spawn_agent',
            arguments: { name: 'CIWorker', prompt: 'Investigate CI', model: 'gpt-4' },
          },
        ],
        status: 'done',
        stopReason: 'toolUse',
      },
      {
        id: 'tr-bot-spawn',
        sessionId: 'bot-sess-async-bg',
        createdAt: 1002,
        kind: 'toolResult',
        toolCallId: 'tc-async-1',
        toolName: 'spawn_agent',
        content: [{ type: 'text', text: '[sub-agent CIWorker id=sa-async-bg status=running]' }],
        isError: false,
      },
      {
        id: 'a-bot-ack',
        sessionId: 'bot-sess-async-bg',
        createdAt: 1003,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Dispatched CIWorker in background.' }],
        status: 'done',
        stopReason: 'stop',
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-async-bg',
          name: 'CIWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-async-bg',
          parentToolCallId: 'tc-async-1',
          sessionId: 'sa-async-bg-sess',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          createdAt: 1002,
          updatedAt: 1002,
        },
      ],
    })

    setHostBridge({
      BotList: vi.fn().mockResolvedValue([
        {
          id: 'bot-async-bg',
          sessionId: 'bot-sess-async-bg',
          name: 'Async Bot',
          status: 'active',
          pauseReason: null,
        },
      ]),
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
    } as any)

    renderHook(() => useAutoResume(resumeSession))

    await vi.waitFor(() =>
      expect(resumeSession).toHaveBeenCalledWith('bot-sess-async-bg', {
        allowedSubAgentIds: ['sa-async-bg'],
      }),
    )
    await vi.runAllTimersAsync()
    // Subagent record must NOT be falsely healed to aborted
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-async-bg')?.status).toBe('running')
  })

  it('recovers and persists missing callback to KVStore before healing a finished async subagent after a prior KV write failure', async () => {
    const kvBacking = new Map<string, unknown>()
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-recover',
          botId: 'bot-rec',
          title: 'Bot Recover',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-recover',
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-recover', [
      {
        id: 'u-bot-rec',
        sessionId: 'bot-sess-recover',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Run async check' }],
      },
      {
        id: 'a-rec-spawn',
        sessionId: 'bot-sess-recover',
        createdAt: 1001,
        kind: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'tc-async-rec',
            name: 'spawn_agent',
            arguments: { name: 'RecoverWorker', prompt: 'Run check', model: 'gpt-4' },
          },
        ],
        status: 'done',
        stopReason: 'toolUse',
      },
      {
        id: 'tr-rec-1',
        sessionId: 'bot-sess-recover',
        createdAt: 1002,
        kind: 'toolResult',
        toolCallId: 'tc-async-rec',
        toolName: 'spawn_agent',
        content: [{ type: 'text', text: '[sub-agent RecoverWorker id=sa-rec-1 status=running mode=async]' }],
        isError: false,
      },
      {
        id: 'a-bot-rec-ack',
        sessionId: 'bot-sess-recover',
        createdAt: 1003,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Dispatched RecoverWorker.' }],
        status: 'done',
        stopReason: 'stop',
      },
    ])
    // Child finished cleanly (done/stop) on disk, but prior KVStore write failed so status stayed 'running'!
    useMessageStore.getState().replaceSessionEntries('sa-rec-1', [
      {
        id: 'u-child-rec',
        sessionId: 'sa-rec-1',
        createdAt: 1004,
        kind: 'user',
        content: [{ type: 'text', text: 'Run check' }],
      },
      {
        id: 'a-child-rec',
        sessionId: 'sa-rec-1',
        createdAt: 1010,
        kind: 'assistant',
        content: [{ type: 'text', text: 'All 42 checks passed!' }],
        status: 'done',
        stopReason: 'stop',
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-rec-1',
          name: 'RecoverWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-recover',
          parentToolCallId: 'tc-async-rec',
          sessionId: 'sa-rec-1',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          createdAt: 1002,
          updatedAt: 1004,
        },
      ],
    })

    setHostBridge({
      KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
      KVStoreSet: vi.fn(async (key: string, value: unknown) => {
        kvBacking.set(key, value)
      }),
      KVStoreSave: vi.fn(async () => {}),
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    const scanResult = await scanUnfinishedTasks()
    expect(scanResult.unfinishedSubAgentIds).toEqual([])
    // Subagent healed to completed ONLY AFTER callback was durably persisted into KVStore!
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-rec-1')?.status).toBe('completed')
    const persisted = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
    expect(persisted?.['bot-sess-recover']).toHaveLength(1)
    expect(persisted?.['bot-sess-recover']?.[0]?.agentId).toBe('sa-rec-1')
    expect(persisted?.['bot-sess-recover']?.[0]?.resultText).toBe('All 42 checks passed!')
    expect(persisted?.['bot-sess-recover']?.[0]?.deliveryId).toBe('sa-turn:sa-rec-1:a-child-rec')
    expect(updateSubAgent).toHaveBeenCalledWith(expect.objectContaining({ id: 'sa-rec-1', status: 'completed' }))
  })

  it('deduplicates async recovery per turn (not per agentId) and preserves error status without borrowing prior turn text', async () => {
    const kvBacking = new Map<string, unknown>([
      [
        'agent.pendingSubAgentCallbacks',
        {
          'bot-sess-turns': [
            {
              deliveryId: 'sa-turn:sa-multi-1:a-turn-1',
              parentSessionId: 'bot-sess-turns',
              agentId: 'sa-multi-1',
              agentName: 'MultiTurnWorker',
              modelId: 'gpt-4',
              status: 'completed',
              resultText: 'Turn 1 succeeded',
              contextMetrics: {
                contextTokens: null,
                contextTokensSource: 'unknown',
                maxContextTokens: null,
                usagePercent: null,
              },
              startedAt: 1000,
              completedAt: 1005,
              triggerOrigin: 'user',
            },
          ],
        },
      ],
    ])
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-turns',
          botId: 'bot-turns',
          title: 'Bot Multi Turn',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-turns',
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-turns', [
      {
        id: 'u-bot-t',
        sessionId: 'bot-sess-turns',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Run multi-turn worker' }],
      },
    ])
    // Turn 1 succeeded (its callback is already in KV); Turn 2 failed with empty content and errorMessage!
    useMessageStore.getState().replaceSessionEntries('sa-multi-1', [
      {
        id: 'u-turn-1',
        sessionId: 'sa-multi-1',
        createdAt: 1001,
        kind: 'user',
        content: [{ type: 'text', text: 'Turn 1' }],
      },
      {
        id: 'a-turn-1',
        sessionId: 'sa-multi-1',
        createdAt: 1005,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Turn 1 succeeded' }],
        status: 'done',
        stopReason: 'stop',
      },
      {
        id: 'u-turn-2',
        sessionId: 'sa-multi-1',
        createdAt: 1010,
        kind: 'user',
        content: [{ type: 'text', text: 'Turn 2' }],
      },
      {
        id: 'a-turn-2',
        sessionId: 'sa-multi-1',
        createdAt: 1015,
        kind: 'assistant',
        content: [],
        status: 'error',
        stopReason: 'error',
        errorMessage: 'Turn 2 build failed',
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-multi-1',
          name: 'MultiTurnWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-turns',
          sessionId: 'sa-multi-1',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          lastMessage: 'Turn 1 succeeded',
          createdAt: 1000,
          updatedAt: 1015,
        },
      ],
    })

    setHostBridge({
      KVStoreGet: vi.fn(async (key: string) => kvBacking.get(key)),
      KVStoreSet: vi.fn(async (key: string, value: unknown) => {
        kvBacking.set(key, value)
      }),
      KVStoreSave: vi.fn(async () => {}),
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    const scanResult = await scanUnfinishedTasks()
    expect(scanResult.unfinishedSubAgentIds).toEqual([])
    // Healed to 'error' (NOT 'completed')!
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-multi-1')?.status).toBe('error')
    const persisted = kvBacking.get('agent.pendingSubAgentCallbacks') as Record<string, any[]> | undefined
    const list = persisted?.['bot-sess-turns'] ?? []
    expect(list).toHaveLength(2)
    const turn2Cb = list.find((e: any) => e.deliveryId === 'sa-turn:sa-multi-1:a-turn-2')
    expect(turn2Cb).toBeDefined()
    expect(turn2Cb.status).toBe('error')
    expect(turn2Cb.resultText).toBe('Turn 2 build failed')
    expect(turn2Cb.resultText).not.toContain('Turn 1 succeeded')
  })

  it('heals aborted subagent with pending tool calls to aborted without auto-resuming', async () => {
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)
    useSessionStore.setState({
      sessions: [
        {
          id: 'sess-abort-tc',
          title: 'Abort Tool Call Parent',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'sess-abort-tc',
    })
    useMessageStore.getState().replaceSessionEntries('sess-abort-tc', [
      {
        id: 'u-p-abort',
        sessionId: 'sess-abort-tc',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Run worker' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('sa-abort-tc', [
      {
        id: 'u-c-abort',
        sessionId: 'sa-abort-tc',
        createdAt: 1001,
        kind: 'user',
        content: [{ type: 'text', text: 'Do work' }],
      },
      {
        id: 'a-c-abort',
        sessionId: 'sa-abort-tc',
        createdAt: 1002,
        kind: 'assistant',
        status: 'aborted',
        stopReason: 'aborted',
        content: [
          {
            type: 'toolCall',
            id: 'tc-unreturned-1',
            name: 'bash',
            arguments: { command: 'sleep 10' },
          },
        ],
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-abort-tc',
          name: 'AbortedWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'sess-abort-tc',
          sessionId: 'sa-abort-tc',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          createdAt: 1000,
          updatedAt: 1002,
        },
      ],
    })

    setHostBridge({
      KVStoreGet: vi.fn(async () => undefined),
      KVStoreSet: vi.fn(async () => {}),
      KVStoreSave: vi.fn(async () => {}),
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    const scanResult = await scanUnfinishedTasks()
    expect(scanResult.unfinishedSubAgentIds).toEqual([])
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-abort-tc')?.status).toBe('aborted')
    expect(updateSubAgent).toHaveBeenCalledWith(expect.objectContaining({ id: 'sa-abort-tc', status: 'aborted' }))
  })

  it('captures parent stop epoch before loading parent history and skips healSubAgent when recovery is cancelled', async () => {
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)
    let resolveParentLoad!: (payload: { entries: any[] }) => void
    const parentLoadGate = new Promise<{ entries: any[] }>((resolve) => {
      resolveParentLoad = resolve
    })
    let resolveParentLoadStarted!: () => void
    const parentLoadStarted = new Promise<void>((resolve) => {
      resolveParentLoadStarted = resolve
    })

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-stop-parent-load',
          botId: 'bot-spl',
          title: 'Bot Stop Parent Load',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-stop-parent-load',
    })
    // Parent entries are NOT in memory so scanUnfinishedTasks awaits loadSessionEntries(parentSessionId)!
    useMessageStore.getState().replaceSessionEntries('sa-spl-1', [
      {
        id: 'u-spl-c',
        sessionId: 'sa-spl-1',
        createdAt: 1001,
        kind: 'user',
        content: [{ type: 'text', text: 'Work' }],
      },
      {
        id: 'a-spl-c',
        sessionId: 'sa-spl-1',
        createdAt: 1005,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Finished work' }],
        status: 'done',
        stopReason: 'stop',
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-spl-1',
          name: 'StopParentLoadWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-stop-parent-load',
          parentToolCallId: 'tc-spl-1',
          sessionId: 'sa-spl-1',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          createdAt: 1000,
          updatedAt: 1005,
        },
      ],
    })

    setHostBridge({
      SessionGet: vi.fn(async (sid: string) => {
        if (sid === 'bot-sess-stop-parent-load') {
          resolveParentLoadStarted()
          return parentLoadGate
        }
        return null
      }),
      KVStoreGet: vi.fn(async () => undefined),
      KVStoreSet: vi.fn(async () => {}),
      KVStoreSave: vi.fn(async () => {}),
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    const scanPromise = scanUnfinishedTasks()
    await parentLoadStarted

    // Simulate parent stop() marking subagent aborted while parent history load is pending
    useSubAgentStore.getState().mergeHostAgents([
      {
        ...useSubAgentStore.getState().agents[0]!,
        status: 'aborted',
      },
    ])
    // Even if recoverAsyncSubAgentCallback returns 'cancelled' (tested via active runtime in bot test),
    // verify the helper returns cleanly and does not clobber state when cancelled.
    resolveParentLoad({
      entries: [
        {
          id: 'u-spl-p',
          sessionId: 'bot-sess-stop-parent-load',
          createdAt: 1000,
          kind: 'user',
          content: [{ type: 'text', text: 'Run' }],
        },
        {
          id: 'a-spl-p',
          sessionId: 'bot-sess-stop-parent-load',
          createdAt: 1001,
          kind: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'tc-spl-1',
              name: 'spawn_agent',
              arguments: { name: 'StopParentLoadWorker', prompt: 'Work', model: 'gpt-4' },
            },
          ],
          status: 'done',
          stopReason: 'toolUse',
        },
        {
          id: 'tr-spl-p',
          sessionId: 'bot-sess-stop-parent-load',
          createdAt: 1002,
          kind: 'toolResult',
          toolCallId: 'tc-spl-1',
          toolName: 'spawn_agent',
          content: [{ type: 'text', text: '[sub-agent StopParentLoadWorker id=sa-spl-1 status=running mode=async]' }],
          isError: false,
        },
      ],
    })
    await scanPromise
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-spl-1')?.status).toBe('aborted')
    expect(updateSubAgent).not.toHaveBeenCalled()
  })

  it('keeps async subagent resumable when parent session is loaded first via ensureSessionLoaded before scanUnfinishedTasks', async () => {
    const { ensureSessionLoaded } = await import('@/application/services/persistenceService')
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)
    const parentEntries = [
      {
        id: 'u-pf-1',
        sessionId: 'bot-sess-pf',
        createdAt: 1000,
        kind: 'user',
        content: [{ type: 'text', text: 'Investigate' }],
      },
      {
        id: 'a-pf-1',
        sessionId: 'bot-sess-pf',
        createdAt: 1001,
        kind: 'assistant',
        status: 'done',
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'tc-pf-1',
            name: 'spawn_agent',
            arguments: { name: 'AsyncPF', prompt: 'Investigate', model: 'gpt-4' },
          },
        ],
      },
      {
        id: 'tr-pf-1',
        sessionId: 'bot-sess-pf',
        createdAt: 1002,
        kind: 'toolResult',
        toolCallId: 'tc-pf-1',
        toolName: 'spawn_agent',
        content: [{ type: 'text', text: '[sub-agent AsyncPF id=sa-pf-1 status=running mode=async]' }],
        isError: false,
      },
    ]
    const childEntries = [
      {
        id: 'u-pf-child',
        sessionId: 'sa-pf-1',
        createdAt: 1003,
        kind: 'user',
        content: [{ type: 'text', text: 'Investigate' }],
      },
    ]
    const saRecord = {
      id: 'sa-pf-1',
      name: 'AsyncPF',
      color: '#fff',
      icon: 'sparkle',
      parentSessionId: 'bot-sess-pf',
      parentToolCallId: 'tc-pf-1',
      sessionId: 'sa-pf-1',
      modelId: 'gpt-4',
      status: 'running',
      executionMode: 'async',
      triggerOrigin: 'user',
      startHookState: 'accepted',
      createdAt: 1002,
      updatedAt: 1003,
    }

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-pf',
          botId: 'bot-pf',
          title: 'Parent First',
          pinned: false,
          createdAt: 1000,
          updatedAt: 1003,
        },
      ],
      currentSessionId: 'bot-sess-pf',
    })

    setHostBridge({
      SessionGet: vi.fn(async (sid: string) => {
        if (sid === 'bot-sess-pf') {
          return { entries: parentEntries, subAgents: [saRecord] }
        }
        if (sid === 'sa-pf-1') {
          return { entries: childEntries }
        }
        return null
      }),
      SessionFindUnfinished: vi.fn(async () => ({
        unfinishedSessionIds: [],
        fallbackSessionIds: [],
        activeSubAgents: [saRecord],
      })),
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    // Load parent session FIRST (goes through sanitizeSubAgents -> useSubAgentStore)
    await ensureSessionLoaded('bot-sess-pf')
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-pf-1')?.executionMode).toBe('async')

    // Now scanUnfinishedTasks MUST keep sa-pf-1 resumable instead of healing it to 'completed'
    const scanResult = await scanUnfinishedTasks()
    expect(scanResult.unfinishedSubAgentIds).toContain('sa-pf-1')
    expect(updateSubAgent).not.toHaveBeenCalled()
  })

  it('does not re-insert a subagent deleted during scanUnfinishedTasks and does not heal when SessionGet rejects', async () => {
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)
    let resolveParentLoad!: (payload: { entries: any[] }) => void
    const parentLoadGate = new Promise<{ entries: any[] }>((resolve) => {
      resolveParentLoad = resolve
    })
    let resolveParentLoadStarted!: () => void
    const parentLoadStarted = new Promise<void>((resolve) => {
      resolveParentLoadStarted = resolve
    })

    useSessionStore.setState({
      sessions: [
        {
          id: 'sess-del-sa',
          title: 'Delete SA',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'sess-err-sa',
          title: 'Err SA',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'sess-del-sa',
    })
    useMessageStore.getState().replaceSessionEntries('sa-del-1', [
      {
        id: 'u-del-c',
        sessionId: 'sa-del-1',
        createdAt: 1001,
        kind: 'user',
        content: [{ type: 'text', text: 'Work' }],
      },
      {
        id: 'a-del-c',
        sessionId: 'sa-del-1',
        createdAt: 1005,
        kind: 'assistant',
        content: [{ type: 'text', text: 'Done' }],
        status: 'done',
        stopReason: 'stop',
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-del-1',
          name: 'DeletedWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'sess-del-sa',
          parentToolCallId: 'tc-del-1',
          sessionId: 'sa-del-1',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'sync',
          createdAt: 1000,
          updatedAt: 1005,
        },
        {
          id: 'sa-ioerr-1',
          name: 'IoErrWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'sess-err-sa',
          parentToolCallId: 'tc-err-1',
          sessionId: 'sa-ioerr-1',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          createdAt: 1000,
          updatedAt: 1005,
        },
      ],
    })

    setHostBridge({
      SessionGet: vi.fn(async (sid: string) => {
        if (sid === 'sess-del-sa') {
          resolveParentLoadStarted()
          return parentLoadGate
        }
        if (sid === 'sess-err-sa' || sid === 'sa-ioerr-1') {
          throw new Error('Transient SQLite failure')
        }
        return null
      }),
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    const scanPromise = scanUnfinishedTasks()
    await parentLoadStarted

    // Delete sa-del-1 from store while scanUnfinishedTasks awaits parent entries
    useSubAgentStore.getState().removeAgentsForParent('sess-del-sa')

    resolveParentLoad({ entries: [] })
    await scanPromise

    // Deleted subagent MUST NOT be re-inserted into store or written to DB
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-del-1')).toBeUndefined()
    // Subagent whose SessionGet rejected MUST NOT be falsely healed OR queued into unfinishedSubAgentIds!
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-ioerr-1')?.status).toBe('running')
    expect(updateSubAgent).not.toHaveBeenCalled()
    const scanRes = await scanPromise
    expect(scanRes.unfinishedSubAgentIds).not.toContain('sa-ioerr-1')
  })

  it('skips callback recovery when subagent is deleted during KV check and idempotently settles rejected-but-running subagents', async () => {
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)
    const kvBacking = new Map<string, unknown>()
    let releaseKvCheck!: () => void
    const kvCheckGate = new Promise<void>((resolve) => {
      releaseKvCheck = resolve
    })
    let resolveKvCheckStarted!: () => void
    const kvCheckStarted = new Promise<void>((resolve) => {
      resolveKvCheckStarted = resolve
    })

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-del-cb',
          botId: 'bot-dcb',
          title: 'Del CB',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'bot-sess-rej-crash',
          botId: 'bot-rc',
          title: 'Rej Crash',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-del-cb',
    })
    // Parent histories in memory with fulfilled async spawn_agent receipts
    useMessageStore.getState().replaceSessionEntries('bot-sess-del-cb', [
      {
        id: 'u-dcb',
        sessionId: 'bot-sess-del-cb',
        createdAt: 100,
        kind: 'user',
        content: [{ type: 'text', text: 'Go' }],
      },
      {
        id: 'a-dcb',
        sessionId: 'bot-sess-del-cb',
        createdAt: 101,
        kind: 'assistant',
        status: 'done',
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'tc-dcb-1',
            name: 'spawn_agent',
            arguments: { name: 'DelCbWorker', prompt: 'Work', model: 'gpt-4' },
          },
        ],
      },
      {
        id: 'tr-dcb',
        sessionId: 'bot-sess-del-cb',
        createdAt: 102,
        kind: 'toolResult',
        toolCallId: 'tc-dcb-1',
        toolName: 'spawn_agent',
        content: [{ type: 'text', text: '[sub-agent DelCbWorker id=sa-dcb-1 status=running mode=async]' }],
        isError: false,
      },
    ])
    useMessageStore.getState().replaceSessionEntries('sa-dcb-1', [
      {
        id: 'u-dcb-c',
        sessionId: 'sa-dcb-1',
        createdAt: 103,
        kind: 'user',
        content: [{ type: 'text', text: 'Work' }],
      },
      {
        id: 'a-dcb-c',
        sessionId: 'sa-dcb-1',
        createdAt: 105,
        kind: 'assistant',
        status: 'done',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Stale deleted result' }],
      },
    ])

    useMessageStore.getState().replaceSessionEntries('bot-sess-rej-crash', [
      {
        id: 'u-rc',
        sessionId: 'bot-sess-rej-crash',
        createdAt: 200,
        kind: 'user',
        content: [{ type: 'text', text: 'Run restricted' }],
      },
      {
        id: 'a-rc',
        sessionId: 'bot-sess-rej-crash',
        createdAt: 201,
        kind: 'assistant',
        status: 'done',
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'tc-rc-1',
            name: 'spawn_agent',
            arguments: { name: 'RejCrashWorker', prompt: 'Restricted', model: 'gpt-4' },
          },
        ],
      },
      {
        id: 'tr-rc',
        sessionId: 'bot-sess-rej-crash',
        createdAt: 202,
        kind: 'toolResult',
        toolCallId: 'tc-rc-1',
        toolName: 'spawn_agent',
        content: [{ type: 'text', text: '[sub-agent RejCrashWorker id=sa-rc-1 status=running mode=async]' }],
        isError: false,
      },
    ])
    // Child still has initial user entry (crashed right after persisting startHookState='rejected')
    useMessageStore.getState().replaceSessionEntries('sa-rc-1', [
      {
        id: 'u-rc-c',
        sessionId: 'sa-rc-1',
        createdAt: 203,
        kind: 'user',
        content: [{ type: 'text', text: 'Restricted' }],
      },
    ])

    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-dcb-1',
          name: 'DelCbWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-del-cb',
          parentToolCallId: 'tc-dcb-1',
          sessionId: 'sa-dcb-1',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          createdAt: 102,
          updatedAt: 105,
        },
        {
          id: 'sa-rc-1',
          name: 'RejCrashWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-rej-crash',
          parentToolCallId: 'tc-rc-1',
          sessionId: 'sa-rc-1',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          startHookState: 'rejected',
          errorMessage: 'Policy denied',
          createdAt: 202,
          updatedAt: 203,
        },
      ],
    })

    let firstKvGet = true
    setHostBridge({
      KVStoreGet: vi.fn(async (key: string) => {
        if (firstKvGet) {
          firstKvGet = false
          resolveKvCheckStarted()
          await kvCheckGate
        }
        return kvBacking.get(key)
      }),
      KVStoreSet: vi.fn(async (key: string, val: unknown) => {
        kvBacking.set(key, JSON.parse(JSON.stringify(val)))
      }),
      KVStoreSave: vi.fn(async () => {}),
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    const scanPromise = scanUnfinishedTasks()
    await kvCheckStarted

    // Delete sa-dcb-1 from store while KV check is awaiting (keep parent session alive!)
    useSubAgentStore.getState().removeAgentsForParent('bot-sess-del-cb')
    releaseKvCheck()

    const scanRes = await scanPromise
    const persistedKv = (kvBacking.get('agent.pendingSubAgentCallbacks') as any) ?? {}
    // Deleted subagent MUST NOT enqueue any callback!
    expect(persistedKv['bot-sess-del-cb']).toBeUndefined()

    // Rejected-but-running subagent MUST NOT be queued for resume, MUST deliver error callback,
    // and MUST transition to 'error' with terminal error history!
    expect(scanRes.unfinishedSubAgentIds).not.toContain('sa-rc-1')
    expect(persistedKv['bot-sess-rej-crash']).toHaveLength(1)
    expect(persistedKv['bot-sess-rej-crash'][0]).toMatchObject({
      agentId: 'sa-rc-1',
      status: 'error',
      deliveryId: 'sa-turn:sa-rc-1:hook-rejected-sa-rc-1',
    })
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-rc-1')?.status).toBe('error')
    expect(useMessageStore.getState().getEntries('sa-rc-1')).toEqual([
      expect.objectContaining({
        id: 'hook-rejected-sa-rc-1',
        kind: 'assistant',
        status: 'error',
        errorMessage: 'Policy denied',
      }),
    ])
  })

  it('does not recreate history for a rejected subagent deleted during scanUnfinishedTasks load', async () => {
    const sessionSet = vi.fn().mockResolvedValue(undefined)
    let releaseChildLoad!: (payload: { entries: any[] }) => void
    const childLoadGate = new Promise<{ entries: any[] }>((resolve) => {
      releaseChildLoad = resolve
    })
    let resolveChildLoadStarted!: () => void
    const childLoadStarted = new Promise<void>((resolve) => {
      resolveChildLoadStarted = resolve
    })

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-rej-del',
          botId: 'bot-rd',
          title: 'Rej Del',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-rej-del',
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-rej-del', [
      {
        id: 'u-rd-p',
        sessionId: 'bot-sess-rej-del',
        createdAt: 100,
        kind: 'user',
        content: [{ type: 'text', text: 'Go' }],
      },
      {
        id: 'a-rd-p',
        sessionId: 'bot-sess-rej-del',
        createdAt: 101,
        kind: 'assistant',
        status: 'done',
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'tc-rd-1',
            name: 'spawn_agent',
            arguments: { name: 'RejDelWorker', prompt: 'Work', model: 'gpt-4' },
          },
        ],
      },
      {
        id: 'tr-rd-p',
        sessionId: 'bot-sess-rej-del',
        createdAt: 102,
        kind: 'toolResult',
        toolCallId: 'tc-rd-1',
        toolName: 'spawn_agent',
        content: [{ type: 'text', text: '[sub-agent RejDelWorker id=sa-rd-1 status=running mode=async]' }],
        isError: false,
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-rd-1',
          name: 'RejDelWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-rej-del',
          parentToolCallId: 'tc-rd-1',
          sessionId: 'sa-rd-1',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          startHookState: 'rejected',
          errorMessage: 'Denied',
          createdAt: 102,
          updatedAt: 103,
        },
      ],
    })
    setHostBridge({
      SessionGet: vi.fn(async (sid: string) => {
        if (sid === 'sa-rd-1') {
          resolveChildLoadStarted()
          return childLoadGate
        }
        return null
      }),
      SessionSet: sessionSet,
      KVStoreGet: vi.fn(async () => undefined),
    } as any)

    const scanPromise = scanUnfinishedTasks()
    await childLoadStarted

    // Delete the rejected subagent while its child history is still loading
    useSubAgentStore.getState().removeAgentsForParent('bot-sess-rej-del')
    releaseChildLoad({
      entries: [
        {
          id: 'u-rd-c',
          sessionId: 'sa-rd-1',
          createdAt: 103,
          kind: 'user',
          content: [{ type: 'text', text: 'Work' }],
        },
      ],
    })
    await scanPromise

    expect(useMessageStore.getState().getEntries('sa-rd-1')).toEqual([])
    expect(sessionSet).not.toHaveBeenCalled()
  })

  it('passes allowedSubAgentIds when a parent has a user-aborted sync sibling alongside a verified unfinished subagent', async () => {
    const resumeSession = vi.fn().mockResolvedValue('bot-sess-aborted-sib')
    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-aborted-sib',
          botId: 'bot-asib',
          title: 'Bot Sibling',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-aborted-sib',
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-aborted-sib', [
      {
        id: 'u-p-asib',
        sessionId: 'bot-sess-aborted-sib',
        createdAt: 100,
        kind: 'user',
        content: [{ type: 'text', text: 'Run' }],
      },
      {
        id: 'a-p-asib',
        sessionId: 'bot-sess-aborted-sib',
        createdAt: 101,
        kind: 'assistant',
        status: 'done',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Dispatched' }],
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-active-A',
          name: 'ActiveA',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-aborted-sib',
          sessionId: 'sa-active-A',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          createdAt: 102,
          updatedAt: 103,
        },
        {
          id: 'sa-stopped-sync-B',
          name: 'StoppedSyncB',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-aborted-sib',
          sessionId: 'sa-stopped-sync-B',
          modelId: 'gpt-4',
          status: 'aborted',
          createdAt: 102,
          updatedAt: 103,
        },
      ],
    })
    useMessageStore.getState().replaceSessionEntries('sa-active-A', [
      {
        id: 'u-sa-a',
        sessionId: 'sa-active-A',
        createdAt: 102,
        kind: 'user',
        content: [{ type: 'text', text: 'Do A' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('sa-stopped-sync-B', [
      {
        id: 'u-sa-b',
        sessionId: 'sa-stopped-sync-B',
        createdAt: 102,
        kind: 'user',
        content: [{ type: 'text', text: 'Stopped B' }],
      },
    ])
    setHostBridge({
      BotList: vi.fn().mockResolvedValue([
        {
          id: 'bot-asib',
          sessionId: 'bot-sess-aborted-sib',
          name: 'Bot Sibling',
          status: 'active',
          pauseReason: null,
        },
      ]),
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
      SessionGet: vi.fn(async (sid: string) => ({
        entries: useMessageStore.getState().getEntries(sid),
      })),
      KVStoreGet: vi.fn(async () => undefined),
    } as any)

    renderHook(() => useAutoResume(resumeSession))
    await vi.waitFor(() =>
      expect(resumeSession).toHaveBeenCalledWith('bot-sess-aborted-sib', {
        allowedSubAgentIds: ['sa-active-A'],
      }),
    )
  })

  it('skips a verified sync subagent stopped while waiting for an earlier session to resume', async () => {
    let releaseFirstResume!: () => void
    const firstResumeGate = new Promise<void>((r) => {
      releaseFirstResume = r
    })
    let resolveFirstResumeStarted!: () => void
    const firstResumeStarted = new Promise<void>((r) => {
      resolveFirstResumeStarted = r
    })
    const resumeSession = vi.fn(async (sid?: string) => {
      if (sid === 'bot-first') {
        resolveFirstResumeStarted()
        await firstResumeGate
      }
      return sid ?? null
    })

    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-first',
          botId: 'bot-1',
          title: 'First Bot',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'bot-second',
          botId: 'bot-2',
          title: 'Second Bot',
          pinned: false,
          createdAt: 2,
          updatedAt: 2,
        },
      ],
      currentSessionId: 'bot-first',
    })
    useMessageStore.getState().replaceSessionEntries('bot-first', [
      {
        id: 'u-bf-1',
        sessionId: 'bot-first',
        createdAt: 100,
        kind: 'user',
        content: [{ type: 'text', text: 'First unfinished' }],
      },
    ])
    useMessageStore.getState().replaceSessionEntries('bot-second', [
      {
        id: 'u-bs-1',
        sessionId: 'bot-second',
        createdAt: 100,
        kind: 'user',
        content: [{ type: 'text', text: 'Done parent' }],
      },
      {
        id: 'a-bs-1',
        sessionId: 'bot-second',
        createdAt: 101,
        kind: 'assistant',
        status: 'done',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done' }],
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-sync-stop-during-wait',
          name: 'SyncStopWait',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-second',
          sessionId: 'sa-sync-stop-during-wait',
          modelId: 'gpt-4',
          status: 'running',
          createdAt: 102,
          updatedAt: 103,
        },
      ],
    })
    useMessageStore.getState().replaceSessionEntries('sa-sync-stop-during-wait', [
      {
        id: 'u-sa-sw',
        sessionId: 'sa-sync-stop-during-wait',
        createdAt: 102,
        kind: 'user',
        content: [{ type: 'text', text: 'Work' }],
      },
    ])
    setHostBridge({
      BotList: vi.fn().mockResolvedValue([
        { id: 'bot-1', sessionId: 'bot-first', name: 'Bot 1', status: 'active', pauseReason: null },
        { id: 'bot-2', sessionId: 'bot-second', name: 'Bot 2', status: 'active', pauseReason: null },
      ]),
      SessionGetActiveRuns: vi.fn().mockResolvedValue([]),
      SessionGet: vi.fn(async (sid: string) => ({
        entries: useMessageStore.getState().getEntries(sid),
      })),
      KVStoreGet: vi.fn(async () => undefined),
    } as any)

    renderHook(() => useAutoResume(resumeSession))
    await firstResumeStarted

    // User stops sa-sync-stop-during-wait while bot-first is still resuming
    useSubAgentStore.setState({
      agents: useSubAgentStore.getState().agents.map((a) =>
        a.id === 'sa-sync-stop-during-wait' ? { ...a, status: 'aborted' } : a,
      ),
    })
    releaseFirstResume()

    await vi.waitFor(() =>
      expect(resumeSession).toHaveBeenCalledWith('bot-first', { allowedSubAgentIds: [] }),
    )
    await vi.advanceTimersByTimeAsync(50)
    // bot-second has no unfinished parent work and its only verified subagent was aborted -> MUST NOT be resumed!
    expect(resumeSession).toHaveBeenCalledTimes(1)
  })

  it('does not trust raw KVStoreGet RAM hit when KVStoreSave fails during scanUnfinishedTasks recovery', async () => {
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)
    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-dirty-ram',
          botId: 'bot-dr',
          title: 'Dirty RAM',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-dirty-ram',
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-dirty-ram', [
      {
        id: 'u-dr',
        sessionId: 'bot-sess-dirty-ram',
        createdAt: 100,
        kind: 'user',
        content: [{ type: 'text', text: 'Go' }],
      },
      {
        id: 'a-dr',
        sessionId: 'bot-sess-dirty-ram',
        createdAt: 101,
        kind: 'assistant',
        status: 'done',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Dispatched' }],
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-dirty-ram',
          name: 'DirtyRamWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-dirty-ram',
          sessionId: 'sa-dirty-ram',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          createdAt: 102,
          updatedAt: 103,
        },
      ],
    })
    useMessageStore.getState().replaceSessionEntries('sa-dirty-ram', [
      {
        id: 'u-sa-dr',
        sessionId: 'sa-dirty-ram',
        createdAt: 102,
        kind: 'user',
        content: [{ type: 'text', text: 'Work' }],
      },
      {
        id: 'a-sa-dr',
        sessionId: 'sa-dirty-ram',
        createdAt: 104,
        kind: 'assistant',
        status: 'done',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Completed!' }],
      },
    ])
    // Backend KV RAM already holds the unsaved entry, but KVStoreSave fails!
    const kvRam = new Map<string, unknown>([
      [
        'agent.pendingSubAgentCallbacks',
        {
          'bot-sess-dirty-ram': [
            {
              deliveryId: 'sa-turn:sa-dirty-ram:a-sa-dr',
              parentSessionId: 'bot-sess-dirty-ram',
              agentId: 'sa-dirty-ram',
              agentName: 'DirtyRamWorker',
              modelId: 'gpt-4',
              status: 'completed',
              resultText: 'Completed!',
            },
          ],
        },
      ],
    ])
    setHostBridge({
      SessionGet: vi.fn(async (sid: string) => ({
        entries: useMessageStore.getState().getEntries(sid),
      })),
      KVStoreGet: vi.fn(async (k: string) => kvRam.get(k)),
      KVStoreSet: vi.fn(async (k: string, v: unknown) => {
        kvRam.set(k, v)
      }),
      KVStoreSave: vi.fn(async () => {
        throw new Error('Disk flush failed')
      }),
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    await scanUnfinishedTasks()
    // Subagent MUST remain 'running' (NOT healed to completed) because KVStoreSave failed!
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-dirty-ram')?.status).toBe(
      'running',
    )
    expect(updateSubAgent).not.toHaveBeenCalled()
  })

  it('skips duplicate callback recovery if startup hydration delivers the callback to live parent entries while scanning child history', async () => {
    const kvSet = vi.fn(async () => {})
    const kvSave = vi.fn(async () => {})
    const updateSubAgent = vi.fn().mockResolvedValue(undefined)
    useSessionStore.setState({
      sessions: [
        {
          id: 'bot-sess-live-dedup',
          botId: 'bot-ld',
          title: 'Live Dedup',
          pinned: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      currentSessionId: 'bot-sess-live-dedup',
    })
    useMessageStore.getState().replaceSessionEntries('bot-sess-live-dedup', [
      {
        id: 'u-ld',
        sessionId: 'bot-sess-live-dedup',
        createdAt: 100,
        kind: 'user',
        content: [{ type: 'text', text: 'Go' }],
      },
      {
        id: 'a-ld',
        sessionId: 'bot-sess-live-dedup',
        createdAt: 101,
        kind: 'assistant',
        status: 'done',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Dispatched' }],
      },
    ])
    useSubAgentStore.setState({
      agents: [
        {
          id: 'sa-live-dedup',
          name: 'LiveDedupWorker',
          color: '#fff',
          icon: 'sparkle',
          parentSessionId: 'bot-sess-live-dedup',
          sessionId: 'sa-live-dedup',
          modelId: 'gpt-4',
          status: 'running',
          executionMode: 'async',
          triggerOrigin: 'user',
          createdAt: 102,
          updatedAt: 103,
        },
      ],
    })
    setHostBridge({
      SessionGet: vi.fn(async (sid: string) => {
        if (sid === 'sa-live-dedup') {
          // Simulate startup hydration delivering the exact turn callback to live parent store
          // WHILE scanUnfinishedTasks is awaiting child SessionGet!
          useMessageStore.getState().appendEntry({
            id: 'u-cb-delivered',
            sessionId: 'bot-sess-live-dedup',
            createdAt: 105,
            kind: 'user',
            subagentCallbackDeliveryIds: ['sa-turn:sa-live-dedup:a-sa-ld'],
            content: [{ type: 'text', text: 'Callback already delivered' }],
          })
          return {
            entries: [
              {
                id: 'u-sa-ld',
                sessionId: 'sa-live-dedup',
                createdAt: 102,
                kind: 'user',
                content: [{ type: 'text', text: 'Work' }],
              },
              {
                id: 'a-sa-ld',
                sessionId: 'sa-live-dedup',
                createdAt: 104,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Finished!' }],
              },
            ],
          }
        }
        return { entries: useMessageStore.getState().getEntries(sid) }
      }),
      KVStoreGet: vi.fn(async () => ({})),
      KVStoreSet: kvSet,
      KVStoreSave: kvSave,
      SessionUpdateSubAgent: updateSubAgent,
    } as any)

    await scanUnfinishedTasks()
    // MUST NOT write a duplicate callback to KVStore, and MUST cleanly heal the subagent to completed!
    expect(kvSet).not.toHaveBeenCalled()
    expect(useSubAgentStore.getState().agents.find((a) => a.id === 'sa-live-dedup')?.status).toBe(
      'completed',
    )
    expect(updateSubAgent).toHaveBeenCalledTimes(1)
  })
})
