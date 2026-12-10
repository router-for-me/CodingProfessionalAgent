import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import i18n from '@/i18n'
import { HostServicesProvider, SkillDraftEditor, readSkillDraftParts, SKILL_DRAFT_CLIPBOARD_MIME } from '@cpa/plugin-ui'
import type { DisplayChatMessage } from '../types.js'
import {
  AssistantMessageRenderer,
  AssistantText,
  formatExactDateTime,
  MessageItem,
  UserMessageRenderer,
} from './MessageItem.js'

function setContentEditableValue(element: HTMLElement, value: string) {
    element.focus()
    element.textContent = value
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(element)
    range.collapse(false)
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.input(element)
}

describe('MessageItem user actions', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  const message: DisplayChatMessage = {
    kind: 'message',
    id: 'u1',
    sessionId: 's1',
    role: 'user',
    content: 'Original content',
    parts: [{ type: 'text', text: 'Original content' }],
    createdAt: 1000,
  }

  it('copies user text to clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    render(
      <MessageItem
        message={message}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
        onEditMessage={() => undefined}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Copy/i }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Original content'))
  })

  it('copies a stored card with provenance for cross-trigger paste while leaving literal text literal', () => {
    const data = new Map<string, string>()
    const clipboardData = {
      getData: (format: string) => data.get(format) ?? '',
      setData: (format: string, value: string) => data.set(format, value),
    }
    const previousExec = document.execCommand
    document.execCommand = vi.fn(() => {
      fireEvent.copy(document.querySelector('textarea')!, { clipboardData })
      return true
    })
    const writeClipboard = vi.fn()
    const settingsSnapshot = { skills: { defaultMode: 'auto', trigger: '/' } }
    const availableSkills = [{ name: 'demo' }]
    try {
      render(<HostServicesProvider services={{
        settings: { getSnapshot: () => settingsSnapshot, subscribe: () => () => {} },
        skillUsage: { getAvailableSkills: () => availableSkills },
        ui: { writeClipboard, pushToast: vi.fn() },
      } as any}>
        <MessageItem message={{ ...message, content: '/skill:demo $demo',
          parts: [{ type: 'text', text: '/skill:demo $demo' }], skillReferences: [{ start: 12, name: 'demo' }] }} />
      </HostServicesProvider>)
      fireEvent.click(screen.getByRole('button', { name: /Copy/i }))
      expect(document.execCommand).toHaveBeenCalledWith('copy')
      expect(data.get('text/plain')).toBe('/skill:demo /skill:demo')
      expect(data.get(SKILL_DRAFT_CLIPBOARD_MIME)).toBeTruthy()
      expect(writeClipboard).not.toHaveBeenCalled()

      render(<SkillDraftEditor value="" trigger="#" skills={[{ name: 'demo' }]} onChange={vi.fn()} testId="paste-target" />)
      const input = screen.getByTestId('paste-target')
      fireEvent.paste(input, { clipboardData })
      expect(readSkillDraftParts(input)).toEqual([
        { type: 'text', text: '/skill:demo ' },
        { type: 'skill', name: 'demo', displayName: 'Demo' },
      ])
    } finally {
      document.execCommand = previousExec
    }
  })

  it('restores original content when edit is cancelled', () => {
    render(
      <MessageItem
        message={message}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
        onEditMessage={() => undefined}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
    const input = screen.getByTestId('message-edit-input')
    setContentEditableValue(input, 'Temporary edit')
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }))

    expect(screen.queryByTestId('message-edit-input')).not.toBeInTheDocument()
    expect(screen.getByText('Original content')).toBeInTheDocument()
  })

  it('keeps Cmd/Ctrl+Enter as the send shortcut by default', async () => {
    const onEditMessage = vi.fn().mockResolvedValue(undefined)
    render(
      <MessageItem
        message={message}
        onEditMessage={onEditMessage}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
    const input = screen.getByTestId('message-edit-input')
    setContentEditableValue(input, 'Original content')
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(input).toHaveAttribute('data-value', 'Original content\n')
    expect(onEditMessage).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    await waitFor(() => {
      expect(onEditMessage).toHaveBeenCalledWith('u1', 'Original content', [])
    })
  })

  it('uses the configured Enter send shortcut when editing a message', async () => {
    const onEditMessage = vi.fn().mockResolvedValue(undefined)
    const settingsSnapshot = { editor: { sendShortcut: 'enter' } }
    render(
      <HostServicesProvider services={{
        settings: { getSnapshot: () => settingsSnapshot, subscribe: () => () => {} },
      } as any}>
        <MessageItem
          message={message}
          onEditMessage={onEditMessage}
        />
      </HostServicesProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
    fireEvent.keyDown(screen.getByTestId('message-edit-input'), { key: 'Enter' })

    await waitFor(() => {
      expect(onEditMessage).toHaveBeenCalledWith('u1', 'Original content', [])
    })
  })

  it('keeps Shift+Enter as a newline when Enter sends edited messages', () => {
    const onEditMessage = vi.fn()
    const settingsSnapshot = { editor: { sendShortcut: 'enter' } }
    render(
      <HostServicesProvider services={{
        settings: { getSnapshot: () => settingsSnapshot, subscribe: () => () => {} },
      } as any}>
        <MessageItem
          message={message}
          onEditMessage={onEditMessage}
        />
      </HostServicesProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
    const input = screen.getByTestId('message-edit-input')
    setContentEditableValue(input, 'Original content')
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })

    expect(input).toHaveAttribute('data-value', 'Original content\n')
    expect(onEditMessage).not.toHaveBeenCalled()
  })

  it('submits edited text when saved', async () => {
    const onEditMessage = vi.fn().mockResolvedValue(undefined)
    render(
      <MessageItem
        message={message}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
        onEditMessage={onEditMessage}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
    const input = screen.getByTestId('message-edit-input')
    setContentEditableValue(input, 'Updated content')
    fireEvent.click(screen.getByRole('button', { name: /Send/i }))

    await waitFor(() => {
      expect(onEditMessage).toHaveBeenCalledWith('u1', 'Updated content', [])
    })
    expect(screen.queryByTestId('message-edit-input')).not.toBeInTheDocument()
  })

  it('renders skill chip in user message bubble', () => {
    render(
      <MessageItem
        message={{
          ...message,
          content: '$gh-issue 4937',
          parts: [{ type: 'text', text: '$gh-issue 4937' }],
        }}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.getByTestId('user-skill-chip')).toBeInTheDocument()
    expect(screen.getByText('Gh Issue')).toBeInTheDocument()
  })

  it('converts $skill tokens to chips when editing a historical message', () => {
    const skills = [
      {
        name: 'gh-issue',
        description: 'Triage',
        filePath: '/skills/gh-issue/SKILL.md',
        baseDir: '/skills/gh-issue',
      },
    ]
    const hostServices = {
      skillUsage: {
        getAvailableSkills: () => skills,
      },
    }

    render(
      <HostServicesProvider services={hostServices as any}>
        <MessageItem
          message={{
            ...message,
            content: '$gh-issue 4793',
            parts: [{ type: 'text', text: '$gh-issue 4793' }],
          }}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
          onEditMessage={() => undefined}
        />
      </HostServicesProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))

    const editor = screen.getByTestId('message-edit-input')
    expect(screen.getByTestId('composer-skill-chip')).toHaveTextContent('Gh Issue')
    expect(editor).toHaveAttribute('data-value', '$gh-issue 4793')
  })

  it.each(['', '你是做什么的？'])('shows a skill menu after "%s" in the edit box', (prefix) => {
    const skills = [
      {
        name: 'gh-issue',
        description: 'Triage GitHub issues',
        filePath: '/skills/gh-issue/SKILL.md',
        baseDir: '/skills/gh-issue',
      },
      {
        name: 'fix-issue',
        description: 'Fix an issue',
        filePath: '/skills/fix-issue/SKILL.md',
        baseDir: '/skills/fix-issue',
      },
    ]
    const hostServices = {
      skillUsage: {
        getAvailableSkills: () => skills,
      },
    }

    render(
      <HostServicesProvider services={hostServices as any}>
        <MessageItem
          message={message}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
          onEditMessage={() => undefined}
        />
      </HostServicesProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
    const editor = screen.getByTestId('message-edit-input')
    setContentEditableValue(editor, `${prefix}$`)

    const menu = screen.getByTestId('message-edit-skill-menu')
    expect(menu).toBeInTheDocument()
    expect(menu).toHaveAttribute('role', 'listbox')
    expect(menu).toHaveAttribute('aria-label', 'Skills')
    expect(screen.getByRole('option', { name: /Gh Issue/i })).toHaveTextContent(
      'Triage GitHub issues',
    )
    expect(screen.getByRole('option', { name: /Fix Issue/i })).toHaveTextContent(
      'Fix an issue',
    )
    expect(screen.getAllByText('Personal').length).toBeGreaterThan(0)
    expect(screen.queryByText('$gh-issue')).not.toBeInTheDocument()

    fireEvent.mouseDown(screen.getByRole('option', { name: /Gh Issue/i }))
    expect(editor).toHaveAttribute('data-value', `${prefix}$gh-issue `)
    expect(screen.queryByTestId('message-edit-skill-menu')).not.toBeInTheDocument()
    expect(screen.getByTestId('composer-skill-chip')).toHaveTextContent('Gh Issue')
  })

    it('uses published skills when the edit service has an empty catalog', () => {
        vi.stubGlobal('__cpaComposerSkills', [{ name: 'gh-issue' }])
        try {
            render(
                <HostServicesProvider services={{ skillUsage: { getAvailableSkills: () => [] } } as any}>
                    <MessageItem message={message} onEditMessage={() => undefined} />
                </HostServicesProvider>,
            )
            fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
            const editor = screen.getByTestId('message-edit-input')
            setContentEditableValue(editor, '')
            setContentEditableValue(editor, '$')
            expect(screen.getByTestId('message-edit-skill-menu')).toBeInTheDocument()
            fireEvent.keyDown(editor, { key: 'Enter' })
            expect(editor).toHaveAttribute('data-value', '$gh-issue ')
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('refreshes an open edit query when skills arrive and clears removed skills', () => {
        let skills: readonly { name: string }[] = []
        const listeners = new Set<() => void>()
        const services = {
            skillUsage: {
                getAvailableSkills: () => skills,
                subscribeAvailableSkills: (listener: () => void) => {
                    listeners.add(listener)
                    return () => listeners.delete(listener)
                },
            },
        }
        const { unmount } = render(
            <HostServicesProvider services={services as any}>
                <MessageItem message={message} onEditMessage={() => undefined} />
            </HostServicesProvider>,
        )
        fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
        setContentEditableValue(screen.getByTestId('message-edit-input'), '$')
        expect(screen.queryByTestId('message-edit-skill-menu')).not.toBeInTheDocument()
        act(() => {
            skills = [{ name: 'gh-issue' }]
            listeners.forEach((listener) => listener())
        })
        expect(screen.getByTestId('message-edit-skill-menu')).toBeInTheDocument()
        act(() => {
            skills = []
            listeners.forEach((listener) => listener())
        })
        expect(screen.queryByTestId('message-edit-skill-menu')).not.toBeInTheDocument()
        unmount()
        expect(listeners.size).toBe(0)
    })

  it('keeps arrow-key selection when the skill menu opens below', () => {
    const skills = [
      {
        name: 'gh-issue',
        description: 'Triage GitHub issues',
        filePath: '/skills/gh-issue/SKILL.md',
      },
      {
        name: 'fix-issue',
        description: 'Fix an issue',
        filePath: '/skills/fix-issue/SKILL.md',
      },
    ]
    const hostServices = {
      skillUsage: {
        getAvailableSkills: () => skills,
      },
    }

    render(
      <HostServicesProvider services={hostServices as any}>
        <MessageItem
          message={message}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
          onEditMessage={() => undefined}
        />
      </HostServicesProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
    const editor = screen.getByTestId('message-edit-input')
    setContentEditableValue(editor, '$')

    // Sorted alphabetically when usage counts are equal: fix-issue first.
    expect(screen.getByRole('option', { name: /Fix Issue/i })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    fireEvent.keyDown(editor, { key: 'ArrowDown' })
    // SkillDraftEditor emits onKeyUp cursor updates; selection must survive that.
    fireEvent.keyUp(editor, { key: 'ArrowDown' })

    expect(screen.getByRole('option', { name: /Gh Issue/i })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByRole('option', { name: /Fix Issue/i })).toHaveAttribute(
      'aria-selected',
      'false',
    )
  })

  it('retains multiple selected # cards and literal dollar text when editing a message', async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn().mockResolvedValue(undefined)
    const settingsSnapshot = { skills: { defaultMode: 'auto', trigger: '#' } }
    const availableSkills = [{ name: 'demo', description: 'Demo skill' }, { name: 'model', description: 'Model skill' }]
    const hostServices = {
      settings: { getSnapshot: () => settingsSnapshot, subscribe: () => () => {} },
      skillUsage: { getAvailableSkills: () => availableSkills },
    }
    render(<HostServicesProvider services={hostServices as any}>
      <MessageItem message={{ ...message, content: '$demo ', parts: [{ type: 'text', text: '$demo ' }], skillReferences: [] }}
        onEditMessage={onEditMessage} />
    </HostServicesProvider>)
    fireEvent.click(screen.getByRole('button', { name: /Edit/i }))
    const input = screen.getByTestId('message-edit-input')
    setContentEditableValue(input, '$demo #de')
    fireEvent.mouseDown(screen.getByRole('option', { name: /Demo/i }))
    await user.type(input, '#mo')
    fireEvent.mouseDown(screen.getByRole('option', { name: /Model/i }))
    expect(input.querySelectorAll('[data-skill-name]')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: /Send/i }))
    await waitFor(() => expect(onEditMessage).toHaveBeenCalledWith('u1', '$demo $demo $model', [
      { start: 6, name: 'demo' }, { start: 12, name: 'model' },
    ]))
  })

  it('copies only stored chip references with the current shortcut and keeps literal text', async () => {
    const writeClipboard = vi.fn().mockResolvedValue(undefined)
    const settingsSnapshot = { skills: { defaultMode: 'auto', trigger: '/' } }
    const availableSkills = [{ name: 'demo' }]
    const hostServices = {
      settings: { getSnapshot: () => settingsSnapshot, subscribe: () => () => {} },
      skillUsage: { getAvailableSkills: () => availableSkills },
      ui: { writeClipboard, pushToast: vi.fn() },
    }
    render(
      <HostServicesProvider services={hostServices as any}>
        <MessageItem message={{ ...message, content: '$demo $demo', parts: [{ type: 'text', text: '$demo $demo' }], skillReferences: [{ start: 6, name: 'demo' }] }}
          onEditMessage={vi.fn()} />
      </HostServicesProvider>,
    )
    expect(screen.getByTestId('user-skill-chip')).toHaveTextContent('$demo')
    fireEvent.click(screen.getByRole('button', { name: /Copy/i }))
    await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith('$demo /skill:demo'))
  })

  it('distinguishes queued and steering follow-ups and removes the label when activated', () => {
    const item = (pendingStatus?: 'queue' | 'steer') => (
      <MessageItem message={{ ...message, pendingStatus }} />
    )
    const { rerender } = render(item('queue'))
    expect(screen.getByText('Queued')).toBeInTheDocument()

    rerender(item('steer'))
    expect(screen.getByText('Steering')).toBeInTheDocument()
    expect(screen.queryByText('Queued')).not.toBeInTheDocument()

    rerender(item())
    expect(screen.queryByText('Steering')).not.toBeInTheDocument()
  })

  it('renders recall icon button instead of copy/edit for queued/pending user message', async () => {
    const dequeueMessage = vi.fn().mockResolvedValue({ text: 'Content to recall' })
    const setComposerDraft = vi.fn()
    const pushToast = vi.fn()
    const hostServices: Partial<HostServices> = {
      chatMessages: {
        dequeueMessage,
      } as any,
      ui: {
        setComposerDraft,
        pushToast,
      } as any,
    }

    const queuedMessage: DisplayChatMessage = {
      ...message,
      id: 'u-queued-1',
      pendingStatus: 'queue',
    }

    render(
      <HostServicesProvider services={hostServices as HostServices}>
        <MessageItem
          message={queuedMessage}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
          onEditMessage={() => undefined}
        />
      </HostServicesProvider>,
    )

    // Recall button must be rendered
    const recallBtn = screen.getByRole('button', { name: /recall/i })
    expect(recallBtn).toBeInTheDocument()

    // Copy and Edit buttons must NOT be rendered
    expect(screen.queryByRole('button', { name: /Copy/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Edit$/i })).not.toBeInTheDocument()

    // Clicking recall button triggers dequeueMessage and setComposerDraft
    fireEvent.click(recallBtn)
    await waitFor(() => {
      expect(dequeueMessage).toHaveBeenCalledWith('s1', 'u-queued-1')
      expect(setComposerDraft).toHaveBeenCalledWith('s1', 'Content to recall')
      expect(pushToast).toHaveBeenCalled()
    })
  })

  it('renders prompt images above the text bubble and opens a closable preview', () => {
    const withImages: DisplayChatMessage = {
      ...message,
      images: [
        { data: 'aW1nMQ==', mimeType: 'image/png' },
        { data: 'aW1nMg==', mimeType: 'image/jpeg' },
        { data: 'PHN2Zz4=', mimeType: 'text/html' },
        { data: '', mimeType: 'image/png' },
        { data: 'data:text/html;base64,PHN2Zz4=', mimeType: 'image/png' },
      ],
    }

    render(
      <MessageItem
        message={withImages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const thumbnails = screen.getAllByTestId('user-message-image')
    expect(thumbnails).toHaveLength(2)
    expect(screen.getByAltText('Image 1')).toHaveAttribute('src', 'data:image/png;base64,aW1nMQ==')
    expect(screen.getByAltText('Image 2')).toHaveAttribute('src', 'data:image/jpeg;base64,aW1nMg==')
    expect(screen.getByTestId('user-message-bubble')).toHaveTextContent('Original content')

    thumbnails[1].focus()
    fireEvent.click(thumbnails[1])
    const preview = screen.getByTestId('user-image-preview')
    expect(preview.parentElement).toBe(document.body)
    expect(preview.querySelector('img')).toHaveAttribute('src', 'data:image/jpeg;base64,aW1nMg==')
    const closeButton = screen.getByRole('button', { name: 'Close preview' })
    expect(closeButton).toHaveFocus()

    // Focus attempts outside the dialog and Tab/Shift+Tab stay trapped inside the preview.
    thumbnails[0].focus()
    expect(closeButton).toHaveFocus()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(preview.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(thumbnails[0])
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(preview.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(thumbnails[0])

    // Supports switching between prompt images and zooming inside the overlay.
    expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 2')
    fireEvent.click(screen.getByTestId('image-preview-prev'))
    expect(preview.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,aW1nMQ==')
    fireEvent.click(screen.getByTestId('image-preview-zoom-in'))
    expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('125%')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('user-image-preview')).not.toBeInTheDocument()
    expect(thumbnails[1]).toHaveFocus()

    fireEvent.click(thumbnails[0])
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
    expect(screen.queryByTestId('user-image-preview')).not.toBeInTheDocument()

    fireEvent.click(thumbnails[0])
    fireEvent.mouseDown(screen.getByTestId('user-image-preview'))
    expect(screen.queryByTestId('user-image-preview')).not.toBeInTheDocument()
  })

  it('shows an image-only prompt without an empty bubble or copy action', () => {
    const imageOnly: DisplayChatMessage = {
      ...message,
      content: '',
      parts: [{ type: 'text', text: '' }],
      images: [{ data: 'aW1nMQ==', mimeType: 'image/png' }],
    }

    render(
      <MessageItem
        message={imageOnly}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
        onEditMessage={() => undefined}
      />,
    )

    expect(screen.getAllByTestId('user-message-image')).toHaveLength(1)
    expect(screen.queryByTestId('user-message-bubble')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Copy/i })).not.toBeInTheDocument()

    // Editing keeps the images, so they stay above the editor.
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }))
    expect(screen.getByTestId('message-edit-input')).toBeInTheDocument()
    expect(screen.getAllByTestId('user-message-image')).toHaveLength(1)
  })

  it('keeps the images of a queued prompt and removes the preview on unmount', () => {
    const queued: DisplayChatMessage = {
      ...message,
      pendingStatus: 'queue',
      images: [{ data: 'aW1nMQ==', mimeType: 'image/png' }],
    }

    const { unmount } = render(
      <MessageItem
        message={queued}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.getByTestId('user-message-images')).toHaveClass('opacity-80')
    fireEvent.click(screen.getByTestId('user-message-image'))
    expect(screen.getByTestId('user-image-preview')).toBeInTheDocument()
    unmount()
    expect(document.querySelector('[data-testid="user-image-preview"]')).toBeNull()
  })

  it('opens on the clicked occurrence when duplicate user images share the same src', () => {
    const duplicateImages: DisplayChatMessage = {
      ...message,
      images: [
        { data: 'aW1nMQ==', mimeType: 'image/png' },
        { data: 'aW1nMQ==', mimeType: 'image/png' },
      ],
    }

    render(
      <MessageItem
        message={duplicateImages}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    const thumbs = screen.getAllByTestId('user-message-image')
    expect(thumbs).toHaveLength(2)
    fireEvent.click(thumbs[1]!)
    expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 2')
  })
})

describe('MessageItem assistant actions', () => {
  const message: DisplayChatMessage = {
    kind: 'message',
    id: 'a1',
    sessionId: 's1',
    role: 'assistant',
    content: 'Answer result',
    parts: [{ type: 'text', text: 'Answer result' }],
    status: 'done',
    createdAt: 1000,
  }

  it('copies assistant result text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    render(
      <MessageItem
        message={message}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    fireEvent.click(screen.getByTestId('message-copy-result-btn'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Answer result'))
  })

  it('handles fork session click', async () => {
    const onFork = vi.fn().mockResolvedValue(undefined)
    render(
      <MessageItem
        message={message}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
        onFork={onFork}
      />,
    )

    fireEvent.click(screen.getByTestId('message-fork-btn'))
    await waitFor(() => expect(onFork).toHaveBeenCalled())
  })

  it('renders error card and handles retry when message status is error', () => {
    const onRetry = vi.fn().mockResolvedValue(undefined)
    render(
      <MessageItem
        message={{
          ...message,
          status: 'error',
          errorMessage: 'Network timeout',
        } as any}
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
        onRetry={onRetry}
      />,
    )

    expect(screen.getByTestId('message-error-card')).toBeInTheDocument()
    expect(screen.getByText('Network timeout')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }))
    expect(onRetry).toHaveBeenCalled()
  })

  it('renders thinking block and tool activity stack in compact activity when expanded', () => {
    render(
      <MessageItem
        message={{
          ...message,
          parts: [
            { type: 'thinking', thinking: 'Thinking process' },
            {
              type: 'tool_call',
              id: 't1',
              name: 'read',
              args: { path: 'main.go' },
              status: 'done',
            },
            { type: 'text', text: 'Done' },
          ],
        }}
        compactActivity
        forceExpanded
        onApproveTool={() => undefined}
        onRejectTool={() => undefined}
      />,
    )

    expect(screen.getByTestId('tool-activity')).toBeInTheDocument()
  })
})

describe('MessageItem contribution rendering and custom override dispatching', () => {
  it('dispatches custom message renderer contribution when matched', () => {
    const customUserMessage: DisplayChatMessage = {
      kind: 'message',
      id: 'custom-u1',
      sessionId: 's1',
      role: 'user',
      content: 'Custom User Content',
      parts: [{ type: 'text', text: 'Custom User Content' }],
      createdAt: 1000,
    }

    const hostServices: Partial<HostServices> = {
      rendererContributions: {
        getSlotContributions: () => [],
        getChatRenderers: () => [
          {
            id: 'custom-user-renderer',
            priority: 10,
            matches: (msg: any) => msg?.id === 'custom-u1',
            component: ({ value }: { value: any }) => (
              <div data-testid="custom-user-rendered-message">
                Custom Renderer: {value.content}
              </div>
            ),
          },
        ],
      },
    }

    render(
      <HostServicesProvider services={hostServices as HostServices}>
        <MessageItem
          message={customUserMessage}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />
      </HostServicesProvider>,
    )

    expect(screen.getByTestId('custom-user-rendered-message')).toHaveTextContent(
      'Custom Renderer: Custom User Content',
    )
  })

  it('dispatches custom part renderer contribution when matched in non-compact mode', () => {
    const messageWithCustomTool: DisplayChatMessage = {
      kind: 'message',
      id: 'a-custom-tool',
      sessionId: 's1',
      role: 'assistant',
      content: '',
      parts: [
        {
          type: 'tool_call',
          id: 'custom_call_1',
          name: 'special_tool',
          args: { query: 'special' },
          status: 'done',
          result: 'Special Tool Output',
        } as any,
      ],
      status: 'done',
      createdAt: 1000,
    }

    const hostServices: Partial<HostServices> = {
      rendererContributions: {
        getSlotContributions: () => [],
        getChatRenderers: () => [
          {
            id: 'special-tool-renderer',
            priority: 40,
            matches: (part: any) => part?.type === 'tool_call' && part?.name === 'special_tool',
            component: ({ value }: { value: any }) => (
              <div data-testid="custom-special-tool-card">
                Custom Tool: {value.name} - {value.result}
              </div>
            ),
          },
        ],
      },
    }

    render(
      <HostServicesProvider services={hostServices as HostServices}>
        <MessageItem
          message={messageWithCustomTool}
          compactActivity={false}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />
      </HostServicesProvider>,
    )

    expect(screen.getByTestId('custom-special-tool-card')).toHaveTextContent(
      'Custom Tool: special_tool - Special Tool Output',
    )
  })

  it('isolates errors in custom message renderer with error boundary and falls back to default renderer', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const message: DisplayChatMessage = {
      kind: 'message',
      id: 'u-buggy',
      sessionId: 's1',
      role: 'user',
      content: 'Standard Fallback User Message',
      parts: [{ type: 'text', text: 'Standard Fallback User Message' }],
      createdAt: 1000,
    }

    const hostServices: Partial<HostServices> = {
      rendererContributions: {
        getSlotContributions: () => [],
        getChatRenderers: () => [
          {
            id: 'buggy-user-renderer',
            priority: 10,
            matches: () => true,
            component: () => {
              throw new Error('Exploded in custom message renderer')
            },
          },
        ],
      },
    }

    render(
      <HostServicesProvider services={hostServices as HostServices}>
        <MessageItem
          message={message}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />
      </HostServicesProvider>,
    )

    expect(screen.getByText('Standard Fallback User Message')).toBeInTheDocument()
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('isolates errors in custom part renderer with error boundary and falls back to default part renderer', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const message: DisplayChatMessage = {
      kind: 'message',
      id: 'a-buggy-part',
      sessionId: 's1',
      role: 'assistant',
      content: '',
      parts: [
        {
          type: 'tool_call',
          id: 'call_fallback_1',
          name: 'read',
          args: { path: 'fallback.txt' },
          status: 'done',
        },
      ],
      status: 'done',
      createdAt: 1000,
    }

    const hostServices: Partial<HostServices> = {
      rendererContributions: {
        getSlotContributions: () => [],
        getChatRenderers: () => [
          {
            id: 'buggy-part-renderer',
            priority: 10,
            matches: (part: any) => part?.type === 'tool_call',
            component: () => {
              throw new Error('Exploded in custom part renderer')
            },
          },
        ],
      },
    }

    render(
      <HostServicesProvider services={hostServices as HostServices}>
        <MessageItem
          message={message}
          compactActivity={false}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />
      </HostServicesProvider>,
    )

    // Should fall back to default ToolCard
    expect(screen.getByTestId('tool-status')).toHaveAttribute('data-tool-status', 'done')
    expect(screen.getByText('Read file')).toBeInTheDocument()
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('renders memory citations and strips citation XML from displayed text and copy payload', async () => {
    let copiedText = ''
    const hostServices: Partial<HostServices> = {
      ui: {
        writeClipboard: async (text: string) => {
          copiedText = text
        },
        pushToast: () => undefined,
      } as any,
    }

    const rawMessage = `# Final Triage Report\n\nAll tests passed.\n\n<oai-mem-citation>\n<citation_entries>\nextensions/ad_hoc/notes/triage-5847.md:1-8|note=[prior criteria]\n</citation_entries>\n<rollout_ids>\n019c6e27-e55b-73d1-87d8-4e01f1f75043\n</rollout_ids>\n</oai-mem-citation>`

    const message: DisplayChatMessage = {
      kind: 'message',
      id: 'asst-with-citations',
      sessionId: 's1',
      role: 'assistant',
      content: rawMessage,
      status: 'done',
      createdAt: 1000,
    }

    render(
      <HostServicesProvider services={hostServices as HostServices}>
        <MessageItem
          message={message}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
        />
      </HostServicesProvider>,
    )

    // Heading and body should be present
    expect(screen.getByRole('heading', { level: 1, name: 'Final Triage Report' })).toBeInTheDocument()
    expect(screen.getByText('All tests passed.')).toBeInTheDocument()

    // Raw citation XML tag should NOT be visible in the rendered document
    expect(screen.queryByText(/<oai-mem-citation>/)).not.toBeInTheDocument()
    expect(screen.queryByText(/<citation_entries>/)).not.toBeInTheDocument()

    // Memory citations component should be rendered
    const toggle = screen.getByTestId('memory-citations-toggle')
    expect(toggle).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(screen.getByText('extensions/ad_hoc/notes/triage-5847.md')).toBeInTheDocument()
    expect(screen.getByText('prior criteria')).toBeInTheDocument()

    // Verify copy result strips XML
    const copyButton = screen.getByRole('button', { name: /Copy result/i })
    fireEvent.click(copyButton)
    expect(copiedText).toBe('# Final Triage Report\n\nAll tests passed.')
  })

  it('suppresses empty code blocks caused by unclosed code fences or trailing backticks', () => {
    const rawContent = `### Section Header
Here is a valid command:
\`\`\`bash
export FOO=bar
\`\`\`
\`\`\``

    const { container } = render(
      <HostServicesProvider services={{} as any}>
        <AssistantText text={rawContent} />
      </HostServicesProvider>,
    )

    // Should render exactly one pre element for export FOO=bar, not two
    const preElements = container.querySelectorAll('pre')
    expect(preElements).toHaveLength(1)
    expect(preElements[0]?.textContent).toContain('export FOO=bar')
  })

  it('renders a copy button in the top-right corner of markdown code blocks and copies code content', async () => {
    const writeClipboard = vi.fn().mockResolvedValue(undefined)
    const pushToast = vi.fn()
    const rawContent = [
      'Here is a code snippet:',
      '```typescript',
      'const answer = 42;',
      'console.log(answer);',
      '```',
    ].join('\n')

    render(
      <HostServicesProvider
        services={{
          ui: {
            writeClipboard,
            pushToast,
          },
        } as any}
      >
        <AssistantText text={rawContent} />
      </HostServicesProvider>,
    )

    const copyBtn = screen.getByTestId('code-block-copy-btn')
    expect(copyBtn).toBeInTheDocument()
    expect(copyBtn).toHaveAttribute('aria-label', 'Copy code')

    fireEvent.click(copyBtn)

    await waitFor(() => {
      expect(writeClipboard).toHaveBeenCalledWith('const answer = 42;\nconsole.log(answer);')
    })
    expect(pushToast).not.toHaveBeenCalled()
  })

  it('balances nested markdown code blocks so inner code and closing backticks remain intact', () => {
    const rawNested = [
      '### Draft Notice',
      '```markdown',
      'Hi user!',
      'Here is the workaround:',
      '   ```bash',
      '   export CLAUDE_CODE_AUTO_MODE_SERVER=0',
      '   ```',
      '```',
    ].join('\n')

    const { container } = render(
      <HostServicesProvider services={{} as any}>
        <AssistantText text={rawNested} />
      </HostServicesProvider>,
    )

    // Outer code block should enclose the inner block completely
    const preElements = container.querySelectorAll('pre')
    expect(preElements).toHaveLength(1)
    const codeText = preElements[0]?.textContent ?? ''
    expect(codeText).toContain('export CLAUDE_CODE_AUTO_MODE_SERVER=0')
    expect(codeText).toContain('```bash')
    expect(codeText).toContain('```')
  })

  it('renders inline and block LaTeX expressions with KaTeX while preserving currency, URLs, and code blocks', () => {
    const rawLatex = [
      'Transition A $\\rightarrow$ B with $E = mc^2$ and cost $100 or $200.',
      '',
      '[Download $\\rightarrow$](https://example.com/$file$/report)',
      '',
      '$$x +',
      'y$$',
      '',
      'After $z$ and code `$\\rightarrow$` stays literal.',
      '',
      'Multi-line `line1',
      '$$',
      'line2` and $w$ end.',
      '',
      '> Quote `bq1',
      '> $$',
      '> bq2` and $q$.',
      '',
      '- List `li1',
      '  $$',
      '  li2` and $m$.',
    ].join('\n')

    const { container } = render(
      <HostServicesProvider services={{} as any}>
        <AssistantText text={rawLatex} />
      </HostServicesProvider>,
    )

    const katexSpans = container.querySelectorAll('.katex')
    expect(katexSpans.length).toBeGreaterThanOrEqual(8)
    expect(container.querySelector('.katex-display')).not.toBeNull()
    expect(container.querySelector('.katex-error')).toBeNull()
    expect(container.textContent).toContain('→')
    expect(container.textContent).toContain('$100 or $200')
    expect(container.textContent).toContain('After')
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe('https://example.com/$file$/report')
    const inlineCodes = Array.from(container.querySelectorAll('code')).map(
      (el) => el.textContent,
    )
    expect(inlineCodes).toContain('$\\rightarrow$')
    expect(inlineCodes).toContain('line1 $$ line2')
    expect(inlineCodes).toContain('bq1 $$ bq2')
    expect(inlineCodes).toContain('li1 $$ li2')
  })

  it('renders standalone plugin chat renderer parts visibly even when a completed turn is collapsed under compactActivity', () => {
    const StandaloneCard = ({ part }: { part: any }) => (
      <div data-testid="standalone-notify-card">{part.args?.message}</div>
    )
    const services = {
      rendererContributions: {
        getChatRenderers: () => [
          {
            id: 'standalone-notify',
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
    render(
      <HostServicesProvider services={services as any}>
        <MessageItem
          compactActivity
          message={{
            id: 'a-done-standalone',
            sessionId: 's-1',
            role: 'assistant',
            status: 'done',
            content: '',
            createdAt: 1000,
            parts: [
              {
                type: 'tool_call',
                id: 'tc-standalone-1',
                name: 'bot_notify_user',
                args: { message: 'Actionable alert survives reopen' },
                status: 'done',
              },
            ],
          } as any}
        />
      </HostServicesProvider>,
    )
    expect(screen.getByTestId('standalone-notify-card')).toHaveTextContent(
      'Actionable alert survives reopen',
    )
  })

  it('renders Bot assistant replies inside a left-aligned bubble and hides assistant-message-actions', () => {
    const { container } = render(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-1',
            sessionId: 'bot-sess-1',
            role: 'assistant',
            status: 'done',
            content: 'Everything looks healthy.',
            createdAt: 1000,
            completedAt: 2000,
            parts: [
              { type: 'thinking', thinking: 'Internal reasoning' },
              { type: 'text', text: 'Everything looks healthy.' },
            ],
          } as any}
        />
      </HostServicesProvider>,
    )

    const bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toBeInTheDocument()
    expect(bubble).toHaveAttribute('tabindex', '0')
    expect(bubble).toHaveTextContent('Everything looks healthy.')
    expect(bubble.className).toContain('bg-[var(--bg-elevated)]')
    expect(bubble.className).toContain('rounded-[var(--radius-card)]')
    expect(bubble.className).toContain('border-[var(--border-subtle)]')
    expect(container.firstElementChild?.className).toContain('items-start')
    expect(screen.queryByTestId('assistant-message-actions')).not.toBeInTheDocument()
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
  })

  it('wraps standalone Bot notification cards and streaming Bot states inside the left-aligned bubble without actions', () => {
    const StandaloneCard = ({ part }: { part: any }) => (
      <div data-testid="standalone-notify-card">{part.args?.message}</div>
    )
    const services = {
      sessions: {
        getSnapshot: () => [{ id: 'bot-sess-2', botId: 'bot-2', title: 'Monitor' }],
      },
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

    render(
      <HostServicesProvider services={services as any}>
        <MessageItem
          compactActivity
          message={{
            kind: 'message',
            id: 'a-bot-notify',
            sessionId: 'bot-sess-2',
            role: 'assistant',
            status: 'done',
            content: '',
            createdAt: 1000,
            parts: [
              {
                type: 'tool_call',
                id: 'tc-notify-bot',
                name: 'bot_notify_user',
                args: { message: 'Deploy completed' },
                status: 'done',
              },
            ],
          } as any}
        />
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-streaming',
            sessionId: 'bot-sess-2',
            role: 'assistant',
            status: 'streaming',
            content: '',
            createdAt: 2000,
            parts: [],
          } as any}
        />
      </HostServicesProvider>,
    )

    const bubbles = screen.getAllByTestId('bot-message-bubble')
    expect(bubbles).toHaveLength(2)
    expect(bubbles[0]).toContainElement(screen.getByTestId('standalone-notify-card'))
    expect(bubbles[0]).toHaveTextContent('Deploy completed')
    expect(bubbles[1]).toContainElement(screen.getByTestId('bot-processing-indicator'))
    expect(screen.getAllByTestId('bot-processing-dot')).toHaveLength(3)
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
    expect(screen.queryByTestId('assistant-message-actions')).not.toBeInTheDocument()
  })

  it('shows three-dot background processing indicator inside bot-message-bubble even when compactActivity is false', () => {
    render(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity={false}
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-noncompact-stream',
            sessionId: 'bot-sess-nc',
            role: 'assistant',
            status: 'streaming',
            content: '',
            createdAt: 1000,
            parts: [],
          } as any}
        />
      </HostServicesProvider>,
    )

    const bubble = screen.getByTestId('bot-message-bubble')
    const indicator = screen.getByTestId('bot-processing-indicator')
    expect(bubble).toContainElement(indicator)
    expect(screen.getAllByTestId('bot-processing-dot')).toHaveLength(3)
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
    expect(indicator).toHaveAttribute('role', 'status')
    expect(bubble.textContent?.trim().length).toBeGreaterThan(0)
  })

  it('hides streaming TurnHeader at the top of bot-message-bubble while visible Bot content is streaming', () => {
    render(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-streaming-visible',
            sessionId: 'bot-sess-visible',
            role: 'assistant',
            status: 'streaming',
            content: 'Checking cluster status...',
            createdAt: 1000,
            parts: [
              {
                type: 'tool_call',
                id: 'tc-bot-read',
                name: 'read',
                args: { path: '/tmp/status.log' },
                status: 'running',
              },
              { type: 'text', text: 'Checking cluster status...' },
            ],
          } as any}
        />
      </HostServicesProvider>,
    )

    const bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toHaveTextContent('Checking cluster status...')
    expect(bubble).not.toHaveTextContent('status.log')
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
    expect(screen.queryByTestId('bot-processing-indicator')).not.toBeInTheDocument()
  })

  it('keeps three-dot processing indicator and hides all tool calls in Bot sessions when streaming has no body text yet', () => {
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
            component: ({ part }: { part: any }) =>
              part?.args?.message ? (
                <div data-testid="standalone-notify-card">{part.args.message}</div>
              ) : null,
          },
        ],
        subscribeChatRenderers: () => () => {},
      },
    }

    const toolOnlyStreamingMessage = {
      kind: 'message',
      id: 'a-bot-tools-only-stream',
      sessionId: 'bot-sess-tools',
      role: 'assistant',
      status: 'streaming',
      content: '',
      createdAt: 1000,
      parts: [
        { type: 'thinking', thinking: 'Inspecting logs...' },
        {
          type: 'tool_call',
          id: 'tc-bash-1',
          name: 'bash',
          args: { command: 'uptime' },
          status: 'running',
        },
        {
          type: 'tool_call',
          id: 'tc-spawn-1',
          name: 'spawn_agent',
          args: { name: 'helper', prompt: 'Check node' },
          status: 'running',
        },
        {
          type: 'tool_call',
          id: 'tc-notify-pending',
          name: 'bot_notify_user',
          args: {},
          status: 'running',
        },
      ],
    } as any

    const { rerender } = render(
      <HostServicesProvider services={services as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={toolOnlyStreamingMessage}
        />
      </HostServicesProvider>,
    )

    let bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toContainElement(screen.getByTestId('bot-processing-indicator'))
    expect(screen.getAllByTestId('bot-processing-dot')).toHaveLength(3)
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
    expect(bubble).not.toHaveTextContent('uptime')
    expect(bubble).not.toHaveTextContent('Inspecting logs')

    // Non-compact mode also suppresses tool cards/thinking and keeps three dots until body text arrives
    rerender(
      <HostServicesProvider services={services as any}>
        <MessageItem
          compactActivity={false}
          isBotSession
          message={toolOnlyStreamingMessage}
        />
      </HostServicesProvider>,
    )

    bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toContainElement(screen.getByTestId('bot-processing-indicator'))
    expect(screen.getAllByTestId('bot-processing-dot')).toHaveLength(3)
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
    expect(bubble).not.toHaveTextContent('uptime')
    expect(bubble).not.toHaveTextContent('Inspecting logs')
  })

  it('hides interleaved tool calls in Bot sessions and displays only body text across streaming and completed states', () => {
    const baseParts = [
      {
        type: 'tool_call',
        id: 'tc-read-1',
        name: 'read',
        args: { path: '/etc/hosts' },
        status: 'done',
      },
      { type: 'text', text: 'First finding.' },
      {
        type: 'tool_call',
        id: 'tc-bash-2',
        name: 'bash',
        args: { command: 'df -h' },
        status: 'done',
      },
      { type: 'text', text: 'Second finding.' },
      {
        type: 'tool_call',
        id: 'tc-timer-3',
        name: 'bot_set_timer',
        args: { delay_seconds: 300 },
        status: 'done',
      },
    ]

    const { rerender } = render(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-interleaved',
            sessionId: 'bot-sess-interleaved',
            role: 'assistant',
            status: 'streaming',
            content: 'First finding.Second finding.',
            createdAt: 1000,
            parts: baseParts,
          } as any}
        />
      </HostServicesProvider>,
    )

    let bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toHaveTextContent('First finding.')
    expect(bubble).toHaveTextContent('Second finding.')
    expect(bubble).not.toHaveTextContent('/etc/hosts')
    expect(bubble).not.toHaveTextContent('df -h')
    expect(bubble).not.toHaveTextContent('bot_set_timer')
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
    expect(screen.queryByTestId('bot-processing-indicator')).not.toBeInTheDocument()

    // Completed state preserves body text even when collapsedText is empty due to trailing tool-only step
    rerender(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          collapsedText=""
          message={{
            kind: 'message',
            id: 'a-bot-interleaved',
            sessionId: 'bot-sess-interleaved',
            role: 'assistant',
            status: 'done',
            content: 'First finding.Second finding.',
            createdAt: 1000,
            completedAt: 2000,
            parts: baseParts,
          } as any}
        />
      </HostServicesProvider>,
    )

    bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toHaveTextContent('First finding.')
    expect(bubble).toHaveTextContent('Second finding.')
    expect(bubble).not.toHaveTextContent('/etc/hosts')
    expect(bubble).not.toHaveTextContent('df -h')
    expect(screen.queryByTestId('tool-activity-stack')).not.toBeInTheDocument()
  })

  it('does not leave an empty bot-message-bubble when built-in AssistantMessageRenderer is registered for a tool-only completed turn', () => {
    const services = {
      rendererContributions: {
        getChatRenderers: () => [
          {
            id: 'assistant-message',
            priority: 100,
            matches: (msg: any) => msg?.role === 'assistant',
            component: AssistantMessageRenderer,
          },
        ],
        subscribeChatRenderers: () => () => {},
      },
    }

    render(
      <HostServicesProvider services={services as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-builtin-empty',
            sessionId: 'bot-sess-builtin',
            role: 'assistant',
            status: 'done',
            content: '',
            createdAt: 1000,
            completedAt: 2000,
            parts: [
              {
                type: 'tool_call',
                id: 'tc-only-1',
                name: 'bash',
                args: { command: 'ls' },
                status: 'done',
              },
            ],
          } as any}
        />
      </HostServicesProvider>,
    )

    expect(screen.queryByTestId('bot-message-bubble')).not.toBeInTheDocument()
  })

  it('renders three-dot processing indicator in Bot sessions when streaming only has hidden thinking content', () => {
    render(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-thinking-only',
            sessionId: 'bot-sess-thinking',
            role: 'assistant',
            status: 'streaming',
            content: '',
            createdAt: 1000,
            parts: [{ type: 'thinking', thinking: 'Planning steps...' }],
          } as any}
        />
      </HostServicesProvider>,
    )

    const bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toContainElement(screen.getByTestId('bot-processing-indicator'))
    expect(screen.getAllByTestId('bot-processing-dot')).toHaveLength(3)
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
  })

  it('hides completed TurnHeader and top divider in compact Bot turns even with tools or standalone cards', () => {
    const StandaloneCard = ({ part }: { part: any }) => (
      <div data-testid="standalone-notify-card">{part.args?.message}</div>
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

    render(
      <HostServicesProvider services={services as any}>
        <MessageItem
          compactActivity
          isBotSession
          collapsedText=""
          message={{
            kind: 'message',
            id: 'a-bot-text-then-card',
            sessionId: 'bot-sess-mixed',
            role: 'assistant',
            status: 'done',
            content: 'Earlier explanation text',
            createdAt: 1000,
            completedAt: 2000,
            parts: [
              {
                type: 'tool_call',
                id: 'tc-bot-check',
                name: 'read',
                args: { path: '/tmp/report.log' },
                status: 'done',
              },
              { type: 'text', text: 'Earlier explanation text' },
              {
                type: 'tool_call',
                id: 'tc-notify-trailing',
                name: 'bot_notify_user',
                args: { message: 'Alert card' },
                status: 'done',
              },
            ],
          } as any}
        />
      </HostServicesProvider>,
    )

    const bubble = screen.getByTestId('bot-message-bubble')
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
    expect(bubble.querySelector('.border-t')).toBeNull()
    expect(screen.getByTestId('standalone-notify-card')).toHaveTextContent('Alert card')
  })

  it('does not render an empty bot-message-bubble when a completed compact Bot turn has no visible body', () => {
    render(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-done-tool-only',
            sessionId: 'bot-sess-empty',
            role: 'assistant',
            status: 'done',
            content: '',
            createdAt: 1000,
            completedAt: 2000,
            parts: [
              {
                type: 'tool_call',
                id: 'tc-bot-only',
                name: 'read',
                args: { path: '/tmp/status.log' },
                status: 'done',
              },
            ],
          } as any}
        />
      </HostServicesProvider>,
    )

    expect(screen.queryByTestId('bot-message-bubble')).not.toBeInTheDocument()
    expect(screen.queryByTestId('turn-header')).not.toBeInTheDocument()
  })

  it('wraps third-party target=message renderers inside bot-message-bubble in Bot sessions', () => {
    const CustomMessageRenderer = ({ message }: { message: any }) => (
      <div data-testid="custom-plugin-bot-message">{message.content}</div>
    )
    const services = {
      rendererContributions: {
        getChatRenderers: () => [
          {
            id: 'custom-bot-message-renderer',
            target: 'message',
            priority: 100,
            matches: (msg: any) => msg?.id === 'a-custom-bot-msg',
            component: CustomMessageRenderer,
          },
        ],
        subscribeChatRenderers: () => () => {},
      },
    }

    render(
      <HostServicesProvider services={services as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-custom-bot-msg',
            sessionId: 'bot-sess-custom',
            role: 'assistant',
            status: 'done',
            content: 'Custom plugin content',
            createdAt: 1000,
            parts: [{ type: 'text', text: 'Custom plugin content' }],
          } as any}
        />
      </HostServicesProvider>,
    )

    const bubble = screen.getByTestId('bot-message-bubble')
    expect(bubble).toContainElement(screen.getByTestId('custom-plugin-bot-message'))
    expect(bubble).toHaveTextContent('Custom plugin content')
  })

  it('renders queued user messages in Bot sessions identically to already-sent messages without queued visual effects or recall button', () => {
    const queuedBotUserMsg: DisplayChatMessage = {
      kind: 'message',
      id: 'u-bot-queued-1',
      sessionId: 'bot-sess-queued',
      role: 'user',
      status: 'done',
      createdAt: 1000,
      content: 'Check cluster metrics',
      parts: [{ type: 'text', text: 'Check cluster metrics' }],
      pendingStatus: 'queue',
      images: [{ data: 'aW1nMQ==', mimeType: 'image/png' }],
    }

    const services = {
      sessions: {
        getSnapshot: () => [{ id: 'bot-sess-queued', botId: 'bot-1', title: 'Cluster Bot' }],
      },
    }

    const { container } = render(
      <HostServicesProvider services={services as any}>
        <MessageItem
          message={queuedBotUserMsg}
          onApproveTool={() => undefined}
          onRejectTool={() => undefined}
          onEditMessage={() => undefined}
        />
      </HostServicesProvider>,
    )

    const bubble = screen.getByTestId('user-message-bubble')
    expect(bubble).toHaveTextContent('Check cluster metrics')
    expect(bubble.className).not.toContain('border-dashed')
    expect(bubble.className).not.toContain('animate-pulse')
    expect(bubble.className).not.toContain('opacity-80')
    expect(container.firstElementChild?.className).not.toContain('pt-1.5')

    // No queued/steering status badge and no recall button
    expect(screen.queryByText('Queued')).not.toBeInTheDocument()
    expect(screen.queryByText('Steering')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /recall/i })).not.toBeInTheDocument()

    // Normal sent-message copy action is rendered
    expect(screen.getByRole('button', { name: /Copy/i })).toBeInTheDocument()
  })
})

describe('MessageItem hover exact timestamp', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN')
  })

  it('formats timestamps strictly as YYYY-MM-DD HH:mm:ss with zero padding', () => {
    const sample = new Date(2026, 11, 9, 23, 2, 23).getTime()
    const midnight = new Date(2026, 0, 5, 0, 7, 9).getTime()

    expect(formatExactDateTime(sample)).toBe('2026-12-09 23:02:23')
    expect(formatExactDateTime(midnight)).toBe('2026-01-05 00:07:09')
    expect(formatExactDateTime(Number.NaN)).toBe('')
    expect(formatExactDateTime(Number.POSITIVE_INFINITY)).toBe('')
  })

  it('renders hover bottom-right exact timestamp for user message bubbles in both zh-CN and en locales', async () => {
    const sentAt = new Date(2026, 11, 9, 23, 2, 23).getTime()
    const userMsg: DisplayChatMessage = {
      kind: 'message',
      id: 'u-ts-1',
      sessionId: 'bot-sess-ts',
      role: 'user',
      content: 'Check deployment status',
      parts: [{ type: 'text', text: 'Check deployment status' }],
      createdAt: sentAt,
    }

    const { rerender } = render(
      <MessageItem
        isBotSession
        message={userMsg}
        onEditMessage={() => undefined}
      />,
    )

    const timeEl = screen.getByTestId('user-message-timestamp')
    expect(timeEl.tagName).toBe('TIME')
    expect(timeEl).toHaveTextContent('2026-12-09 23:02:23')
    expect(timeEl).toHaveAttribute('dateTime', new Date(sentAt).toISOString())
    const footer = timeEl.parentElement!
    expect(footer.className).toContain('opacity-0')
    expect(footer.className).toContain('group-hover/bubble:opacity-100')
    expect(footer.className).toContain('group-focus-within/bubble:opacity-100')
    // Timestamp stays at the bottom-right after action buttons
    expect(footer.lastElementChild).toBe(timeEl)

    await act(async () => {
      await i18n.changeLanguage('en')
    })
    rerender(
      <MessageItem
        isBotSession
        message={userMsg}
        onEditMessage={() => undefined}
      />,
    )
    expect(screen.getByTestId('user-message-timestamp')).toHaveTextContent('2026-12-09 23:02:23')
  })

  it('renders hover bottom-right exact timestamp for Bot message bubbles preferring completedAt and lastMessageCreatedAt', () => {
    const turnStartedAt = new Date(2026, 11, 9, 23, 0, 0).getTime()
    const botCreatedAt = new Date(2026, 11, 9, 23, 2, 10).getTime()
    const botCompletedAt = new Date(2026, 11, 9, 23, 2, 23).getTime()

    const { rerender } = render(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-ts-1',
            sessionId: 'bot-sess-ts',
            role: 'assistant',
            status: 'done',
            content: 'Deployment succeeded.',
            parts: [{ type: 'text', text: 'Deployment succeeded.' }],
            createdAt: turnStartedAt,
            lastMessageCreatedAt: botCreatedAt,
            completedAt: botCompletedAt,
          }}
        />
      </HostServicesProvider>,
    )

    const bubble = screen.getByTestId('bot-message-bubble')
    const timeEl = screen.getByTestId('bot-message-timestamp')
    expect(bubble).not.toContainElement(timeEl)
    expect(timeEl.tagName).toBe('TIME')
    expect(timeEl).toHaveTextContent('2026-12-09 23:02:23')
    expect(timeEl).toHaveAttribute('dateTime', new Date(botCompletedAt).toISOString())
    const footer = timeEl.parentElement!
    expect(footer.className).toContain('justify-end')
    expect(footer.className).toContain('opacity-0')
    expect(footer.className).toContain('group-hover/bubble:opacity-100')
    expect(footer.className).toContain('group-focus-within/bubble:opacity-100')

    // Falls back to lastMessageCreatedAt when completedAt is absent (e.g. legacy or streaming visible reply)
    rerender(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-ts-1',
            sessionId: 'bot-sess-ts',
            role: 'assistant',
            status: 'streaming',
            content: 'Streaming reply...',
            parts: [{ type: 'text', text: 'Streaming reply...' }],
            createdAt: turnStartedAt,
            lastMessageCreatedAt: botCreatedAt,
          }}
        />
      </HostServicesProvider>,
    )

    expect(screen.getByTestId('bot-message-timestamp')).toHaveTextContent('2026-12-09 23:02:10')
  })

  it('omits bot-message-timestamp on three-dot processing placeholders and non-Bot assistant messages', () => {
    const { rerender } = render(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-bot-pending',
            sessionId: 'bot-sess-ts',
            role: 'assistant',
            status: 'streaming',
            content: '',
            parts: [],
            createdAt: new Date(2026, 11, 9, 23, 2, 23).getTime(),
          }}
        />
      </HostServicesProvider>,
    )

    expect(screen.getByTestId('bot-processing-indicator')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-message-timestamp')).not.toBeInTheDocument()

    rerender(
      <HostServicesProvider services={{} as any}>
        <MessageItem
          compactActivity
          isBotSession={false}
          message={{
            kind: 'message',
            id: 'a-normal-1',
            sessionId: 'normal-sess',
            role: 'assistant',
            status: 'done',
            content: 'Regular response',
            parts: [{ type: 'text', text: 'Regular response' }],
            createdAt: new Date(2026, 11, 9, 23, 2, 23).getTime(),
            completedAt: new Date(2026, 11, 9, 23, 2, 25).getTime(),
          }}
        />
      </HostServicesProvider>,
    )

    expect(screen.queryByTestId('bot-message-timestamp')).not.toBeInTheDocument()
  })

  it('renders hover bottom-right exact timestamp for third-party target=message renderers in Bot sessions', () => {
    const sentAt = new Date(2026, 11, 9, 23, 2, 23).getTime()
    const CustomMessageRenderer = ({ message }: { message: any }) => (
      <div data-testid="custom-plugin-ts-message">{message.content}</div>
    )
    const services = {
      rendererContributions: {
        getChatRenderers: () => [
          {
            id: 'custom-bot-ts-renderer',
            target: 'message',
            priority: 100,
            matches: (msg: any) => msg?.id === 'a-custom-bot-ts',
            component: CustomMessageRenderer,
          },
        ],
        subscribeChatRenderers: () => () => {},
      },
    }

    render(
      <HostServicesProvider services={services as any}>
        <MessageItem
          compactActivity
          isBotSession
          message={{
            kind: 'message',
            id: 'a-custom-bot-ts',
            sessionId: 'bot-sess-custom',
            role: 'assistant',
            status: 'done',
            content: 'Custom Bot card',
            createdAt: sentAt,
            completedAt: sentAt,
            parts: [{ type: 'text', text: 'Custom Bot card' }],
          }}
        />
      </HostServicesProvider>,
    )

    expect(screen.getByTestId('bot-message-timestamp')).toHaveTextContent('2026-12-09 23:02:23')
  })
})

