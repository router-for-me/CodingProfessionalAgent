import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
    DirectoryBrowserModal,
    cn,
    getDefaultHostServices,
    useHostService,
    useProjects,
    useTranslation,
    useWorkspaceVisible,
    Cloud,
    FolderPlus,
} from '@cpa/plugin-ui'
import {
    ProjectServiceToken,
    UiServiceToken,
    type Project,
    type ProjectDirectorySelection,
} from '@cpa/plugin-api'
import { getProjectPaths } from '../utils/projectPaths.js'
import { isBrowserEnvironment } from '../utils/platform.js'

export type { ProjectDirectorySelection }

export interface ProjectPickerProps {
    value: string | null
    onChange: (projectId: string | null) => void
    title?: string
    disabled?: boolean
    directoryPicker?: (
        title: string,
    ) => Promise<ProjectDirectorySelection | null>
    className?: string
}

export interface ProjectMenuPosition {
    left: number
    top?: number
    bottom?: number
    minWidth: number
    maxWidth: number
    maxHeight: number
}

const MENU_GAP = 8
const VIEWPORT_GUTTER = 8
const MENU_MIN_WIDTH = 220
const MIN_PREFERRED_HEIGHT = 120
const MIN_FALLBACK_HEIGHT = 96

export function computeProjectMenuPosition(
    triggerRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>,
    viewport?: { innerWidth: number; innerHeight: number },
): ProjectMenuPosition {
    const viewportWidth =
        viewport?.innerWidth ||
        (typeof window !== 'undefined' ? window.innerWidth : 0) ||
        (typeof document !== 'undefined' ? document.documentElement.clientWidth : 0) ||
        1024
    const viewportHeight =
        viewport?.innerHeight ||
        (typeof window !== 'undefined' ? window.innerHeight : 0) ||
        (typeof document !== 'undefined' ? document.documentElement.clientHeight : 0) ||
        768

    const availableWidth = Math.max(0, viewportWidth - VIEWPORT_GUTTER * 2)
    const availableHeight = Math.max(0, viewportHeight - VIEWPORT_GUTTER * 2)
    const minWidth = Math.min(MENU_MIN_WIDTH, availableWidth)
    const maxLeft = Math.max(VIEWPORT_GUTTER, viewportWidth - VIEWPORT_GUTTER - minWidth)
    const left = Math.min(Math.max(VIEWPORT_GUTTER, Math.round(triggerRect.left)), maxLeft)
    const maxWidth = Math.max(
        minWidth,
        Math.min(availableWidth, viewportWidth - left - VIEWPORT_GUTTER),
    )

    const spaceAbove = Math.max(0, Math.floor(triggerRect.top - MENU_GAP - VIEWPORT_GUTTER))
    const spaceBelow = Math.max(
        0,
        Math.floor(viewportHeight - triggerRect.bottom - MENU_GAP - VIEWPORT_GUTTER),
    )

    // When neither side has enough room, clamp across the viewport height so the list stays usable.
    if (
        spaceAbove < MIN_FALLBACK_HEIGHT &&
        spaceBelow < MIN_FALLBACK_HEIGHT &&
        availableHeight > Math.max(spaceAbove, spaceBelow)
    ) {
        return {
            left,
            top: VIEWPORT_GUTTER,
            minWidth,
            maxWidth,
            maxHeight: availableHeight,
        }
    }

    const placeAbove = spaceAbove >= MIN_PREFERRED_HEIGHT || spaceAbove >= spaceBelow

    if (placeAbove) {
        const bottom = Math.min(
            Math.max(VIEWPORT_GUTTER, Math.round(viewportHeight - triggerRect.top + MENU_GAP)),
            Math.max(VIEWPORT_GUTTER, viewportHeight - VIEWPORT_GUTTER),
        )
        const maxHeight = Math.max(
            0,
            Math.min(availableHeight, viewportHeight - bottom - VIEWPORT_GUTTER),
        )
        return {
            left,
            bottom,
            minWidth,
            maxWidth,
            maxHeight,
        }
    }

    const top = Math.min(
        Math.max(VIEWPORT_GUTTER, Math.round(triggerRect.bottom + MENU_GAP)),
        Math.max(VIEWPORT_GUTTER, viewportHeight - VIEWPORT_GUTTER),
    )
    const maxHeight = Math.max(
        0,
        Math.min(availableHeight, viewportHeight - top - VIEWPORT_GUTTER),
    )
    return {
        left,
        top,
        minWidth,
        maxWidth,
        maxHeight,
    }
}

function areMenuPositionsEqual(
    a: ProjectMenuPosition | null,
    b: ProjectMenuPosition,
): boolean {
    if (!a) return false
    return (
        a.left === b.left &&
        a.top === b.top &&
        a.bottom === b.bottom &&
        a.minWidth === b.minWidth &&
        a.maxWidth === b.maxWidth &&
        a.maxHeight === b.maxHeight
    )
}

export function sortProjects(projects: readonly Project[]): Project[] {
    return [...projects].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return b.updatedAt - a.updatedAt
    })
}

export async function defaultDirectoryPicker(
    title: string,
): Promise<ProjectDirectorySelection | null> {
    const defaultServices = getDefaultHostServices()
    if (defaultServices?.projects?.selectDirectory) {
        return await defaultServices.projects.selectDirectory(title)
    }
    return null
}

function optionClass(selected: boolean): string {
    return cn(
        'flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] transition-colors',
        selected
            ? 'bg-[var(--bg-sidebar-hover)] text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]',
    )
}

/**
 * Compact project chip for the composer context bar (CPA-style).
 */
export function ProjectPicker({
    value,
    onChange,
    title,
    disabled = false,
    directoryPicker = defaultDirectoryPicker,
    className,
}: ProjectPickerProps) {
    const { t } = useTranslation()
    const workspaceVisible = useWorkspaceVisible()
    const reactId = useId()
    const listboxId = `project-picker-menu-${reactId.replace(/[^a-zA-Z0-9_-]+/g, '-') || 'id'}`
    const projectService = useHostService(ProjectServiceToken)
    const uiService = useHostService(UiServiceToken)
    const projects = useProjects()

    const [open, setOpen] = useState(false)
    const [selecting, setSelecting] = useState(false)
    const [directoryBrowserOpen, setDirectoryBrowserOpen] = useState(false)
    const [menuPosition, setMenuPosition] = useState<ProjectMenuPosition | null>(null)
    const rootRef = useRef<HTMLDivElement>(null)
    const triggerRef = useRef<HTMLButtonElement>(null)
    const menuRef = useRef<HTMLDivElement>(null)
    const listRef = useRef<HTMLDivElement>(null)

    const isCustomPicker = directoryPicker !== defaultDirectoryPicker
    const selected = projects.find((project) => project.id === value) ?? null
    const sorted = sortProjects(projects)

    const updatePosition = useCallback(() => {
        const trigger = triggerRef.current
        if (!trigger) return
        const next = computeProjectMenuPosition(trigger.getBoundingClientRect())
        setMenuPosition((prev) => (areMenuPositionsEqual(prev, next) ? prev : next))
    }, [])

    useEffect(() => {
        if (disabled) setOpen(false)
    }, [disabled])

    useLayoutEffect(() => {
        if (!open || !workspaceVisible) return
        updatePosition()

        const onResize = () => updatePosition()
        const onScroll = (event: Event) => {
            if (
                menuRef.current &&
                event.target instanceof Node &&
                menuRef.current.contains(event.target)
            ) {
                return
            }
            updatePosition()
        }

        window.addEventListener('resize', onResize)
        window.addEventListener('scroll', onScroll, true)
        return () => {
            window.removeEventListener('resize', onResize)
            window.removeEventListener('scroll', onScroll, true)
        }
    }, [open, workspaceVisible, updatePosition, sorted.length])

    useEffect(() => {
        if (!open || !workspaceVisible) return
        const onPointerDown = (event: MouseEvent) => {
            const target = event.target
            if (!(target instanceof Node)) return
            const clickedScrollbar =
                target instanceof Element &&
                target.closest('#cpa-mac-scrollbars-host') !== null
            if (
                rootRef.current?.contains(target) ||
                menuRef.current?.contains(target) ||
                clickedScrollbar
            ) {
                return
            }
            setOpen(false)
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
            document.removeEventListener('mousedown', onPointerDown)
            document.removeEventListener('keydown', onKeyDown)
        }
    }, [open, workspaceVisible])

    useEffect(() => {
        if (!open || !workspaceVisible || !listRef.current) return
        const selectedOption = listRef.current.querySelector(
            '[aria-selected="true"]',
        ) as HTMLElement | null
        selectedOption?.scrollIntoView?.({ block: 'nearest' })
    }, [open, workspaceVisible])

    const saveAndSelectProject = async (selection: ProjectDirectorySelection) => {
        const newProject: Project = {
            id: `proj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            name: selection.name,
            path: selection.path,
            paths: [selection.path],
            pinned: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
        }
        if (projectService) {
            await projectService.save(newProject)
        }
        onChange(newProject.id)
    }

    const handleAddProject = async () => {
        setOpen(false)
        if (!isCustomPicker && isBrowserEnvironment()) {
            setDirectoryBrowserOpen(true)
            return
        }
        setSelecting(true)
        try {
            const pickerFn = directoryPicker ?? defaultDirectoryPicker
            const selection = await pickerFn(
                t('composer.selectProjectDirectory'),
            )
            if (!selection) return
            await saveAndSelectProject(selection)
        } catch {
            uiService?.pushToast(t('composer.projectSelectionFailed'), 'error')
        } finally {
            setSelecting(false)
        }
    }

    const handleWebDirectorySelect = async (selection: ProjectDirectorySelection) => {
        setDirectoryBrowserOpen(false)
        if (!selection?.path) return
        try {
            await saveAndSelectProject(selection)
        } catch {
            uiService?.pushToast(t('composer.projectSelectionFailed'), 'error')
        }
    }

    const label = selected ? selected.name : t('composer.selectProject')
    const resolvedPosition =
        menuPosition ??
        (triggerRef.current
            ? computeProjectMenuPosition(triggerRef.current.getBoundingClientRect())
            : null)

    return (
        <div ref={rootRef} className={cn('relative', className)}>
            <button
                ref={triggerRef}
                type="button"
                aria-haspopup="listbox"
                aria-expanded={open && workspaceVisible}
                aria-controls={open && workspaceVisible ? listboxId : undefined}
                aria-label={title ?? t('composer.selectProject')}
                title={title}
                disabled={disabled || selecting}
                aria-disabled={disabled || selecting}
                onClick={() => {
                    if (disabled || selecting) return
                    const nextOpen = !open
                    if (nextOpen) {
                        updatePosition()
                    }
                    setOpen(nextOpen)
                }}
                className={cn(
                    'inline-flex max-w-[200px] items-center gap-1.5 rounded-full',
                    'border border-transparent bg-transparent',
                    'px-2.5 py-[5px] text-[12px] leading-normal transition-colors',
                    'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    'hover:bg-[var(--bg-elevated)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                    'disabled:pointer-events-none disabled:opacity-45',
                    selected
                        ? 'text-[var(--text-primary)]'
                        : 'hover:border-[var(--border-subtle)]',
                )}
            >
                <Cloud className="size-3.5 shrink-0 opacity-80" aria-hidden />
                <span className="min-w-0 truncate">{label}</span>
            </button>

            {open && workspaceVisible && resolvedPosition && typeof document !== 'undefined'
                ? createPortal(
                      <div
                          ref={menuRef}
                          id={listboxId}
                          role="listbox"
                          aria-label={title ?? t('composer.selectProject')}
                          data-project-picker-portal=""
                          className={cn(
                              'fixed z-[70] flex flex-col overflow-hidden',
                              'rounded-[var(--radius-card)] border border-[var(--border-subtle)]',
                              'bg-[var(--bg-elevated)] py-1 font-[inherit] shadow-lg',
                          )}
                          style={{
                              left: `${resolvedPosition.left}px`,
                              top:
                                  resolvedPosition.top !== undefined
                                      ? `${resolvedPosition.top}px`
                                      : undefined,
                              bottom:
                                  resolvedPosition.bottom !== undefined
                                      ? `${resolvedPosition.bottom}px`
                                      : undefined,
                              minWidth: `${resolvedPosition.minWidth}px`,
                              maxWidth: `${resolvedPosition.maxWidth}px`,
                              maxHeight: `${resolvedPosition.maxHeight}px`,
                          }}
                      >
                          <div
                              ref={listRef}
                              data-project-picker-list=""
                              className="min-h-0 flex-1 overflow-y-auto"
                          >
                              <button
                                  type="button"
                                  role="option"
                                  aria-selected={value === null}
                                  className={optionClass(value === null)}
                                  onClick={() => {
                                      onChange(null)
                                      setOpen(false)
                                  }}
                              >
                                  <span className="truncate">{t('composer.noProject')}</span>
                              </button>

                              {sorted.map((project) => (
                                  <button
                                      key={project.id}
                                      type="button"
                                      role="option"
                                      aria-selected={project.id === value}
                                      className={optionClass(project.id === value)}
                                      onClick={() => {
                                          onChange(project.id)
                                          setOpen(false)
                                      }}
                                  >
                                      <Cloud className="size-3.5 shrink-0 opacity-70" aria-hidden />
                                      <span
                                          className="min-w-0 flex-1 truncate"
                                          title={getProjectPaths(project).join('\n') || project.name}
                                      >
                                          {project.name}
                                      </span>
                                  </button>
                              ))}
                          </div>

                          <div className="shrink-0">
                              <div className="my-1 border-t border-[var(--border-subtle)]" />

                              <button
                                  type="button"
                                  className={cn(
                                      'flex w-full items-center gap-2 px-3 py-2 text-left text-[13px]',
                                      'text-[var(--text-secondary)] transition-colors',
                                      'hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]',
                                  )}
                                  onClick={() => {
                                      void handleAddProject()
                                  }}
                              >
                                  <FolderPlus className="size-3.5 shrink-0 opacity-80" aria-hidden />
                                  <span className="truncate">{t('composer.addProject')}</span>
                              </button>
                          </div>
                      </div>,
                      document.body,
                  )
                : null}

            <DirectoryBrowserModal
                isOpen={directoryBrowserOpen}
                onClose={() => setDirectoryBrowserOpen(false)}
                onSelect={(selection) => void handleWebDirectorySelect(selection)}
            />
        </div>
    )
}

export default ProjectPicker
