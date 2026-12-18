import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ClipboardPaste, Copy, Scissors } from 'lucide-react'
import { useTranslation } from 'react-i18next'

const actions = [
    { command: 'cut', icon: Scissors, key: 'X' },
    { command: 'copy', icon: Copy, key: 'C' },
    { command: 'paste', icon: ClipboardPaste, key: 'V' },
] as const

type Command = typeof actions[number]['command']
interface InputMenu {
    target: HTMLElement
    x: number
    y: number
    enabled: Record<Command, boolean>
}

function textField(node: EventTarget | null) {
    if (!(node instanceof Element)) return
    const field = node.closest<HTMLElement>('input, textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]')
    if (!field || field.matches(':disabled, [aria-disabled="true"]')) return
    if (field instanceof HTMLInputElement && !['text', 'search', 'url', 'tel', 'email', 'number', 'password'].includes(field.type)) return
    return field
}

function hasSelection(field: HTMLElement): boolean {
    const selection = document.getSelection()
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
        if (field instanceof HTMLInputElement && field.type === 'password') return false
        // Numeric and email inputs do not expose selectionStart in Chromium.
        if (field.selectionStart === null) return document.activeElement === field && !!selection?.toString()
        return field.selectionStart !== field.selectionEnd
    }
    if (!selection?.rangeCount || selection.isCollapsed || !field.contains(selection.anchorNode) || !field.contains(selection.focusNode)) return false
    // Range includes selected non-editable tokens; zero-width caret placeholders alone are not text.
    return /[^\u200b]/.test(selection.getRangeAt(0).toString())
}

function permissions(field: HTMLElement) {
    const selected = hasSelection(field)
    const writable = !field.matches('[readonly], [aria-readonly="true"]')
    return { cut: writable && selected, copy: selected, paste: writable }
}

async function readClipboard(field: HTMLElement): Promise<DataTransfer> {
    const data = new DataTransfer()
    if (field.hasAttribute('contenteditable') && navigator.clipboard.read) {
        const [item] = await navigator.clipboard.read()
        for (const type of ['text/plain', 'text/html']) {
            if (item?.types.includes(type)) data.setData(type, await (await item.getType(type)).text())
        }
    } else {
        data.setData('text/plain', await navigator.clipboard.readText())
    }
    return data
}

async function pasteText(field: HTMLElement) {
    // Browsers may block the native paste command. Keep the original editor's paste and undo handlers.
    const controller = new AbortController()
    const { signal } = controller
    for (const type of ['blur', 'input', 'keydown', 'pointerdown']) {
        field.addEventListener(type, () => controller.abort(), { signal })
    }
    try {
        const clipboardData = await readClipboard(field)
        if (signal.aborted || document.activeElement !== field || !textField(field) || !permissions(field).paste) return
        const text = clipboardData.getData('text/plain')
        if (!text) throw new Error('No plain text available')
        const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
        if (field.dispatchEvent(paste) && document.activeElement === field && !document.execCommand('insertText', false, text)) {
            throw new Error('Text insertion unavailable')
        }
    } catch (error) {
        if (!signal.aborted) throw error
    } finally {
        controller.abort()
    }
}

export function InputContextMenu() {
    const { t } = useTranslation()
    const [menu, setMenu] = useState<InputMenu | null>(null)
    const [shortcut, setShortcut] = useState('')
    const menuRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        const open = (event: MouseEvent) => {
            const target = textField(event.target)
            if (!target || event.defaultPrevented) return
            event.preventDefault()
            event.stopPropagation()
            target.focus({ preventScroll: true })
            setShortcut('')
            setMenu({ target, x: event.clientX, y: event.clientY, enabled: permissions(target) })
        }
        document.addEventListener('contextmenu', open, true)
        return () => document.removeEventListener('contextmenu', open, true)
    }, [])

    useEffect(() => {
        if (!shortcut) return
        const timer = window.setTimeout(() => setShortcut(''), 3200)
        return () => window.clearTimeout(timer)
    }, [shortcut])

    useLayoutEffect(() => {
        const element = menuRef.current
        if (!menu || !element) return
        const { width, height } = element.getBoundingClientRect()
        element.style.left = Math.max(4, Math.min(menu.x, window.innerWidth - width - 4)) + 'px'
        element.style.top = Math.max(4, Math.min(menu.y, window.innerHeight - height - 4)) + 'px'
        const close = () => setMenu(null)
        const controller = new AbortController()
        const { signal } = controller
        menu.target.addEventListener('blur', close, { signal })
        window.addEventListener('blur', close, { signal })
        window.addEventListener('resize', close, { signal })
        window.addEventListener('scroll', (event) => {
            if (event.target instanceof Node && event.target.contains(menu.target)) close()
        }, { capture: true, signal })
        // Keep popover outside-click handlers and inline blur-to-save logic away from menu clicks.
        window.addEventListener('pointerdown', (event) => {
            if (element.contains(event.target as Node)) event.stopPropagation()
            else close()
        }, { capture: true, signal })
        window.addEventListener('mousedown', (event) => {
            if (!element.contains(event.target as Node)) return
            event.preventDefault()
            event.stopPropagation()
        }, { capture: true, signal })
        const buttons = Array.from(element.querySelectorAll<HTMLButtonElement>('button:enabled'))
        let active = -1
        window.addEventListener('keydown', (event) => {
            const { key } = event
            if (key === 'Escape' || key === 'Enter' || key === 'ArrowUp' || key === 'ArrowDown') {
                event.preventDefault()
                event.stopPropagation()
                if (key === 'Enter') buttons[active]?.click()
                if ((key === 'ArrowUp' || key === 'ArrowDown') && buttons.length) {
                    buttons[active]?.removeAttribute('data-active')
                    const next = key === 'ArrowDown' ? active + 1 : active <= 0 ? buttons.length - 1 : active - 1
                    active = next % buttons.length
                    buttons[active].setAttribute('data-active', '')
                    return
                }
            }
            close()
        }, { capture: true, signal })
        return () => controller.abort()
    }, [menu])

    async function execute(field: HTMLElement, command: Command, key: string) {
        setMenu(null)
        if (document.activeElement !== field || !textField(field) || !permissions(field)[command]) return
        try {
            // Native editing commands preserve the selection, clipboard formats and undo history.
            if (document.execCommand?.(command)) return
            if (command === 'paste') return await pasteText(field)
        } catch {
            // Permission errors must never trigger a destructive manual cut.
        }
        setShortcut((/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+') + key)
    }

    if (shortcut) return createPortal(
        <div role="status" className="fixed bottom-6 right-6 z-[10002] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)] shadow-lg">
            {t('clipboard.useShortcut', { shortcut })}
        </div>, document.body,
    )
    if (!menu) return null

    return createPortal(
        <div
            ref={menuRef}
            role="menu"
            aria-label={t('clipboard.edit')}
            className="fixed z-[10002] min-w-32 select-none rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 shadow-2xl"
            onContextMenu={(event) => event.preventDefault()}
        >
            {actions.map(({ command, icon: Icon, key }) => (
                <button
                    type="button"
                    key={command}
                    role="menuitem"
                    disabled={!menu.enabled[command]}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[var(--text-secondary)] transition-colors data-active:bg-[var(--bg-sidebar-hover)] enabled:hover:bg-[var(--bg-sidebar-hover)] enabled:hover:text-[var(--text-primary)] disabled:opacity-40"
                    onClick={() => void execute(menu.target, command, key)}
                >
                    <Icon className="size-3.5" />
                    {t('clipboard.' + command)}
                </button>
            ))}
        </div>, document.body,
    )
}
