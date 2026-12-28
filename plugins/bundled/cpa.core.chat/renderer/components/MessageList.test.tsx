import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { HostServicesProvider } from '@cpa/plugin-ui'
import type { DisplayMessage } from '../types.js'
import { MessageList } from './MessageList.js'

describe('MessageList floating inset', () => {
  it.each([[false, false], [false, true], [true, false], [true, true]])('compensates browser clamping (pinned=%s, early scroll=%s)', (pinned, earlyScroll) => {
    const callbacks = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe = (element: Element) => callbacks.set(element, this.callback)
      disconnect = vi.fn()
    })
    try {
      const { unmount } = render(<MessageList messages={[]} onApproveTool={() => {}} onRejectTool={() => {}} />)
      const spacer = screen.getByTestId('message-list-floating-inset')
      const scroller = screen.getByTestId('message-list-scroller')
      let height = 300
      let maxScroll = 1000
      let scrollTop = 0
      vi.spyOn(spacer, 'getBoundingClientRect').mockImplementation(() => ({ height } as DOMRect))
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => maxScroll + 200 })
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 200 })
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = Math.max(0, Math.min(maxScroll, value)) },
      })
      act(() => callbacks.get(spacer)!())
      scroller.scrollTop = pinned ? 1000 : 900
      fireEvent.scroll(scroller)
      height = 0
      maxScroll = 700
      scroller.scrollTop = scroller.scrollTop
      expect(scroller.scrollTop).toBe(700)
      // Browsers may emit a clamp-induced scroll event before ResizeObserver delivery.
      if (earlyScroll) fireEvent.scroll(scroller)
      act(() => callbacks.get(spacer)!())
      expect(scroller.scrollTop).toBe(pinned ? 700 : 600)
      fireEvent.scroll(scroller)
      height = 300
      maxScroll = 1000
      // A layout-induced event must not change the previously pinned state.
      fireEvent.scroll(scroller)
      act(() => callbacks.get(spacer)!())
      expect(scroller.scrollTop).toBe(pinned ? 1000 : 900)
      fireEvent.scroll(scroller)
      height = 0
      maxScroll = 700
      scroller.scrollTop = scroller.scrollTop
      // Also cover ResizeObserver delivery before the clamp scroll event.
      act(() => callbacks.get(spacer)!())
      expect(scroller.scrollTop).toBe(pinned ? 700 : 600)
      fireEvent.scroll(scroller)
      unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('observes a gap-free spacer and preserves pinned or unpinned scroll position', () => {
    const callbacks = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe = (element: Element) => callbacks.set(element, this.callback)
      disconnect = vi.fn()
    })
    try {
      const { unmount } = render(<MessageList messages={[]} onApproveTool={() => {}} onRejectTool={() => {}} />)
      const spacer = screen.getByTestId('message-list-floating-inset')
      const scroller = screen.getByTestId('message-list-scroller')
      expect(spacer).toHaveAttribute('aria-hidden', 'true')
      expect(spacer.style.height).toBe('var(--floating-cover-inset, 0px)')
      expect(spacer.parentElement).not.toHaveClass('gap-4')
      let height = 100
      vi.spyOn(spacer, 'getBoundingClientRect').mockImplementation(() => ({ height } as DOMRect))
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 200 })
      act(() => callbacks.get(spacer)!())
      expect(scroller.scrollTop).toBe(1000)
      scroller.scrollTop = 300
      fireEvent.scroll(scroller)
      height = 150
      act(() => callbacks.get(spacer)!())
      expect(scroller.scrollTop).toBe(350)
      height = 0
      act(() => callbacks.get(spacer)!())
      expect(scroller.scrollTop).toBe(200)
      unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('MessageList inline skill menu containment', () => {
    beforeEach(async () => {
        await i18n.changeLanguage('en')
    })

    it.each([false, true])('does not paint-contain user edit menus (compact=%s)', (compactActivity) => {
        const services = {
            skillUsage: {
                getAvailableSkills: () => skills,
            },
        }
        const skills = [{ name: 'gh-issue' }]
        const messages: DisplayMessage[] = [
            {
                kind: 'message', id: 'u1', sessionId: 's1', role: 'user',
                content: 'hello', parts: [{ type: 'text', text: 'hello' }], createdAt: 1000,
            },
            {
                kind: 'message', id: 'a1', sessionId: 's1', role: 'assistant',
                content: 'reply', parts: [{ type: 'text', text: 'reply' }], createdAt: 2000,
            },
        ]
        const { container } = render(
            <HostServicesProvider services={services as any}>
                <MessageList
                    compactActivity={compactActivity}
                    messages={messages}
                    onEditMessage={() => undefined}
                />
            </HostServicesProvider>,
        )
        fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
        const editor = screen.getByTestId('message-edit-input')
        editor.focus()
        editor.textContent = '$'
        const range = document.createRange()
        range.selectNodeContents(editor)
        range.collapse(false)
        window.getSelection()?.removeAllRanges()
        window.getSelection()?.addRange(range)
        fireEvent.input(editor)
        const menu = screen.getByTestId('message-edit-skill-menu')
        // jsdom cannot paint; guard every ancestor against reintroducing paint containment.
        for (let parent = menu.parentElement; parent; parent = parent.parentElement) {
            expect(parent).not.toHaveClass('[content-visibility:auto]')
        }
        // Assistant rows retain the rendering optimization.
        expect(container.querySelector('[class*="content-visibility:auto"]')).not.toBeNull()
    })
})

describe('MessageList compact thinking placeholder', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('shows the processed timer before the first visible assistant token', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: now,
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.queryByTestId('turn-thinking')).not.toBeInTheDocument()
    expect(screen.queryByText('Thinking')).not.toBeInTheDocument()
    expect(screen.getByTestId('turn-header')).toHaveTextContent('Processed 0s')
  })

  it('keeps the processed timer while a streaming assistant has no visible tokens', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: now,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'streaming',
        createdAt: now,
        parts: [{ type: 'thinking', thinking: 'planning' }],
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.queryByTestId('turn-thinking')).not.toBeInTheDocument()
    expect(screen.queryByText('Thinking')).not.toBeInTheDocument()
    expect(screen.getByTestId('turn-header')).toHaveTextContent('Processed 0s')
  })

  it('uses one turn header for every assistant stage in a request', () => {
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: 10,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: 'first',
        status: 'done',
        createdAt: 20,
        completedAt: 30,
        parts: [{ type: 'text', text: 'first' }],
      },
      {
        kind: 'message',
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        content: 'final',
        status: 'done',
        createdAt: 40,
        completedAt: 70_000,
        parts: [{ type: 'text', text: 'final' }],
      },
    ]

    render(
      <MessageList
        compactActivity
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.getAllByTestId('turn-header')).toHaveLength(1)
    expect(screen.getByTestId('turn-header')).toHaveTextContent('Completed 1m 9s')
    expect(screen.getByText('final')).toBeInTheDocument()
    expect(screen.queryByText('first')).not.toBeInTheDocument()
  })

  it('keeps the original processed timer while compacting', () => {
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: Date.now(),
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        isCompacting
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const header = screen.getByTestId('turn-header')
    const pending = screen.getByRole('status', { name: 'Compacting context' })
    expect(header).toHaveTextContent('Processed 0s')
    expect(pending).toHaveTextContent('Compacting context')
    expect(screen.queryByRole('separator', { name: 'Context compacted' })).not.toBeInTheDocument()
    expect(
      header.compareDocumentPosition(pending) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('shows the compacting divider in the completed-divider slot', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: now - 20_000,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: 'before',
        status: 'done',
        createdAt: now - 10_000,
        completedAt: now - 5_000,
        parts: [{ type: 'text', text: 'before' }],
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        isCompacting
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const header = screen.getByTestId('turn-header')
    const pending = screen.getByRole('status', { name: 'Compacting context' })
    expect(screen.getAllByTestId('turn-header')).toHaveLength(1)
    expect(header).toHaveTextContent('Processed')
    expect(screen.getByText('before')).toBeInTheDocument()
    expect(screen.queryByRole('separator', { name: 'Context compacted' })).not.toBeInTheDocument()
    expect(
      screen.getByText('before').compareDocumentPosition(pending) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it.each([false, true])('hides assistant actions above a pending compaction divider (compact=%s)', (compactActivity) => {
    render(
      <MessageList
        compactActivity={compactActivity}
        isRunActive
        isCompacting
        messages={[{
          kind: 'message', id: 'a1', sessionId: 's1', role: 'assistant',
          content: 'before', status: 'done', createdAt: 1000, completedAt: 2000,
        }]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.getByText('before')).toBeInTheDocument()
    expect(screen.getByTestId('compaction-progress')).toBeInTheDocument()
    expect(screen.queryByTestId('assistant-message-actions')).not.toBeInTheDocument()
  })

  it.each([false, true])('shows assistant actions only after a completed compaction divider (compact=%s)', (compactActivity) => {
    const messages: DisplayMessage[] = [
      {
        kind: 'message', id: 'a1', sessionId: 's1', role: 'assistant',
        content: 'before', status: 'done', createdAt: 1000, completedAt: 2000,
      },
      { kind: 'compaction', id: 'c1', sessionId: 's1', createdAt: 3000 },
    ]
    const props = { compactActivity, onApproveTool: vi.fn(), onRejectTool: vi.fn() }
    const { rerender } = render(<MessageList {...props} messages={messages} />)

    expect(screen.getByText('before')).toBeInTheDocument()
    expect(screen.getByTestId('compaction-divider')).toBeInTheDocument()
    expect(screen.queryByTestId('assistant-message-actions')).not.toBeInTheDocument()
    if (compactActivity) {
      fireEvent.click(screen.getByTestId('turn-header').querySelector('button')!)
      expect(screen.queryByTestId('assistant-message-actions')).not.toBeInTheDocument()
    }

    rerender(<MessageList {...props} messages={[...messages, {
      kind: 'message', id: 'a2', sessionId: 's1', role: 'assistant',
      content: 'after', status: 'done', createdAt: 4000, completedAt: 5000,
    }]} />)
    const actions = screen.getByTestId('assistant-message-actions')
    expect(screen.getByText('after').compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps the original turn timer above a compaction divider', () => {
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: 10_000,
      },
      {
        kind: 'compaction',
        id: 'c1',
        sessionId: 's1',
        createdAt: 20_000,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: 'result',
        status: 'done',
        createdAt: 25_000,
        completedAt: 40_000, // 40_000 - 10_000 = 30 seconds
        parts: [{ type: 'text', text: 'result' }],
      },
    ]

    render(
      <MessageList
        compactActivity
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const header = screen.getByTestId('turn-header')
    const divider = screen.getByRole('separator', { name: 'Context compacted' })
    expect(header).toHaveTextContent('Completed 30s')
    expect(screen.getAllByTestId('turn-header')).toHaveLength(1)
    expect(
      header.compareDocumentPosition(divider) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('does not start a second processed timer below compaction', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
        createdAt: now - 90_000,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: 'before',
        status: 'done',
        createdAt: now - 80_000,
        completedAt: now - 40_000,
        parts: [{ type: 'text', text: 'before' }],
      },
      {
        kind: 'compaction',
        id: 'c1',
        sessionId: 's1',
        createdAt: now - 30_000,
      },
      {
        kind: 'message',
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        content: 'after',
        status: 'streaming',
        createdAt: now - 10_000,
        parts: [{ type: 'text', text: 'after' }],
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const header = screen.getByTestId('turn-header')
    const divider = screen.getByRole('separator', { name: 'Context compacted' })
    expect(screen.getAllByTestId('turn-header')).toHaveLength(1)
    expect(header).toHaveTextContent('Processed')
    expect(header).toHaveTextContent('1m')
    expect(screen.getByText('before')).toBeInTheDocument()
    expect(screen.getByText('after')).toBeInTheDocument()
    expect(
      header.compareDocumentPosition(divider) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      divider.compareDocumentPosition(screen.getByText('after')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('aggregates tool messages into a single activity stack per stage and renders exactly one action bar in turns with compaction', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'fix issue',
        parts: [{ type: 'text', text: 'fix issue' }],
        createdAt: now - 50_000,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'done',
        createdAt: now - 45_000,
        parts: [
          {
            type: 'tool_call',
            id: 'tc1',
            name: 'read',
            args: { path: 'file1.go' },
            status: 'done',
            result: 'package main',
          },
        ],
      },
      {
        kind: 'message',
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'done',
        createdAt: now - 40_000,
        parts: [
          {
            type: 'tool_call',
            id: 'tc2',
            name: 'edit',
            args: { path: 'file1.go' },
            status: 'done',
            result: 'ok',
          },
        ],
      },
      {
        kind: 'compaction',
        id: 'c1',
        sessionId: 's1',
        createdAt: now - 30_000,
      },
      {
        kind: 'message',
        id: 'a3',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'done',
        createdAt: now - 20_000,
        parts: [
          {
            type: 'tool_call',
            id: 'tc3',
            name: 'bash',
            args: { command: 'go test' },
            status: 'done',
            result: 'PASS',
          },
        ],
      },
      {
        kind: 'message',
        id: 'a4',
        sessionId: 's1',
        role: 'assistant',
        content: 'All tests pass!',
        status: 'done',
        createdAt: now - 10_000,
        completedAt: now,
        parts: [{ type: 'text', text: 'All tests pass!' }],
      },
    ]

    render(
      <MessageList
        compactActivity
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    // 1. Exactly one turn header
    expect(screen.getAllByTestId('turn-header')).toHaveLength(1)

    // 2. In collapsed mode, only 1 action bar at the bottom
    expect(screen.getAllByTestId('assistant-message-actions')).toHaveLength(1)

    // Click turn-header toggle to expand history
    const toggleButton = screen.getByTestId('turn-header').querySelector('button')!
    expect(toggleButton).toBeTruthy()
    fireEvent.click(toggleButton)

    // 3. When expanded, exactly one action bar at the bottom, NOT one per message!
    expect(screen.getAllByTestId('assistant-message-actions')).toHaveLength(1)

    // 4. Consecutive tools in stage 1 (a1, a2) are aggregated into 1 ToolActivityStack,
    //    and stage 2 has 1 ToolActivityStack for tc3. Total = 2 (one before compaction, one after).
    expect(screen.getAllByTestId('tool-activity')).toHaveLength(2)

    // 5. Compaction divider is rendered
    expect(screen.getByRole('separator', { name: 'Context compacted' })).toBeInTheDocument()
  })

  it('shares one overlay scan across compacted history, live tools and streaming updates', () => {
    const ownKeys = vi.fn(Reflect.ownKeys)
    const overlays = new Proxy({
      legacy: { toolCallId: 'review|old', status: 'awaiting_approval' as const },
    }, { ownKeys })
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        role: 'assistant',
        sessionId: 's',
        id: 'before',
        createdAt: 1,
        content: '',
        status: 'done',
        parts: Array.from({ length: 32 }, (_, i) => ({
          type: 'tool_call' as const,
          id: 'history-' + i,
          name: 'read',
          args: {},
          status: 'done' as const,
        })),
      },
      { kind: 'compaction', id: 'cut', sessionId: 's', createdAt: 2 },
      {
        kind: 'message',
        role: 'assistant',
        sessionId: 's',
        id: 'after',
        createdAt: 3,
        content: '',
        status: 'streaming',
        parts: [{ type: 'tool_call', id: 'review|new', name: 'bash', args: {}, status: 'running' }],
      },
    ]
    const onApproveTool = vi.fn()
    const props = {
      compactActivity: true,
      isRunActive: true,
      messages,
      onApproveTool,
      onRejectTool: vi.fn(),
    }
    const { rerender } = render(<MessageList {...props} toolOverlays={overlays} />)
    expect(screen.getAllByTestId('tool-activity')).toHaveLength(2)
    fireEvent.click(screen.getByTestId('tool-activity-expand'))
    rerender(<MessageList {...props} messages={[...messages]} toolOverlays={overlays} />)
    fireEvent.click(screen.getByRole('button', { name: /Approve/i }))
    expect(onApproveTool).toHaveBeenCalledWith('review|new')
    expect(ownKeys).toHaveBeenCalledTimes(1)

    rerender(
      <MessageList {...props} toolOverlays={{ legacy: { toolCallId: 'review', status: 'done' } }} />,
    )
    expect(screen.queryByRole('button', { name: /Approve/i })).not.toBeInTheDocument()
  })

  it('does not shimmer completed tools before compaction even when the turn is actively streaming', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'fix bug',
        parts: [{ type: 'text', text: 'fix bug' }],
        createdAt: now - 30_000,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'done',
        createdAt: now - 20_000,
        parts: [
          {
            type: 'tool_call',
            id: 'call_1788754918705408000_966|fc_call_1788754918705408000_966',
            name: 'read',
            args: { path: 'file1.ts' },
            status: 'done',
            result: 'const x = 1',
          },
        ],
      },
      {
        kind: 'compaction',
        id: 'c1',
        sessionId: 's1',
        createdAt: now - 10_000,
      },
      {
        kind: 'message',
        id: 'a2',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'streaming',
        createdAt: now - 5_000,
        parts: [
          {
            type: 'tool_call',
            id: 'tc-active',
            name: 'bash',
            args: { command: 'pnpm test' },
            status: 'running',
          },
        ],
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    // Two tool activity stacks: one before compaction, one after
    const toolActivities = screen.getAllByTestId('tool-activity')
    expect(toolActivities).toHaveLength(2)

    const latestLabels = screen.getAllByTestId('tool-activity-latest')
    expect(latestLabels).toHaveLength(2)

    // The tool before compaction is completed and cut by compaction -> must NOT shimmer
    expect(latestLabels[0]?.className).not.toContain('animate-text-shimmer')

    // The active tool after compaction is currently running -> SHOULD shimmer
    expect(latestLabels[1]?.className).toContain('animate-text-shimmer')
  })

  it('does not shimmer completed tools when currently compacting (isCompacting=true)', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'fix bug',
        parts: [{ type: 'text', text: 'fix bug' }],
        createdAt: now - 20_000,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'done',
        createdAt: now - 10_000,
        parts: [
          {
            type: 'tool_call',
            id: 'call_finished',
            name: 'edit',
            args: { path: 'file1.ts' },
            status: 'done',
            result: 'ok',
          },
        ],
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        isCompacting
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    // The completed tool before compaction divider must NOT shimmer
    const latestLabel = screen.getByTestId('tool-activity-latest')
    expect(latestLabel.className).not.toContain('animate-text-shimmer')
  })
})

describe('MessageList stick-to-bottom', () => {
  function userMessage(id: string, text: string): DisplayMessage {
    return {
      kind: 'message',
      id,
      sessionId: 's1',
      role: 'user',
      content: text,
      parts: [{ type: 'text', text }],
      createdAt: 1,
    }
  }

  function mockScroller(
    element: HTMLElement,
    metrics: { scrollHeight: number; clientHeight: number },
  ) {
    Object.defineProperty(element, 'scrollHeight', {
      configurable: true,
      get: () => metrics.scrollHeight,
    })
    Object.defineProperty(element, 'clientHeight', {
      configurable: true,
      get: () => metrics.clientHeight,
    })
  }

  function assistantMessage(id: string, text: string): DisplayMessage {
    return {
      kind: 'message',
      id,
      sessionId: 's1',
      role: 'assistant',
      content: text,
      status: 'streaming',
      parts: [{ type: 'text', text }],
      createdAt: 2,
    }
  }

  it('does not follow streaming assistant content after the user scrolls away from the bottom', () => {
    const metrics = { scrollHeight: 800, clientHeight: 200 }
    const { rerender } = render(
      <MessageList
        sessionKey="s1"
        messages={[userMessage('u1', 'one')]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )
    const scroller = screen.getByTestId('message-list-scroller')
    mockScroller(scroller, metrics)
    scroller.scrollTop = 600
    fireEvent.scroll(scroller)

    scroller.scrollTop = 20
    fireEvent.scroll(scroller)

    rerender(
      <MessageList
        sessionKey="s1"
        messages={[userMessage('u1', 'one'), assistantMessage('a1', 'streaming response')]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(scroller.scrollTop).toBe(20)
  })

  it('jumps to bottom when user sends a new message even if scrolled away from bottom', () => {
    const metrics = { scrollHeight: 800, clientHeight: 200 }
    const { rerender } = render(
      <MessageList
        sessionKey="s1"
        messages={[userMessage('u1', 'one')]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )
    const scroller = screen.getByTestId('message-list-scroller')
    mockScroller(scroller, metrics)
    scroller.scrollTop = 600
    fireEvent.scroll(scroller)

    scroller.scrollTop = 20
    fireEvent.scroll(scroller)

    rerender(
      <MessageList
        sessionKey="s1"
        messages={[userMessage('u1', 'one'), userMessage('u2', 'two')]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(scroller.scrollTop).toBe(800)
  })

  it('resumes following after the user returns to the bottom', () => {
    const metrics = { scrollHeight: 800, clientHeight: 200 }
    const { rerender } = render(
      <MessageList
        sessionKey="s1"
        messages={[userMessage('u1', 'one')]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )
    const scroller = screen.getByTestId('message-list-scroller')
    mockScroller(scroller, metrics)
    scroller.scrollTop = 20
    fireEvent.scroll(scroller)

    scroller.scrollTop = 760
    fireEvent.scroll(scroller)

    rerender(
      <MessageList
        sessionKey="s1"
        messages={[userMessage('u1', 'one'), userMessage('u2', 'two')]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(scroller.scrollTop).toBe(800)
  })

  it('resets the turn timer from zero when an edited user message is resent', () => {
    const resentAt = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'edited prompt',
        parts: [{ type: 'text', text: 'edited prompt' }],
        createdAt: resentAt,
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const header = screen.getByTestId('turn-header')
    expect(header).toHaveTextContent('Processed 0s')
  })

  it('forwards retry action to onRetryMessage in compact mode', () => {
    const onRetryMock = vi.fn()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: 'do something',
        parts: [{ type: 'text', text: 'do something' }],
        createdAt: 10,
      },
      {
        kind: 'message',
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'error',
        errorMessage: 'Network connection failed',
        createdAt: 20,
      },
    ]

    render(
      <MessageList
        compactActivity
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
        onRetryMessage={onRetryMock}
      />,
    )

    expect(screen.getByText('Network connection failed')).toBeInTheDocument()
    const retryButton = screen.getByRole('button', { name: /Retry/i })
    fireEvent.click(retryButton)
    expect(onRetryMock).toHaveBeenCalledWith('a1')
  })

  it('windows older turns when turns count exceeds threshold and expands on button click', () => {
    const messages: DisplayMessage[] = Array.from({ length: 6 }, (_, i) => ({
      kind: 'message',
      id: `u${i + 1}`,
      sessionId: 's1',
      role: 'user',
      content: `User turn ${i + 1}`,
      parts: [{ type: 'text', text: `User turn ${i + 1}` }],
      createdAt: 1000 + i * 10,
    }))

    render(
      <MessageList
        compactActivity
        messages={messages}
        maxInitialTurns={3}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const expandButton = screen.getByTestId('load-earlier-turns-button')
    expect(expandButton).toBeInTheDocument()
    expect(expandButton).toHaveTextContent('3')

    expect(screen.queryByText('User turn 1')).not.toBeInTheDocument()
    expect(screen.queryByText('User turn 2')).not.toBeInTheDocument()
    expect(screen.queryByText('User turn 3')).not.toBeInTheDocument()
    expect(screen.getByText('User turn 4')).toBeInTheDocument()
    expect(screen.getByText('User turn 5')).toBeInTheDocument()
    expect(screen.getByText('User turn 6')).toBeInTheDocument()

    fireEvent.click(expandButton)

    expect(screen.queryByTestId('load-earlier-turns-button')).not.toBeInTheDocument()
    expect(screen.getByText('User turn 1')).toBeInTheDocument()
    expect(screen.getByText('User turn 2')).toBeInTheDocument()
    expect(screen.getByText('User turn 3')).toBeInTheDocument()
    expect(screen.getByText('User turn 4')).toBeInTheDocument()
    expect(screen.getByText('User turn 5')).toBeInTheDocument()
    expect(screen.getByText('User turn 6')).toBeInTheDocument()
  })

  it('keeps prior assistant turn live and does not render pending-assistant-turn when user message has pendingStatus', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u0',
        sessionId: 's1',
        role: 'user',
        content: 'first request',
        parts: [{ type: 'text', text: 'first request' }],
        createdAt: now - 5000,
      },
      {
        kind: 'message',
        id: 'a0',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        status: 'done', // LLM request finished, tool executing
        createdAt: now - 4000,
        parts: [
          {
            type: 'tool_call',
            id: 'call_bash',
            name: 'bash',
            args: { command: 'sleep 5' },
            status: 'running',
          },
        ],
      },
      {
        kind: 'message',
        id: 'u-steer',
        sessionId: 's1',
        role: 'user',
        content: 'steer message while tool running',
        pendingStatus: 'steer',
        parts: [{ type: 'text', text: 'steer message while tool running' }],
        createdAt: now - 1000,
      },
    ]

    render(
      <MessageList
        compactActivity
        isRunActive
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    // Exactly one TurnHeader should be rendered (for the active assistant turn a0), not two!
    const turnHeaders = screen.getAllByTestId('turn-header')
    expect(turnHeaders).toHaveLength(1)

    // The active assistant turn must NOT show completed text
    expect(turnHeaders[0]).not.toHaveTextContent('Completed')

    // Actions toolbar must NOT appear prematurely while prior turn is still running
    expect(screen.queryByTestId('assistant-message-actions')).not.toBeInTheDocument()
  })

  it('preserves pre-compaction standalone plugin cards in collapsed completed turns', () => {
    const now = Date.now()
    const StandaloneCard = ({ part }: { part: any }) => (
      <div data-testid="pre-compaction-standalone-card">{part.args?.message}</div>
    )
    const services = {
      rendererContributions: {
        getChatRenderers: () => [
          {
            id: 'bot-notify-card',
            target: 'part',
            priority: 40,
            groupKey: 'standalone',
            matches: (part: any) =>
              part?.type === 'tool_call' && part?.name === 'bot_notify_user',
            component: StandaloneCard,
          },
        ],
        subscribeChatRenderers: () => () => {},
      },
    }
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u-comp-1',
        sessionId: 's-comp',
        role: 'user',
        content: 'Run check',
        parts: [{ type: 'text', text: 'Run check' }],
        createdAt: now - 30_000,
      },
      {
        kind: 'message',
        id: 'a-pre-comp',
        sessionId: 's-comp',
        role: 'assistant',
        content: '',
        status: 'done',
        createdAt: now - 25_000,
        completedAt: now - 20_000,
        parts: [
          {
            type: 'tool_call',
            id: 'tc-notify-pre',
            name: 'bot_notify_user',
            args: { message: 'Important pre-compaction alert' },
            status: 'done',
          },
        ],
      },
      {
        kind: 'compaction',
        id: 'comp-divider-1',
        sessionId: 's-comp',
        summary: 'Compacted earlier history',
        createdAt: now - 15_000,
      },
      {
        kind: 'message',
        id: 'a-post-comp',
        sessionId: 's-comp',
        role: 'assistant',
        content: 'Final post-compaction summary',
        status: 'done',
        createdAt: now - 10_000,
        completedAt: now - 5_000,
        parts: [{ type: 'text', text: 'Final post-compaction summary' }],
      },
    ]

    render(
      <HostServicesProvider services={services as any}>
        <MessageList
          compactActivity
          messages={messages}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />
      </HostServicesProvider>,
    )

    expect(screen.getByTestId('pre-compaction-standalone-card')).toHaveTextContent(
      'Important pre-compaction alert',
    )
    expect(screen.getByText('Final post-compaction summary')).toBeInTheDocument()
  })

  it('wraps compacted Bot turns in a single left-aligned bubble without nested bubbles or assistant actions', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u-bot-1',
        sessionId: 'bot-sess-comp',
        role: 'user',
        content: 'Analyze logs',
        parts: [{ type: 'text', text: 'Analyze logs' }],
        createdAt: now - 30_000,
      },
      {
        kind: 'message',
        id: 'a-bot-pre',
        sessionId: 'bot-sess-comp',
        role: 'assistant',
        content: 'Checking logs',
        status: 'done',
        createdAt: now - 25_000,
        completedAt: now - 20_000,
        parts: [{ type: 'text', text: 'Checking logs' }],
      },
      {
        kind: 'compaction',
        id: 'comp-bot-1',
        sessionId: 'bot-sess-comp',
        createdAt: now - 15_000,
      },
      {
        kind: 'message',
        id: 'a-bot-post',
        sessionId: 'bot-sess-comp',
        role: 'assistant',
        content: 'Logs analyzed cleanly.',
        status: 'done',
        createdAt: now - 10_000,
        completedAt: now - 5_000,
        parts: [{ type: 'text', text: 'Logs analyzed cleanly.' }],
      },
    ]

    render(
      <MessageList
        compactActivity
        isBotSession
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const botBubbles = screen.getAllByTestId('bot-message-bubble')
    expect(botBubbles).toHaveLength(1)
    expect(botBubbles[0]).toHaveTextContent('Logs analyzed cleanly.')
    expect(screen.queryByTestId('assistant-message-actions')).not.toBeInTheDocument()
  })

  it('hides compaction dividers and pending compaction progress in non-compact Bot sessions while keeping buildStatus inside bot-message-bubble', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'compaction',
        id: 'comp-nc-1',
        sessionId: 'bot-sess-nc',
        createdAt: now - 10_000,
      },
    ]

    render(
      <MessageList
        compactActivity={false}
        isBotSession
        isCompacting
        isBuildingSystemPrompt
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.queryByTestId('compaction-divider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('compaction-progress')).not.toBeInTheDocument()
    const botBubbles = screen.getAllByTestId('bot-message-bubble')
    expect(botBubbles).toHaveLength(1)
    expect(botBubbles[0]).toContainElement(screen.getByTestId('system-prompt-build-status'))
  })

  it('renders three-dot background processing indicator after sending a message in a Bot session and hides top TurnHeader while streaming', () => {
    const now = Date.now()
    const userOnlyMessages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u-bot-send-1',
        sessionId: 'bot-sess-live',
        role: 'user',
        content: 'Check deployment',
        parts: [{ type: 'text', text: 'Check deployment' }],
        createdAt: now - 1000,
      },
    ]

    const { rerender } = render(
      <MessageList
        compactActivity
        isBotSession
        isRunActive
        messages={userOnlyMessages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const pendingBubble = screen.getByTestId('bot-message-bubble')
    expect(pendingBubble).toContainElement(screen.getByTestId('bot-processing-indicator'))
    expect(screen.getAllByTestId('bot-processing-dot')).toHaveLength(3)
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()

    // Once visible streaming output arrives, hide both the top TurnHeader and the pending dots
    rerender(
      <MessageList
        compactActivity
        isBotSession
        isRunActive
        messages={[
          ...userOnlyMessages,
          {
            kind: 'message',
            id: 'a-bot-live-1',
            sessionId: 'bot-sess-live',
            role: 'assistant',
            status: 'streaming',
            content: 'Inspecting pods...',
            parts: [{ type: 'text', text: 'Inspecting pods...' }],
            createdAt: now - 500,
          },
        ]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const streamingBubble = screen.getByTestId('bot-message-bubble')
    expect(streamingBubble).toHaveTextContent('Inspecting pods...')
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
    expect(screen.queryByTestId('bot-processing-indicator')).not.toBeInTheDocument()
  })

  it('hides TurnHeader in both streaming and completed compacted Bot turns', () => {
    const now = Date.now()
    const baseMessages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u-bot-comp-live',
        sessionId: 'bot-sess-comp-live',
        role: 'user',
        content: 'Summarize logs',
        parts: [{ type: 'text', text: 'Summarize logs' }],
        createdAt: now - 20_000,
      },
      {
        kind: 'message',
        id: 'a-bot-comp-pre',
        sessionId: 'bot-sess-comp-live',
        role: 'assistant',
        status: 'done',
        content: 'Scanning logs',
        parts: [{ type: 'text', text: 'Scanning logs' }],
        createdAt: now - 15_000,
        completedAt: now - 12_000,
      },
      {
        kind: 'compaction',
        id: 'comp-bot-live-1',
        sessionId: 'bot-sess-comp-live',
        createdAt: now - 10_000,
      },
    ]

    const { rerender } = render(
      <MessageList
        compactActivity
        isBotSession
        isRunActive
        messages={baseMessages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const liveBubble = screen.getByTestId('bot-message-bubble')
    expect(liveBubble).toHaveTextContent('Scanning logs')
    expect(screen.queryByTestId('compaction-divider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('compaction-progress')).not.toBeInTheDocument()
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()

    rerender(
      <MessageList
        compactActivity
        isBotSession
        isRunActive={false}
        messages={[
          ...baseMessages,
          {
            kind: 'message',
            id: 'a-bot-comp-post',
            sessionId: 'bot-sess-comp-live',
            role: 'assistant',
            status: 'done',
            content: 'Summary complete.',
            parts: [{ type: 'text', text: 'Summary complete.' }],
            createdAt: now - 8_000,
            completedAt: now - 2_000,
          },
        ]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const doneBubble = screen.getByTestId('bot-message-bubble')
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
    expect(doneBubble).toHaveTextContent('Summary complete.')
    expect(screen.queryByTestId('bot-processing-indicator')).not.toBeInTheDocument()
  })

  it('scrolls to the top of unread Bot replies and flashes the theme accent border until timeout', () => {
    vi.useFakeTimers()
    try {
      const now = Date.now()
      const messages: DisplayMessage[] = [
        {
          kind: 'message',
          id: 'u-old',
          sessionId: 'bot-unread-scroll',
          role: 'user',
          content: 'Status?',
          parts: [{ type: 'text', text: 'Status?' }],
          createdAt: now - 30_000,
        },
        {
          kind: 'message',
          id: 'a-old',
          sessionId: 'bot-unread-scroll',
          role: 'assistant',
          status: 'done',
          content: 'Old reply',
          parts: [{ type: 'text', text: 'Old reply' }],
          createdAt: now - 25_000,
          completedAt: now - 20_000,
        },
        {
          kind: 'message',
          id: 'a-new-1',
          sessionId: 'bot-unread-scroll',
          role: 'assistant',
          status: 'done',
          content: 'First unread reply with long report',
          parts: [{ type: 'text', text: 'First unread reply with long report' }],
          createdAt: now - 10_000,
          completedAt: now - 8_000,
          turnBoundaryId: 'turn-new-1',
        } as any,
        {
          kind: 'message',
          id: 'a-new-2',
          sessionId: 'bot-unread-scroll',
          role: 'assistant',
          status: 'done',
          content: 'Second unread reply',
          parts: [{ type: 'text', text: 'Second unread reply' }],
          createdAt: now - 5_000,
          completedAt: now - 2_000,
          turnBoundaryId: 'turn-new-2',
        } as any,
      ]

      const onConsumeUnreadReveal = vi.fn()
      const { rerender } = render(
        <MessageList
          sessionKey="bot-unread-scroll"
          compactActivity
          isBotSession
          isSessionReady={false}
          unreadRevealRequest={{ nonce: 7, afterMessageId: 'a-old' }}
          onConsumeUnreadReveal={onConsumeUnreadReveal}
          messages={messages}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />,
      )

      // While session entries are still hydrating, reveal must wait
      expect(onConsumeUnreadReveal).not.toHaveBeenCalled()

      const scroller = screen.getByTestId('message-list-scroller')
      let scrollTop = 0
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2400 })
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.max(0, Math.min(1800, value))
        },
      })
      scroller.getBoundingClientRect = () =>
        ({ top: 100, bottom: 700, left: 0, right: 800, width: 800, height: 600, x: 0, y: 100, toJSON: () => ({}) })

      const bubbles = screen.getAllByTestId('bot-message-bubble')
      expect(bubbles).toHaveLength(3)
      // Position the first unread reply at 900px below scroller top (so its full top needs scrolling to 900 - 16 = 884)
      bubbles[1].getBoundingClientRect = () =>
        ({ top: 1000 - scrollTop, bottom: 1900 - scrollTop, left: 0, right: 600, width: 600, height: 900, x: 0, y: 1000 - scrollTop, toJSON: () => ({}) })

      rerender(
        <MessageList
          sessionKey="bot-unread-scroll"
          compactActivity
          isBotSession
          isSessionReady
          unreadRevealRequest={{ nonce: 7, afterMessageId: 'a-old' }}
          onConsumeUnreadReveal={onConsumeUnreadReveal}
          messages={messages}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />,
      )

      expect(onConsumeUnreadReveal).toHaveBeenCalledWith(7)
      // Scrolled to show top of first unread reply (900 - 16 = 884), not bottom (1800)
      expect(scroller.scrollTop).toBe(884)

      // Simulate consuming the request in parent state; scroll position must remain at top of unread reply
      rerender(
        <MessageList
          sessionKey="bot-unread-scroll"
          compactActivity
          isBotSession
          isSessionReady
          unreadRevealRequest={undefined}
          onConsumeUnreadReveal={onConsumeUnreadReveal}
          messages={messages}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />,
      )
      expect(scroller.scrollTop).toBe(884)

      const updatedBubbles = screen.getAllByTestId('bot-message-bubble')
      // Only the oldest unread new reply flashes with theme accent animation; older read and later unread replies do not
      expect(updatedBubbles[0]).not.toHaveClass('animate-bot-unread-flash')
      expect(updatedBubbles[1]).toHaveClass('animate-bot-unread-flash')
      expect(updatedBubbles[1]).toHaveAttribute('data-unread-highlight', 'true')
      expect(updatedBubbles[2]).not.toHaveClass('animate-bot-unread-flash')
      expect(updatedBubbles[2]).not.toHaveAttribute('data-unread-highlight')

      // Flash clears after animation duration
      act(() => {
        vi.advanceTimersByTime(1900)
      })
      const settledBubbles = screen.getAllByTestId('bot-message-bubble')
      expect(settledBubbles[1]).not.toHaveClass('animate-bot-unread-flash')
      expect(settledBubbles[2]).not.toHaveClass('animate-bot-unread-flash')
    } finally {
      vi.useRealTimers()
    }
  })

  it('falls back to revealing and flashing the latest visible Bot reply when no prior baseline exists', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'a-first',
        sessionId: 'bot-unread-fallback',
        role: 'assistant',
        status: 'done',
        content: 'Earlier message',
        parts: [{ type: 'text', text: 'Earlier message' }],
        createdAt: now - 20_000,
        completedAt: now - 18_000,
        turnBoundaryId: 'turn-1',
      } as any,
      {
        kind: 'message',
        id: 'a-latest',
        sessionId: 'bot-unread-fallback',
        role: 'assistant',
        status: 'done',
        content: 'Latest persisted unread reply',
        parts: [{ type: 'text', text: 'Latest persisted unread reply' }],
        createdAt: now - 5_000,
        completedAt: now - 2_000,
        turnBoundaryId: 'turn-2',
      } as any,
    ]

    const onConsumeUnreadReveal = vi.fn()
    render(
      <MessageList
        sessionKey="bot-unread-fallback"
        compactActivity
        isBotSession
        isSessionReady
        unreadRevealRequest={{ nonce: 3 }}
        onConsumeUnreadReveal={onConsumeUnreadReveal}
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(onConsumeUnreadReveal).toHaveBeenCalledWith(3)
    const bubbles = screen.getAllByTestId('bot-message-bubble')
    expect(bubbles[0]).not.toHaveClass('animate-bot-unread-flash')
    expect(bubbles[1]).toHaveClass('animate-bot-unread-flash')
  })

  it('keeps three-dot processing indicator while Bot executes tools without body text, then displays only body text without tools through completion', () => {
    const now = Date.now()
    const userMsg: DisplayMessage = {
      kind: 'message',
      id: 'u-bot-tools-flow',
      sessionId: 'bot-sess-flow',
      role: 'user',
      content: 'Check service health',
      parts: [{ type: 'text', text: 'Check service health' }],
      createdAt: now - 5000,
    }

    // Step 1: Bot is executing tool calls across assistant steps without emitting any body text yet
    const toolStepMsg: DisplayMessage = {
      kind: 'message',
      id: 'a-bot-step-1',
      sessionId: 'bot-sess-flow',
      role: 'assistant',
      status: 'done',
      content: '',
      createdAt: now - 4000,
      parts: [
        { type: 'thinking', thinking: 'Running checks' },
        {
          type: 'tool_call',
          id: 'tc-health-bash',
          name: 'bash',
          args: { command: 'curl -s localhost/health' },
          status: 'running',
        },
      ],
    }

    const { rerender } = render(
      <MessageList
        compactActivity
        isBotSession
        isRunActive
        messages={[userMsg, toolStepMsg]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    let bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toContainElement(screen.getByTestId('bot-processing-indicator'))
    expect(screen.getAllByTestId('bot-processing-dot')).toHaveLength(3)
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
    expect(bubble).not.toHaveTextContent('curl')

    // Step 2: Body text streams in while another tool call runs in a trailing step
    const bodyStepMsg: DisplayMessage = {
      kind: 'message',
      id: 'a-bot-step-2',
      sessionId: 'bot-sess-flow',
      role: 'assistant',
      status: 'done',
      content: 'All services are healthy.',
      createdAt: now - 2500,
      parts: [{ type: 'text', text: 'All services are healthy.' }],
    }
    const trailingTimerMsg: DisplayMessage = {
      kind: 'message',
      id: 'a-bot-step-3',
      sessionId: 'bot-sess-flow',
      role: 'assistant',
      status: 'streaming',
      content: '',
      createdAt: now - 1000,
      parts: [
        {
          type: 'tool_call',
          id: 'tc-timer-end',
          name: 'bot_set_timer',
          args: { delay_seconds: 300 },
          status: 'running',
        },
      ],
    }

    rerender(
      <MessageList
        compactActivity
        isBotSession
        isRunActive
        messages={[userMsg, toolStepMsg, bodyStepMsg, trailingTimerMsg]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toHaveTextContent('All services are healthy.')
    expect(screen.queryByTestId('bot-processing-indicator')).not.toBeInTheDocument()
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
    expect(bubble).not.toHaveTextContent('curl')
    expect(bubble).not.toHaveTextContent('bot_set_timer')

    // Step 3: Turn finishes with the last assistant message being tool-only; body text must remain visible
    rerender(
      <MessageList
        compactActivity
        isBotSession
        isRunActive={false}
        messages={[
          userMsg,
          toolStepMsg,
          bodyStepMsg,
          { ...trailingTimerMsg, status: 'done', completedAt: now - 500 },
        ]}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toHaveTextContent('All services are healthy.')
    expect(screen.queryByTestId('bot-processing-indicator')).not.toBeInTheDocument()
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
  })

  it('keeps three-dot processing indicator in compacted Bot turns when post-compaction streaming only has tool calls', () => {
    const now = Date.now()
    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u-bot-comp-tools',
        sessionId: 'bot-sess-comp-tools',
        role: 'user',
        content: 'Inspect logs',
        parts: [{ type: 'text', text: 'Inspect logs' }],
        createdAt: now - 20_000,
      },
      {
        kind: 'message',
        id: 'a-bot-comp-pre-tools',
        sessionId: 'bot-sess-comp-tools',
        role: 'assistant',
        status: 'done',
        content: '',
        parts: [
          {
            type: 'tool_call',
            id: 'tc-pre-read',
            name: 'read',
            args: { path: '/var/log/pre.log' },
            status: 'done',
          },
        ],
        createdAt: now - 15_000,
      },
      {
        kind: 'compaction',
        id: 'comp-bot-tools-1',
        sessionId: 'bot-sess-comp-tools',
        createdAt: now - 10_000,
      },
      {
        kind: 'message',
        id: 'a-bot-comp-post-tools',
        sessionId: 'bot-sess-comp-tools',
        role: 'assistant',
        status: 'streaming',
        content: '',
        parts: [
          {
            type: 'tool_call',
            id: 'tc-post-bash',
            name: 'bash',
            args: { command: 'tail -n 20 /var/log/post.log' },
            status: 'running',
          },
        ],
        createdAt: now - 5_000,
      },
    ]

    render(
      <MessageList
        compactActivity
        isBotSession
        isRunActive
        isCompacting
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const bubble = screen.getByTestId('bot-message-bubble')
    expect(screen.queryByTestId('compaction-divider')).not.toBeInTheDocument()
    expect(screen.queryByTestId('compaction-progress')).not.toBeInTheDocument()
    expect(bubble).toContainElement(screen.getByTestId('bot-processing-indicator'))
    expect(screen.getAllByTestId('bot-processing-dot')).toHaveLength(3)
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
    expect(bubble).not.toHaveTextContent('pre.log')
    expect(bubble).not.toHaveTextContent('post.log')
    expect(screen.queryByTestId('bot-message-timestamp')).not.toBeInTheDocument()
  })

  it('renders exact hover timestamps for both user and Bot bubbles across regular and compacted Bot turns', () => {
    const userSentAt = new Date(2026, 11, 9, 23, 1, 5).getTime()
    const botPreCreatedAt = new Date(2026, 11, 9, 23, 1, 40).getTime()
    const botCompactedAt = new Date(2026, 11, 9, 23, 2, 0).getTime()
    const botFinalCompletedAt = new Date(2026, 11, 9, 23, 2, 23).getTime()

    const messages: DisplayMessage[] = [
      {
        kind: 'message',
        id: 'u-bot-ts-list',
        sessionId: 'bot-sess-ts-list',
        role: 'user',
        content: 'Summarize cluster status',
        parts: [{ type: 'text', text: 'Summarize cluster status' }],
        createdAt: userSentAt,
      },
      {
        kind: 'message',
        id: 'a-bot-ts-pre',
        sessionId: 'bot-sess-ts-list',
        role: 'assistant',
        status: 'done',
        content: '',
        parts: [
          {
            type: 'tool_call',
            id: 'tc-check-1',
            name: 'bash',
            args: { command: 'uptime' },
            status: 'done',
            result: 'up 10 days',
          },
        ],
        createdAt: botPreCreatedAt,
        completedAt: botPreCreatedAt + 2_000,
      },
      {
        kind: 'compaction',
        id: 'comp-bot-ts-1',
        sessionId: 'bot-sess-ts-list',
        createdAt: botCompactedAt,
      },
      {
        kind: 'message',
        id: 'a-bot-ts-post',
        sessionId: 'bot-sess-ts-list',
        role: 'assistant',
        status: 'done',
        content: 'Cluster is healthy.',
        parts: [{ type: 'text', text: 'Cluster is healthy.' }],
        createdAt: botFinalCompletedAt - 3_000,
        completedAt: botFinalCompletedAt,
      },
    ]

    render(
      <MessageList
        compactActivity
        isBotSession
        messages={messages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.queryByTestId('compaction-divider')).not.toBeInTheDocument()
    expect(screen.getByTestId('user-message-timestamp')).toHaveTextContent('2026-12-09 23:01:05')
    expect(screen.getByTestId('bot-message-timestamp')).toHaveTextContent('2026-12-09 23:02:23')
  })
})
