import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SkillDraftEditor } from '@cpa/plugin-ui'
import { App } from '@/app/App'
import i18n from '@/i18n'

vi.mock('@/app/router', () => ({ router: {} }))
vi.mock('@tanstack/react-router', () => ({ RouterProvider: () => null }))

const command = document.execCommand
const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const item = (name: string) => screen.getByRole('menuitem', { name })

function mockReadText(readText: () => Promise<string>) {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } })
    vi.stubGlobal('DataTransfer', class extends Map<string, string> {
        setData(type: string, value: string) { this.set(type, value) }
        getData(type: string) { return this.get(type) ?? '' }
    })
    vi.stubGlobal('ClipboardEvent', class extends Event {
        clipboardData: DataTransfer | null
        constructor(type: string, options: ClipboardEventInit) {
            super(type, options)
            this.clipboardData = options.clipboardData ?? null
        }
    })
}

describe('application input context menu', () => {
    beforeEach(async () => {
        await i18n.changeLanguage('en')
        render(<App />)
    })
    afterEach(() => {
        document.execCommand = command
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
        else Reflect.deleteProperty(navigator, 'clipboard')
        vi.unstubAllGlobals()
        document.getSelection()?.removeAllRanges()
    })

    it('keeps cut and copy visible but disabled without a selection, including numeric inputs', () => {
        render(<><input defaultValue="draft" /><textarea defaultValue="hi" /><input type="number" defaultValue="23" /></>)
        for (const input of document.querySelectorAll('input, textarea')) {
            expect(fireEvent.contextMenu(input)).toBe(false)
            expect(item('Cut')).toBeDisabled()
            expect(item('Copy')).toBeDisabled()
            expect(item('Paste')).toBeEnabled()
            fireEvent.pointerDown(document.body)
            expect(screen.queryByRole('menu')).toBeNull()
        }
    })

    it.each(['Cut', 'Copy', 'Paste'])('runs %s on the focused selection without blurring an inline editor', (action) => {
        render(<textarea defaultValue="one two" />)
        const input = screen.getByRole<HTMLTextAreaElement>('textbox')
        input.focus()
        input.setSelectionRange(4, 7)
        const commands: string[] = []
        document.execCommand = (name) => {
            if (document.activeElement === input) commands.push(name + ':' + input.value.slice(input.selectionStart, input.selectionEnd))
            return true
        }
        fireEvent.contextMenu(input)
        const button = item(action)
        expect(button).toBeEnabled()
        expect(fireEvent.mouseDown(button)).toBe(false)
        fireEvent.click(button)
        expect(commands).toEqual([action.toLowerCase() + ':two'])
        expect(screen.queryByRole('menu')).toBeNull()
    })

    it('allows only copy for read-only selections, protects masked passwords and ignores non-text controls', () => {
        render(<><input readOnly defaultValue="readonly" /><input type="password" defaultValue="secret" /><input type="checkbox" /><textarea disabled /></>)
        const [readonly, password, checkbox] = document.querySelectorAll('input')
        readonly.select()
        fireEvent.contextMenu(readonly)
        expect(item('Copy')).toBeEnabled()
        expect(item('Cut')).toBeDisabled()
        expect(item('Paste')).toBeDisabled()
        password.select()
        fireEvent.contextMenu(password)
        expect(item('Copy')).toBeDisabled()
        expect(item('Cut')).toBeDisabled()
        expect(item('Paste')).toBeEnabled()
        fireEvent.pointerDown(document.body)
        expect(fireEvent.contextMenu(checkbox)).toBe(true)
        expect(fireEvent.contextMenu(document.querySelector('textarea')!)).toBe(true)
        expect(screen.queryByRole('menu')).toBeNull()
    })

    it('routes browser paste through the real composer and history editor, replacing only the selection', async () => {
        mockReadText(async () => 'new')
        const onChange = vi.fn()
        render(<SkillDraftEditor value="old draft" onChange={onChange} />)
        const editor = screen.getByRole('textbox')
        editor.focus()
        const text = editor.firstChild!
        document.getSelection()!.setBaseAndExtent(text, 0, text, 3)
        fireEvent.contextMenu(editor)
        expect(item('Copy')).toBeEnabled()
        expect(item('Cut')).toBeEnabled()
        fireEvent.click(item('Paste'))
        await waitFor(() => expect(editor).toHaveTextContent('new draft'))
        expect(onChange).toHaveBeenCalledWith('new draft', 3)
    })

    it.each(['Cut', 'Copy'])('round-trips marked skill chips through browser %s without interpreting literal tokens', async (action) => {
        const skills = [{ name: 'demo' }]
        render(<>
            <SkillDraftEditor value="/skill:demo $demo" references={[{ start: 12, name: 'demo' }]} trigger="/" skills={skills} onChange={vi.fn()} />
            <SkillDraftEditor value="" trigger="#" skills={skills} onChange={vi.fn()} />
        </>)
        const [source, destination] = screen.getAllByRole('textbox')
        const data = new Map<string, string>()
        const clipboardData = { setData: (type: string, value: string) => data.set(type, value) }
        document.execCommand = (name) => {
            if (name === 'paste') return false
            if (name === 'cut') fireEvent.cut(source, { clipboardData })
            else fireEvent.copy(source, { clipboardData })
            return true
        }
        mockReadText(async () => data.get('text/plain')!)
        // The async Clipboard API exposes HTML and text but not DataTransfer custom types in Chromium.
        Object.assign(navigator.clipboard, { read: async () => [{
            types: ['text/plain', 'text/html'].filter((type) => data.has(type)),
            getType: async (type: string) => new Blob([data.get(type)!]),
        }] })
        source.focus()
        document.getSelection()!.selectAllChildren(source)
        const chip = source.querySelector('[data-skill-name]')!
        fireEvent.mouseDown(chip, { button: 2 })
        fireEvent.contextMenu(chip)
        fireEvent.click(item(action))
        expect(data.get('text/plain')).toBe('/skill:demo /skill:demo')
        if (action === 'Cut') expect(source.querySelector('[data-skill-name]')).toBeNull()
        destination.focus()
        document.getSelection()!.collapse(destination, 0)
        fireEvent.contextMenu(destination)
        fireEvent.click(item('Paste'))
        await waitFor(() => expect(destination.querySelectorAll('[data-skill-name]')).toHaveLength(1))
        expect(destination.textContent).toContain('/skill:demo ')
    })

    it('ignores other selections and consumes Escape before the editor can cancel editing', () => {
        const cancel = vi.fn()
        render(<><p>outside</p><div contentEditable suppressContentEditableWarning onKeyDown={cancel}><span>inside</span></div></>)
        const outside = screen.getByText('outside')
        document.getSelection()!.selectAllChildren(outside)
        const child = screen.getByText('inside')
        fireEvent.contextMenu(child)
        expect(item('Copy')).toBeDisabled()
        expect(item('Cut')).toBeDisabled()
        expect(fireEvent.keyDown(child, { key: 'Escape' })).toBe(false)
        expect(cancel).not.toHaveBeenCalled()
        expect(screen.queryByRole('menu')).toBeNull()
    })

    it('does not count an editor caret placeholder as selected text', () => {
        render(<div contentEditable suppressContentEditableWarning role="textbox">{'\u200b'}</div>)
        const field = screen.getByRole('textbox')
        field.focus()
        document.getSelection()!.selectAllChildren(field)
        fireEvent.contextMenu(field)
        expect(item('Cut')).toBeDisabled()
        expect(item('Copy')).toBeDisabled()
    })

    it('navigates past disabled commands without submitting or blurring an editor', () => {
        const onKeyDown = vi.fn()
        render(<input onKeyDown={onKeyDown} />)
        const input = screen.getByRole('textbox')
        document.execCommand = vi.fn(() => true)
        fireEvent.contextMenu(input)
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(input).toHaveFocus()
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(onKeyDown).not.toHaveBeenCalled()
        expect(document.execCommand).toHaveBeenCalledWith('paste')
        expect(screen.queryByRole('menu')).toBeNull()
    })

    it('does not paste a delayed read into a different field', async () => {
        let complete!: (text: string) => void
        mockReadText(() => new Promise((resolve) => { complete = resolve }))
        render(<><input /><input /></>)
        const [first, second] = document.querySelectorAll('input')
        const paste = vi.fn()
        first.addEventListener('paste', paste)
        second.addEventListener('paste', paste)
        document.execCommand = vi.fn(() => false)
        fireEvent.contextMenu(first)
        fireEvent.click(item('Paste'))
        second.focus()
        await act(async () => complete('unrelated'))
        expect(paste).not.toHaveBeenCalled()
        expect(document.execCommand).not.toHaveBeenCalledWith('insertText', false, 'unrelated')
    })

    it('ignores a rejected paste after another menu has opened', async () => {
        let reject!: (reason: Error) => void
        mockReadText(() => new Promise((_, fail) => { reject = fail }))
        render(<><input /><input /></>)
        const [first, second] = document.querySelectorAll('input')
        fireEvent.contextMenu(first)
        fireEvent.click(item('Paste'))
        fireEvent.contextMenu(second)
        await act(async () => reject(new Error('denied')))
        expect(screen.queryByRole('status')).toBeNull()
        expect(item('Paste')).toBeEnabled()
    })

    it('offers a localized shortcut when browser clipboard access is denied', async () => {
        await act(async () => { await i18n.changeLanguage('zh-CN') })
        mockReadText(async () => { throw new Error('denied') })
        render(<input defaultValue="intact" />)
        const input = screen.getByRole('textbox')
        fireEvent.contextMenu(input)
        expect(item('剪切')).toBeDisabled()
        expect(item('复制')).toBeDisabled()
        fireEvent.click(item('粘贴'))
        expect(await screen.findByRole('status')).toHaveTextContent(/Ctrl\+V|⌘V/)
        expect(input).toHaveValue('intact')
    })
})
