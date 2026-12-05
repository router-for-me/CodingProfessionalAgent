import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type MouseEvent,
    type PointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, X, ZoomIn, ZoomOut } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from './cn.js'
import { useWorkspaceVisible } from './WorkspaceVisibility.js'

export interface PreviewImageItem {
    id?: string
    src: string
    alt: string
    caption?: string
}

export interface ImagePreviewOverlayProps {
    /** Single-image source shorthand when images is not provided. */
    src?: string
    /** Single-image alt text shorthand when images is not provided. */
    alt?: string
    /** Optional gallery list; takes precedence over src/alt when non-empty. */
    images?: readonly PreviewImageItem[]
    /** Initial image index when rendering a gallery (default: 0). */
    initialIndex?: number
    /** Optional callback notified when the active gallery index changes. */
    onIndexChange?: (index: number) => void
    onClose: () => void
    /** Optional data-testid for the dialog root. */
    testId?: string
}

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4
const ZOOM_STEP = 0.25
const DOUBLE_CLICK_ZOOM = 2

const FOCUSABLE_SELECTOR = [
    'button:not([disabled])',
    '[href]',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
].join(', ')

function clampZoom(value: number): number {
    const rounded = Math.round(value * 100) / 100
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, rounded))
}

function clampIndex(index: number, length: number): number {
    if (length <= 0) return 0
    if (!Number.isFinite(index)) return 0
    return Math.min(length - 1, Math.max(0, Math.trunc(index)))
}

interface SelectionState {
    index: number
    key: string | undefined
}

function itemKey(item: PreviewImageItem | undefined): string | undefined {
    if (!item) return undefined
    return item.id ?? item.src
}

function resolveSelection(
    items: readonly PreviewImageItem[],
    selection: SelectionState,
): SelectionState {
    if (items.length === 0) {
        return { index: 0, key: undefined }
    }
    const clampedCurrent = clampIndex(selection.index, items.length)
    // Check the current slot first so duplicate images sharing the same src without unique ids keep their position.
    if (selection.key !== undefined && itemKey(items[clampedCurrent]) === selection.key) {
        return { index: clampedCurrent, key: selection.key }
    }
    if (selection.key !== undefined) {
        const foundIdx = items.findIndex((item) => itemKey(item) === selection.key)
        if (foundIdx !== -1) {
            return { index: foundIdx, key: selection.key }
        }
    }
    return { index: clampedCurrent, key: itemKey(items[clampedCurrent]) }
}

/**
 * Full-viewport lightbox modal for inspecting enlarged images above all workspace UI.
 * Supports zoom controls, mouse wheel zoom, double-click zoom toggle, drag-to-pan when zoomed,
 * multi-image navigation, Escape/backdrop dismissal, and strict modal focus trapping.
 */
export function ImagePreviewOverlay({
    src,
    alt,
    images,
    initialIndex = 0,
    onIndexChange,
    onClose,
    testId = 'image-preview-overlay',
}: ImagePreviewOverlayProps) {
    const { t } = useTranslation()
    const workspaceVisible = useWorkspaceVisible()

    const items = useMemo<readonly PreviewImageItem[]>(() => {
        if (images && images.length > 0) {
            return images
        }
        if (typeof src === 'string' && src.length > 0) {
            return [{ src, alt: alt ?? '' }]
        }
        return []
    }, [alt, images, src])

    const normalizedInitialIndex = Number.isFinite(initialIndex) ? Math.trunc(initialIndex) : 0
    const [prevInitialIndex, setPrevInitialIndex] = useState(normalizedInitialIndex)
    const [selection, setSelection] = useState<SelectionState>(() => {
        const idx = clampIndex(normalizedInitialIndex, items.length)
        return { index: idx, key: itemKey(items[idx]) }
    })

    // Resolve the active item synchronously during render so reorders keep the displayed image and its zoom/pan state intact.
    let effectiveSelection = selection
    if (!Object.is(prevInitialIndex, normalizedInitialIndex)) {
        const nextIdx = clampIndex(normalizedInitialIndex, items.length)
        effectiveSelection = { index: nextIdx, key: itemKey(items[nextIdx]) }
        setPrevInitialIndex(normalizedInitialIndex)
        if (
            effectiveSelection.index !== selection.index ||
            effectiveSelection.key !== selection.key
        ) {
            setSelection(effectiveSelection)
        }
    } else {
        const resolved = resolveSelection(items, selection)
        if (resolved.index !== selection.index || resolved.key !== selection.key) {
            effectiveSelection = resolved
            setSelection(resolved)
        }
    }

    const [scale, setScale] = useState(1)
    const [offset, setOffset] = useState({ x: 0, y: 0 })
    const [dragging, setDragging] = useState(false)

    const safeIndex = clampIndex(effectiveSelection.index, items.length)
    const current = items[safeIndex]
    const hasMultiple = items.length > 1
    const currentSrc = current?.src
    const currentIdentity = itemKey(current)

    const dialogRef = useRef<HTMLDivElement>(null)
    const closeButtonRef = useRef<HTMLButtonElement>(null)
    const onCloseRef = useRef(onClose)
    const onIndexChangeRef = useRef(onIndexChange)
    const latestRef = useRef<{ items: readonly PreviewImageItem[]; index: number }>({
        items,
        index: safeIndex,
    })
    const prevSyncedInitialIndexRef = useRef(normalizedInitialIndex)
    const lastNotifiedIndexRef = useRef(safeIndex)
    const prevDisplayedRef = useRef<{ identity: string | undefined; src: string | undefined }>({
        identity: currentIdentity,
        src: currentSrc,
    })
    const dragRef = useRef<{
        pointerId: number
        startX: number
        startY: number
        originX: number
        originY: number
    } | null>(null)

    useEffect(() => {
        onCloseRef.current = onClose
        onIndexChangeRef.current = onIndexChange
    })

    useEffect(() => {
        if (items.length === 0) {
            onCloseRef.current()
        }
    }, [items.length])

    useEffect(() => {
        latestRef.current = { items, index: safeIndex }
        if (!Object.is(prevSyncedInitialIndexRef.current, normalizedInitialIndex)) {
            prevSyncedInitialIndexRef.current = normalizedInitialIndex
            lastNotifiedIndexRef.current = safeIndex
            return
        }
        if (items.length > 0 && lastNotifiedIndexRef.current !== safeIndex) {
            lastNotifiedIndexRef.current = safeIndex
            onIndexChangeRef.current?.(safeIndex)
        }
    }, [normalizedInitialIndex, items, safeIndex])

    useEffect(() => {
        if (!workspaceVisible) {
            onCloseRef.current()
        }
    }, [workspaceVisible])

    const resetTransform = useCallback(() => {
        setScale(1)
        setOffset({ x: 0, y: 0 })
        setDragging(false)
        dragRef.current = null
    }, [])

    useEffect(() => {
        if (
            prevDisplayedRef.current.identity !== currentIdentity ||
            prevDisplayedRef.current.src !== currentSrc
        ) {
            prevDisplayedRef.current = { identity: currentIdentity, src: currentSrc }
            resetTransform()
        }
    }, [currentIdentity, currentSrc, resetTransform])

    const applyZoom = useCallback((computeNext: (currentScale: number) => number) => {
        setScale((prev) => {
            const next = clampZoom(computeNext(prev))
            if (next <= 1) {
                setOffset({ x: 0, y: 0 })
            }
            return next
        })
    }, [])

    const zoomIn = useCallback(() => {
        applyZoom((prev) => prev + ZOOM_STEP)
    }, [applyZoom])

    const zoomOut = useCallback(() => {
        applyZoom((prev) => prev - ZOOM_STEP)
    }, [applyZoom])

    const toggleDoubleClickZoom = useCallback(() => {
        setScale((prev) => {
            if (prev > 1) {
                setOffset({ x: 0, y: 0 })
                return 1
            }
            return DOUBLE_CLICK_ZOOM
        })
    }, [])

    const navigateBy = useCallback(
        (delta: number) => {
            const { items: currentItems, index: currentIdx } = latestRef.current
            const count = currentItems.length
            if (count <= 1) return
            const nextIdx = (((currentIdx + delta) % count) + count) % count
            const nextKey = itemKey(currentItems[nextIdx])
            latestRef.current = { items: currentItems, index: nextIdx }
            lastNotifiedIndexRef.current = nextIdx
            setSelection({ index: nextIdx, key: nextKey })
            resetTransform()
            onIndexChangeRef.current?.(nextIdx)
        },
        [resetTransform],
    )

    const goPrev = useCallback(() => {
        navigateBy(-1)
    }, [navigateBy])

    const goNext = useCallback(() => {
        navigateBy(1)
    }, [navigateBy])

    useEffect(() => {
        if (!current || !workspaceVisible) return

        const previousFocus =
            document.activeElement instanceof HTMLElement ? document.activeElement : null
        closeButtonRef.current?.focus()

        const handleFocusIn = (event: FocusEvent) => {
            const container = dialogRef.current
            if (!container) return
            const target = event.target
            if (target instanceof Node && container.contains(target)) return
            const fallback =
                closeButtonRef.current ?? container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
            if (fallback && document.activeElement !== fallback) {
                fallback.focus()
            }
        }

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Tab') {
                event.preventDefault()
                event.stopPropagation()
                const container = dialogRef.current
                if (!container) {
                    closeButtonRef.current?.focus()
                    return
                }
                const focusables = Array.from(
                    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
                )
                if (focusables.length === 0) {
                    closeButtonRef.current?.focus()
                    return
                }
                const active = document.activeElement as HTMLElement | null
                const currentIdx = active ? focusables.indexOf(active) : -1
                if (currentIdx === -1) {
                    ;(closeButtonRef.current ?? focusables[0])?.focus()
                    return
                }
                const nextIdx =
                    (currentIdx + (event.shiftKey ? -1 : 1) + focusables.length) %
                    focusables.length
                focusables[nextIdx]?.focus()
                return
            }

            if (event.key === 'Escape') {
                // Escape must only close the preview, not reach other shortcuts.
                event.preventDefault()
                event.stopPropagation()
                onCloseRef.current()
                return
            }

            // Do not hijack browser/system modifier shortcuts (e.g. Cmd/Ctrl+0, Alt+Arrow).
            if (event.ctrlKey || event.metaKey || event.altKey) return

            if (event.key === 'ArrowLeft' && latestRef.current.items.length > 1) {
                event.preventDefault()
                event.stopPropagation()
                goPrev()
                return
            }

            if (event.key === 'ArrowRight' && latestRef.current.items.length > 1) {
                event.preventDefault()
                event.stopPropagation()
                goNext()
                return
            }

            if (event.key === '+' || event.key === '=') {
                event.preventDefault()
                event.stopPropagation()
                zoomIn()
                return
            }

            if (event.key === '-' || event.key === '_') {
                event.preventDefault()
                event.stopPropagation()
                zoomOut()
                return
            }

            if (event.key === '0') {
                event.preventDefault()
                event.stopPropagation()
                resetTransform()
            }
        }

        const container = dialogRef.current
        const handleWheel = (event: WheelEvent) => {
            if (event.deltaY === 0) return
            event.preventDefault()
            if (event.deltaY < 0) {
                zoomIn()
            } else {
                zoomOut()
            }
        }

        document.addEventListener('focusin', handleFocusIn, true)
        window.addEventListener('keydown', handleKeyDown, true)
        container?.addEventListener('wheel', handleWheel, { passive: false })
        return () => {
            document.removeEventListener('focusin', handleFocusIn, true)
            window.removeEventListener('keydown', handleKeyDown, true)
            container?.removeEventListener('wheel', handleWheel)
            if (previousFocus?.isConnected) {
                previousFocus.focus()
            }
        }
    }, [Boolean(current), workspaceVisible, goPrev, goNext, zoomIn, zoomOut, resetTransform])

    if (typeof document === 'undefined' || !current || !workspaceVisible) {
        return null
    }

    const handleBackdropMouseDown = (event: MouseEvent<HTMLElement>) => {
        if (event.target === event.currentTarget) {
            event.stopPropagation()
            onClose()
        }
    }

    const handleImagePointerDown = (event: PointerEvent<HTMLImageElement>) => {
        if (scale <= 1 || event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture?.(event.pointerId)
        dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: offset.x,
            originY: offset.y,
        }
        setDragging(true)
    }

    const handleImagePointerMove = (event: PointerEvent<HTMLImageElement>) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        setOffset({
            x: drag.originX + (event.clientX - drag.startX),
            y: drag.originY + (event.clientY - drag.startY),
        })
    }

    const endDrag = (event: PointerEvent<HTMLImageElement>) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture?.(event.pointerId)
        }
        dragRef.current = null
        setDragging(false)
    }

    const zoomPercent = Math.round(scale * 100) + '%'
    const displayCaption = current.caption ?? current.alt
    const transformStyle =
        scale === 1 && offset.x === 0 && offset.y === 0
            ? undefined
            : {
                  transform: 'translate3d(' + offset.x + 'px, ' + offset.y + 'px, 0) scale(' + scale + ')',
                  transformOrigin: 'center center',
              }

    return createPortal(
        <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label={current.alt || t('message.previewImage', { defaultValue: 'View image' })}
            data-no-drag=""
            data-testid={testId}
            className="fixed inset-0 z-[80] flex flex-col items-center justify-center bg-black/75 p-4 sm:p-10 font-[inherit] backdrop-blur-xs select-none"
            onMouseDown={handleBackdropMouseDown}
        >
            <button
                ref={closeButtonRef}
                type="button"
                title={t('message.closeImagePreview', { defaultValue: 'Close preview' })}
                aria-label={t('message.closeImagePreview', { defaultValue: 'Close preview' })}
                onClick={onClose}
                className={cn(
                    'absolute top-4 right-4 z-20 flex size-9 items-center justify-center rounded-full cursor-pointer',
                    'border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/95 text-[var(--text-primary)] shadow-md backdrop-blur-xs',
                    'transition-colors hover:bg-[var(--bg-sidebar-hover)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                )}
            >
                <X className="size-4" aria-hidden />
            </button>

            {hasMultiple ? (
                <>
                    <button
                        type="button"
                        title={t('message.previousImage', { defaultValue: 'Previous image' })}
                        aria-label={t('message.previousImage', { defaultValue: 'Previous image' })}
                        onClick={goPrev}
                        data-testid="image-preview-prev"
                        className={cn(
                            'absolute top-1/2 left-4 z-20 flex size-10 -translate-y-1/2 items-center justify-center rounded-full cursor-pointer',
                            'border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/95 text-[var(--text-primary)] shadow-md backdrop-blur-xs',
                            'transition-colors hover:bg-[var(--bg-sidebar-hover)]',
                            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                        )}
                    >
                        <ChevronLeft className="size-5" aria-hidden />
                    </button>
                    <button
                        type="button"
                        title={t('message.nextImage', { defaultValue: 'Next image' })}
                        aria-label={t('message.nextImage', { defaultValue: 'Next image' })}
                        onClick={goNext}
                        data-testid="image-preview-next"
                        className={cn(
                            'absolute top-1/2 right-4 z-20 flex size-10 -translate-y-1/2 items-center justify-center rounded-full cursor-pointer',
                            'border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/95 text-[var(--text-primary)] shadow-md backdrop-blur-xs',
                            'transition-colors hover:bg-[var(--bg-sidebar-hover)]',
                            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                        )}
                    >
                        <ChevronRight className="size-5" aria-hidden />
                    </button>
                </>
            ) : null}

            <div
                className="flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden"
                onMouseDown={handleBackdropMouseDown}
            >
                <img
                    src={current.src}
                    alt={current.alt}
                    draggable={false}
                    style={transformStyle}
                    onDoubleClick={toggleDoubleClickZoom}
                    onPointerDown={handleImagePointerDown}
                    onPointerMove={handleImagePointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                    className={cn(
                        'max-h-full max-w-full rounded-[var(--radius-card)] object-contain shadow-2xl select-none',
                        scale > 1
                            ? dragging
                                ? 'cursor-grabbing touch-none'
                                : 'cursor-grab touch-none'
                            : 'cursor-zoom-in',
                        !dragging && 'transition-transform duration-150 ease-out motion-reduce:transition-none',
                    )}
                />
            </div>

            <div
                className={cn(
                    'z-20 mt-3 flex max-w-[calc(100vw-2rem)] items-center gap-1 rounded-full px-2.5 py-1.5',
                    'border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/95 text-[var(--text-primary)] shadow-lg backdrop-blur-sm',
                )}
            >
                {displayCaption ? (
                    <>
                        <span
                            className="max-w-[160px] sm:max-w-[260px] truncate px-1.5 text-[var(--text-secondary)]"
                            title={displayCaption}
                        >
                            {displayCaption}
                        </span>
                        <span className="h-3.5 w-px bg-[var(--border-subtle)]" aria-hidden />
                    </>
                ) : null}

                {hasMultiple ? (
                    <>
                        <span
                            className="px-1.5 font-mono text-[11px] tabular-nums text-[var(--text-muted)]"
                            data-testid="image-preview-counter"
                        >
                            {safeIndex + 1} / {items.length}
                        </span>
                        <span className="h-3.5 w-px bg-[var(--border-subtle)]" aria-hidden />
                    </>
                ) : null}

                <button
                    type="button"
                    title={t('message.zoomOut', { defaultValue: 'Zoom out' })}
                    aria-label={t('message.zoomOut', { defaultValue: 'Zoom out' })}
                    disabled={scale <= MIN_ZOOM}
                    onClick={zoomOut}
                    data-testid="image-preview-zoom-out"
                    className={cn(
                        'flex size-7 items-center justify-center rounded-full cursor-pointer transition-colors',
                        'text-[var(--text-secondary)] hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                        'disabled:pointer-events-none disabled:opacity-40',
                    )}
                >
                    <ZoomOut className="size-3.5" aria-hidden />
                </button>

                <button
                    type="button"
                    title={t('message.resetZoom', { defaultValue: 'Reset zoom' })}
                    aria-label={t('message.resetZoom', { defaultValue: 'Reset zoom' })}
                    onClick={resetTransform}
                    data-testid="image-preview-zoom-reset"
                    className={cn(
                        'min-w-[46px] rounded-full px-1.5 py-0.5 text-center font-mono text-[11px] tabular-nums cursor-pointer transition-colors',
                        'text-[var(--text-secondary)] hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                    )}
                >
                    {zoomPercent}
                </button>

                <button
                    type="button"
                    title={t('message.zoomIn', { defaultValue: 'Zoom in' })}
                    aria-label={t('message.zoomIn', { defaultValue: 'Zoom in' })}
                    disabled={scale >= MAX_ZOOM}
                    onClick={zoomIn}
                    data-testid="image-preview-zoom-in"
                    className={cn(
                        'flex size-7 items-center justify-center rounded-full cursor-pointer transition-colors',
                        'text-[var(--text-secondary)] hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                        'disabled:pointer-events-none disabled:opacity-40',
                    )}
                >
                    <ZoomIn className="size-3.5" aria-hidden />
                </button>
            </div>
        </div>,
        document.body,
    )
}
