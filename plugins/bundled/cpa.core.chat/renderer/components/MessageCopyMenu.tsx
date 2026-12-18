import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { SkillTrigger } from '@cpa/plugin-api'
import {
    Copy, formatSkillDraftForClipboard, readSkillDraftParts, skillDraftHasChip,
    type SkillDraftPart, useHostServices, useSettings, useTranslation, useWorkspaceVisible,
    writeSkillDraftClipboard,
} from '@cpa/plugin-ui'
import { copySkillPartsToClipboard, copyTextToClipboard } from './MessageItem.js'

interface CopyMenuState {
    x: number
    y: number
    parts: SkillDraftPart[]
    trigger: SkillTrigger
}

const EDITABLE = 'input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
const USER_TURN = '[data-user-turn]'

function selectionRange(): Range | undefined {
    const selection = document.getSelection()
    if (selection?.rangeCount && !selection.isCollapsed) return selection.getRangeAt(0)
}

function blockParts(block: HTMLElement, selection?: Range): SkillDraftPart[] {
    const range = document.createRange()
    range.selectNodeContents(block)
    if (selection && block.contains(selection.startContainer)) {
        range.setStart(selection.startContainer, selection.startOffset)
    }
    if (selection && block.contains(selection.endContainer)) {
        range.setEnd(selection.endContainer, selection.endOffset)
    }
    if (block.dataset.messageText === 'skills') {
        if (!selection) return readSkillDraftParts(block)
        const fragment = document.createElement('div')
        fragment.append(range.cloneContents())
        return readSkillDraftParts(fragment)
    }
    const text = renderedText(block, range, !!selection)
    return text ? [{ type: 'text', text }] : []
}

function renderedText(block: HTMLElement, range: Range, selection: boolean): string {
    if (!block.querySelector('.katex, table')) {
        return selection ? range.toString() : block.innerText ?? range.toString()
    }

    // KaTeX renders both MathML and HTML. Keep a single expression and preserve table boundaries.
    const fragment = range.cloneContents()
    for (const math of fragment.querySelectorAll('.katex')) {
        const source = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent
        if (source) math.replaceWith(source)
    }
    for (const cell of fragment.querySelectorAll('th + th, td + td')) cell.before('\t')
    for (const row of fragment.querySelectorAll('tr + tr, thead + tbody')) row.before('\n')
    return fragment.textContent ?? ''
}

// Clip each block separately: a single range can span tool rows, badges and other turns.
function messageParts(root: Element, selection?: Range): SkillDraftPart[] {
    const chunks: SkillDraftPart[] = []
    for (const block of root.querySelectorAll<HTMLElement>('[data-message-text]')) {
        if (selection && !selection.intersectsNode(block)) continue
        const parts = blockParts(block, selection)
        if (!parts.length) continue
        if (chunks.length) chunks.push({ type: 'text', text: '\n\n' })
        chunks.push(...parts)
    }
    return chunks
}

interface MessageCopyMenuProps {
    scrollerRef: RefObject<HTMLElement | null>
    lastKnownScrollTopRef: RefObject<number>
}

export function MessageCopyMenu({ scrollerRef, lastKnownScrollTopRef }: MessageCopyMenuProps) {
    const { t } = useTranslation()
    const services = useHostServices()
    const visible = useWorkspaceVisible()
    const trigger = useSettings().skills?.trigger ?? '$'
    const [menu, setMenu] = useState<CopyMenuState | null>(null)
    const menuRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        const root = scrollerRef.current
        if (!root || !visible) {
            setMenu(null)
            return
        }
        const onContextMenu = (event: MouseEvent) => {
            const target = event.target
            if (!(target instanceof Element) || target.closest(EDITABLE)) return
            event.preventDefault()
            const block = target.closest<HTMLElement>('[data-message-text]')
            // Only the bubble padding falls back to its text blocks, never status rows or controls.
            const isBubblePadding = target.hasAttribute('data-message-bubble') && !!target.querySelector('[data-message-text]')
            if ((!block && !isBubblePadding) || target.closest('button')) {
                setMenu(null)
                return
            }
            const selection = selectionRange()
            const parts = selection?.intersectsNode(block ?? target)
                ? messageParts(root, selection)
                : block ? blockParts(block) : messageParts(target)
            setMenu(parts.length ? { x: event.clientX, y: event.clientY, parts, trigger } : null)
        }
        const onCopy = (event: ClipboardEvent) => {
            if (event.defaultPrevented || (event.target instanceof Element && event.target.closest(EDITABLE))) return
            const selection = selectionRange()
            if (!selection?.intersectsNode(root)) return
            const ancestor = selection.commonAncestorContainer
            const element = ancestor instanceof Element ? ancestor : ancestor.parentElement
            if (element?.closest(USER_TURN)) return
            event.preventDefault()
            const parts = messageParts(root, selection)
            if (parts.length && event.clipboardData) writeSkillDraftClipboard(event.clipboardData, parts, trigger)
        }
        root.addEventListener('contextmenu', onContextMenu)
        document.addEventListener('copy', onCopy)
        return () => {
            root.removeEventListener('contextmenu', onContextMenu)
            document.removeEventListener('copy', onCopy)
        }
    }, [scrollerRef, visible, trigger])

    useLayoutEffect(() => {
        const element = menuRef.current
        if (!element || !menu) return
        const { width, height } = element.getBoundingClientRect()
        element.style.left = Math.max(4, Math.min(menu.x, window.innerWidth - width - 4)) + 'px'
        element.style.top = Math.max(4, Math.min(menu.y, window.innerHeight - height - 4)) + 'px'
        element.querySelector('button')?.focus({ preventScroll: true })

        const close = () => setMenu(null)
        const controller = new AbortController()
        const { signal } = controller
        document.addEventListener('pointerdown', (event) => {
            if (!element.contains(event.target as Node)) close()
        }, { signal, capture: true })
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                close()
            } else if (event.key === 'Tab') {
                close()
            }
        }, { signal })
        window.addEventListener('scroll', (event) => {
            // The list records automatic scrolls synchronously, before the scroll event reaches capture.
            const scroller = scrollerRef.current
            if (event.target === scroller && scroller?.scrollTop === lastKnownScrollTopRef.current) return
            close()
        }, { signal, capture: true })
        window.addEventListener('resize', close, { signal })
        window.addEventListener('blur', close, { signal })
        return () => controller.abort()
    }, [menu, scrollerRef, lastKnownScrollTopRef])

    if (!menu || !visible) return null

    const copy = async () => {
        setMenu(null)
        try {
            if (!skillDraftHasChip(menu.parts) || !copySkillPartsToClipboard(menu.parts, menu.trigger)) {
                await copyTextToClipboard(formatSkillDraftForClipboard(menu.parts, menu.trigger), services)
            }
            services?.ui?.pushToast(t('message.copySuccess'))
        } catch {
            services?.ui?.pushToast(t('message.copyFailed'))
        }
    }

    return createPortal(
        <div
            ref={menuRef}
            role="menu"
            aria-label={t('message.copy')}
            className="fixed z-[70] min-w-32 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 shadow-2xl select-none"
            onContextMenu={(event) => event.preventDefault()}
        >
            <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)] focus-visible:bg-[var(--bg-sidebar-hover)] focus-visible:outline-none"
                onClick={() => void copy()}
            >
                <Copy className="size-3.5" />
                {t('message.copy')}
            </button>
        </div>,
        document.body,
    )
}
