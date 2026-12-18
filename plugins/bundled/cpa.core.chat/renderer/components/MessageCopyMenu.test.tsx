import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostServicesProvider, SKILL_DRAFT_CLIPBOARD_MIME } from '@cpa/plugin-ui'
import i18n from '@/i18n'
import type { DisplayMessage } from '../types.js'
import { MessageList } from './MessageList.js'

function chat({ sessionKey = 's1', isBotSession = false, live = true, reply = 'Final answer', skill = false, compactActivity = true } = {}) {
    const messages: DisplayMessage[] = [
        {
            kind: 'message', id: 'u1', sessionId: sessionKey, role: 'user', createdAt: 1000,
            content: skill ? '$demo test' : 'User prompt',
            skillReferences: skill ? [{ start: 0, name: 'demo' }] : undefined,
        },
        {
            kind: 'message', id: 'a1', sessionId: sessionKey, role: 'assistant', createdAt: 2000,
            content: '', status: live ? 'streaming' : 'done',
            parts: [
                { type: 'text', text: 'First **step**' },
                { type: 'tool_call', name: 'read', id: 't1', args: { path: 'file.ts' }, status: 'done', result: 'internal' },
                { type: 'tool_call', name: 'spawn_agent', id: 't2', args: {}, status: 'done' },
                { type: 'text', text: reply },
            ],
        },
    ]
    return (
        <MessageList
            compactActivity={compactActivity}
            sessionKey={sessionKey}
            messages={messages}
            isRunActive={live}
            isBotSession={isBotSession}
            onEditMessage={vi.fn()}
            onApproveTool={vi.fn()}
            onRejectTool={vi.fn()}
        />
    )
}

function renderChat(options?: Parameters<typeof chat>[0]) {
    const writeClipboard = vi.fn().mockResolvedValue(undefined)
    const services = {
        ui: { writeClipboard, pushToast: vi.fn() },
        rendererContributions: {
            getSlotContributions: (name: string) => name === 'chat.message.subagents'
                ? [{ id: 'test-badge', component: () => <span>Agent badge</span> }]
                : [],
        },
    }
    const view = render(chat(options), {
        wrapper: ({ children }) => <HostServicesProvider services={services as any}>{children}</HostServicesProvider>,
    })
    return { ...view, writeClipboard }
}

function select(start: Node, startOffset: number, end: Node, endOffset: number) {
    const range = document.createRange()
    range.setStart(start, startOffset)
    range.setEnd(end, endOffset)
    document.getSelection()!.removeAllRanges()
    document.getSelection()!.addRange(range)
}

describe('chat message copy menu', () => {
    beforeEach(async () => { await i18n.changeLanguage('en') })
    afterEach(() => document.getSelection()?.removeAllRanges())

    it('copies only the clicked rendered block and keeps the snapshot while streaming', () => {
        const { writeClipboard, rerender, container } = renderChat()
        expect(fireEvent.contextMenu(screen.getByText('step'))).toBe(false)
        expect(container).not.toContainElement(screen.getByRole('menu'))
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
        expect(writeClipboard).toHaveBeenCalledWith('First step')
        expect(screen.queryByRole('menu')).toBeNull()

        fireEvent.contextMenu(screen.getByText('Final answer'))
        const scroller = screen.getByTestId('message-list-scroller')
        Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 800 })
        rerender(chat({ reply: 'Final answer continued' }))
        expect(scroller.scrollTop).toBe(800)
        fireEvent.scroll(scroller)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
        expect(writeClipboard).toHaveBeenLastCalledWith('Final answer')
    })

    it('clips both ends of a selection spanning tools and subagent badges before focus changes', () => {
        const { writeClipboard } = renderChat()
        const first = screen.getByText('step')
        const last = screen.getByText('Final answer')
        select(first.firstChild!, 1, last.firstChild!, 5)
        expect(document.getSelection()!.toString()).toContain('Agent badge')
        fireEvent.contextMenu(last)
        document.getSelection()!.removeAllRanges()
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
        expect(writeClipboard).toHaveBeenCalledWith('tep\n\nFinal')
    })

    it('suppresses native menus on assistant UI without offering to copy system text', () => {
        renderChat()
        for (const element of [screen.getByTestId('turn-header'), screen.getByTestId('tool-activity'), screen.getByText('Agent badge')]) {
            expect(fireEvent.contextMenu(element)).toBe(false)
            expect(screen.queryByRole('menu')).toBeNull()
        }
        fireEvent.contextMenu(screen.getByTestId('user-message-timestamp'))
        expect(screen.queryByRole('menu')).toBeNull()
    })

    it('filters keyboard copy across the entire response and blocks system-only selections', () => {
        renderChat()
        const header = screen.getByTestId('turn-header')
        const last = screen.getByText('Final answer')
        const clipboardData = { setData: vi.fn() }
        select(header, 0, last, 1)
        expect(fireEvent.copy(header, { clipboardData })).toBe(false)
        expect(clipboardData.setData).toHaveBeenCalledWith('text/plain', 'First step\n\nFinal answer')
        const badge = screen.getByText('Agent badge')
        const tool = screen.getByTestId('tool-activity')
        select(tool, 0, badge, 1)
        expect(fireEvent.copy(tool, { clipboardData })).toBe(false)
        expect(clipboardData.setData).toHaveBeenCalledTimes(1)
        const prompt = screen.getByText('User prompt')
        select(prompt, 0, prompt, 1)
        expect(fireEvent.copy(prompt, { clipboardData })).toBe(true)
    })

    it('does not expose standalone system notices through native copy or context menus', () => {
        render(<MessageList compactActivity isCompacting messages={[]} onApproveTool={vi.fn()} onRejectTool={vi.fn()} />)
        const notice = screen.getByTestId('compaction-progress')
        const clipboardData = { setData: vi.fn() }
        select(notice, 0, notice, notice.childNodes.length)
        expect(fireEvent.contextMenu(notice)).toBe(false)
        expect(screen.queryByRole('menu')).toBeNull()
        expect(fireEvent.copy(notice, { clipboardData })).toBe(false)
        expect(clipboardData.setData).not.toHaveBeenCalled()
    })

    it('copies a partial selection in a collapsed answer and leaves code controls alone', () => {
        const { writeClipboard } = renderChat({ live: false, reply: 'Final answer\n\n~~~js\nlet value = 1;\n~~~' })
        const answer = screen.getByText('Final answer')
        select(answer.firstChild!, 6, answer.firstChild!, 12)
        fireEvent.contextMenu(answer)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
        expect(writeClipboard).toHaveBeenCalledWith('answer')
        fireEvent.contextMenu(screen.getByTestId('code-block-copy-btn'))
        expect(screen.queryByRole('menu')).toBeNull()
    })

    it('consumes Escape before the global stop-execution shortcut', () => {
        renderChat()
        const globalShortcut = vi.fn()
        window.addEventListener('keydown', globalShortcut)
        try {
            fireEvent.contextMenu(screen.getByText('Final answer'))
            expect(fireEvent.keyDown(screen.getByRole('menuitem'), { key: 'Escape' })).toBe(false)
            expect(screen.queryByRole('menu')).toBeNull()
            expect(globalShortcut).not.toHaveBeenCalled()
            fireEvent.keyDown(document, { key: 'Escape' })
            expect(globalShortcut).toHaveBeenCalledTimes(1)
        } finally {
            window.removeEventListener('keydown', globalShortcut)
        }
    })

    it('uses the selected textarea fallback on HTTP without the Clipboard API', () => {
        const { writeClipboard } = renderChat()
        const previousExec = document.execCommand
        const copied: string[] = []
        vi.stubGlobal('isSecureContext', false)
        document.execCommand = (command) => {
            const input = document.activeElement
            if (command !== 'copy' || !(input instanceof HTMLTextAreaElement)) return false
            copied.push(input.value.slice(input.selectionStart, input.selectionEnd))
            return true
        }
        try {
            fireEvent.contextMenu(screen.getByText('Final answer'))
            fireEvent.click(screen.getByRole('menuitem'))
            expect(copied).toEqual(['Final answer'])
            expect(writeClipboard).not.toHaveBeenCalled()
        } finally {
            document.execCommand = previousExec
            vi.unstubAllGlobals()
        }
    })

    it('copies a formula once and separates table cells when selecting rendered Markdown', () => {
        const { writeClipboard } = renderChat({ live: false, reply: '$$x+1$$\n\n| A | B |\n| --- | --- |\n| 1 | 2 |' })
        const header = screen.getByTestId('turn-header')
        const table = screen.getByRole('table')
        select(header, 0, table, table.childNodes.length)
        fireEvent.contextMenu(table)
        fireEvent.click(screen.getByRole('menuitem'))
        expect(writeClipboard).toHaveBeenCalledWith('x+1\nA\tB\n1\t2')
        document.getSelection()!.removeAllRanges()
        fireEvent.contextMenu(table)
        fireEvent.click(screen.getByRole('menuitem'))
        expect(writeClipboard).toHaveBeenNthCalledWith(2, 'x+1\nA\tB\n1\t2')
    })

    it('dismisses on outside interaction, user scroll and session changes', () => {
        const { rerender, writeClipboard } = renderChat()
        const scroller = screen.getByTestId('message-list-scroller')
        for (const close of [
            () => fireEvent.pointerDown(document.body),
            () => fireEvent.scroll(scroller, { target: { scrollTop: 80 } }),
            () => rerender(chat({ sessionKey: 's2' })),
        ]) {
            fireEvent.contextMenu(screen.getByText('Final answer'))
            expect(screen.getByRole('menu')).toBeInTheDocument()
            close()
            expect(screen.queryByRole('menu')).toBeNull()
        }
        expect(writeClipboard).not.toHaveBeenCalled()
    })

    it.each([false, true])('copies the user bubble or its selection without actions (Bot: %s)', (isBotSession) => {
        const { writeClipboard } = renderChat({ isBotSession, live: false })
        const prompt = screen.getByText('User prompt')
        expect(fireEvent.contextMenu(prompt)).toBe(false)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
        expect(writeClipboard).toHaveBeenCalledWith('User prompt')
        select(prompt.firstChild!, 5, prompt.firstChild!, 11)
        fireEvent.contextMenu(prompt)
        fireEvent.click(screen.getByRole('menuitem'))
        expect(writeClipboard).toHaveBeenLastCalledWith('prompt')
    })

    it('copies the skill command instead of the chip display name', () => {
        const { writeClipboard } = renderChat({ skill: true })
        fireEvent.contextMenu(screen.getByTestId('composer-skill-chip'))
        fireEvent.click(screen.getByRole('menuitem'))
        expect(writeClipboard).toHaveBeenCalledWith('$demo test')
    })

    it.each([true, false])('includes skill references in a copied prompt (cross-block selection: %s)', (crossBlock) => {
        renderChat({ skill: true })
        const prompt = screen.getByTestId('user-skill-chip')
        if (crossBlock) select(prompt, 0, screen.getByText('step').firstChild!, 4)
        const previousExec = document.execCommand
        const data = new Map<string, string>()
        document.execCommand = () => {
            fireEvent.copy(document.querySelector('textarea')!, { clipboardData: { setData: (type: string, value: string) => data.set(type, value) } })
            return true
        }
        try {
            fireEvent.contextMenu(prompt)
            fireEvent.click(screen.getByRole('menuitem'))
            expect(data.get('text/plain')).toBe(crossBlock ? '$demo test\n\nFirst step' : '$demo test')
            expect(JSON.parse(data.get(SKILL_DRAFT_CLIPBOARD_MIME)!).parts[0]).toMatchObject({ type: 'skill', name: 'demo' })
        } finally {
            document.execCommand = previousExec
        }
    })

    it.each([true, false])('copies Bot reply text without its timestamp or controls (compact: %s)', (compactActivity) => {
        const { writeClipboard } = renderChat({ isBotSession: true, live: false, compactActivity })
        const answer = screen.getByText(/Final answer/)
        expect(fireEvent.contextMenu(answer)).toBe(false)
        fireEvent.click(screen.getByRole('menuitem'))
        // Bot rendering joins text around hidden tools into a single Markdown block.
        expect(writeClipboard).toHaveBeenCalledWith(expect.stringMatching(/^First step\n+Final answer$/))
        select(answer.firstChild!, 0, answer.firstChild!, 5)
        fireEvent.contextMenu(answer)
        fireEvent.click(screen.getByRole('menuitem'))
        expect(writeClipboard).toHaveBeenLastCalledWith('Final')
    })

    it('copies the Bot reply from the bubble padding but not from the timestamp', () => {
        const { writeClipboard } = renderChat({ isBotSession: true, live: false })
        const bubble = screen.getByTestId('bot-message-bubble')
        fireEvent.contextMenu(bubble)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }))
        expect(writeClipboard).toHaveBeenCalledWith(expect.stringMatching(/^First step\n+Final answer$/))

        const answer = screen.getByText('Final answer')
        select(answer.firstChild!, 6, answer.firstChild!, 12)
        fireEvent.contextMenu(bubble)
        fireEvent.click(screen.getByRole('menuitem'))
        expect(writeClipboard).toHaveBeenLastCalledWith('answer')
        fireEvent.contextMenu(screen.getByTestId('bot-message-timestamp'))
        expect(screen.queryByRole('menu')).toBeNull()
    })

    it('does not offer copy on a status-only Bot bubble', () => {
        render(
            <MessageList
                isBotSession
                isBuildingSystemPrompt
                messages={[{ kind: 'message', id: 'u1', sessionId: 's1', role: 'user', content: 'Prompt', createdAt: 1000 }]}
                onApproveTool={vi.fn()}
                onRejectTool={vi.fn()}
            />,
        )
        const bubble = screen.getByTestId('bot-message-bubble')
        fireEvent.contextMenu(bubble)
        expect(screen.queryByRole('menu')).toBeNull()
        select(screen.getByText('Prompt'), 0, bubble, bubble.childNodes.length)
        fireEvent.contextMenu(bubble)
        expect(screen.queryByRole('menu')).toBeNull()
    })

    it('keeps only selected message text across user actions, headers and tools', () => {
        const { writeClipboard } = renderChat()
        const prompt = screen.getByText('User prompt')
        const answer = screen.getByText('Final answer')
        select(prompt.firstChild!, 5, answer.firstChild!, 5)
        fireEvent.contextMenu(prompt)
        fireEvent.click(screen.getByRole('menuitem'))
        expect(writeClipboard).toHaveBeenCalledWith('prompt\n\nFirst step\n\nFinal')
    })

    it('leaves the history editor to the input menu', () => {
        renderChat({ live: false })
        fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
        const input = screen.getByTestId('message-edit-input')
        expect(fireEvent.contextMenu(input)).toBe(true)
        expect(screen.queryByRole('menu')).toBeNull()
    })
})
