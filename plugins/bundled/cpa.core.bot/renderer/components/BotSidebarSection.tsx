import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import type { BotItem, PluginCapabilityClient } from '@cpa/plugin-api'
import {
    AlertTriangle,
    MoreHorizontal,
    Pause,
    Pencil,
    Play,
    Plus,
    Trash2,
    cn,
    useHostServices,
    useSessions,
    useSettings,
    useTranslation,
    useUiState,
} from '@cpa/plugin-ui'
import { hasBotConnectionError } from '../../shared/botTypes.js'
import { useBotStore } from '../stores/botStore.js'

const BOT_GROUP_COLLAPSE_KEY = '__cpa_bots_section__'

export interface BotSidebarSectionProps {
    capabilityClient?: PluginCapabilityClient
}

interface MenuState {
    bot: BotItem
    x: number
    y: number
}

function formatTriggerTooltip(
    bot: BotItem,
    isRunning: boolean,
    t: (key: string, opts?: Record<string, unknown>) => string,
): string {
    if (isRunning) {
        return t('bot.status.running', { defaultValue: 'Running' })
    }
    if (bot.status === 'paused') {
        if (bot.pauseReason === 'consecutive_failures') {
            return t('bot.status.pausedErrorTooltip', {
                error: bot.lastError ?? '',
                defaultValue: bot.lastError
                    ? `Paused after 3 consecutive fallback failures: ${bot.lastError}`
                    : 'Paused after 3 consecutive fallback failures',
            })
        }
        return t('bot.status.paused', { defaultValue: 'Paused' })
    }
    const hasConnectionError = hasBotConnectionError(bot)
    if (typeof bot.nextTriggerAt === 'number' && Number.isFinite(bot.nextTriggerAt)) {
        const diffSec = Math.max(0, Math.round((bot.nextTriggerAt - Date.now()) / 1000))
        const timeText = new Date(bot.nextTriggerAt).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        })
        if (hasConnectionError) {
            return t('bot.status.retryingTooltip', {
                time: timeText,
                seconds: diffSec,
                error: bot.lastError ?? '',
                defaultValue: `Connection failed · Next retry at ${timeText} (in ${diffSec}s): ${bot.lastError ?? ''}`,
            })
        }
        return t('bot.status.nextTriggerTooltip', {
            time: timeText,
            seconds: diffSec,
            defaultValue: `Active · Next trigger at ${timeText} (in ${diffSec}s)`,
        })
    }
    if (hasConnectionError) {
        return t('bot.status.connectionErrorTooltip', {
            error: bot.lastError ?? '',
            defaultValue: `Connection failed: ${bot.lastError ?? ''}`,
        })
    }
    return t('bot.status.active', { defaultValue: 'Active' })
}

export function BotSidebarSection({ capabilityClient }: BotSidebarSectionProps) {
    const settings = useSettings()
    if (settings?.bot?.enabled === false) {
        return null
    }
    return <BotSidebarSectionContent capabilityClient={capabilityClient} />
}

function BotSidebarSectionContent({ capabilityClient }: BotSidebarSectionProps) {
    const { t } = useTranslation()
    const services = useHostServices()
    const sessions = useSessions()
    const uiState = useUiState()

    const bots = useBotStore((s) => s.bots)
    const activeBotIds = useBotStore((s) => s.activeBotIds)
    const openCreateModal = useBotStore((s) => s.openCreateModal)
    const openEditModal = useBotStore((s) => s.openEditModal)
    const openDeleteModal = useBotStore((s) => s.openDeleteModal)
    const upsertBot = useBotStore((s) => s.upsertBot)

    const [localCollapsed, setLocalCollapsed] = useState(false)
    const hasSharedCollapsed =
        uiState?.collapsedGroups &&
        Object.prototype.hasOwnProperty.call(uiState.collapsedGroups, BOT_GROUP_COLLAPSE_KEY)
    const collapsed = hasSharedCollapsed
        ? Boolean(uiState.collapsedGroups[BOT_GROUP_COLLAPSE_KEY])
        : localCollapsed

    const [menuState, setMenuState] = useState<MenuState | null>(null)
    const menuRef = useRef<HTMLDivElement | null>(null)
    const [menuPosition, setMenuPosition] = useState<{ left: number; top: number } | null>(null)

    const currentSessionId = useSyncExternalStore(
        useCallback(
            (callback: () => void) => services?.sessions?.subscribe?.(callback) ?? (() => {}),
            [services?.sessions],
        ),
        () => services?.sessions?.getCurrentSessionId?.() ?? null,
        () => null,
    )

    const sessionById = useMemo(() => {
        const map = new Map<string, (typeof sessions)[number]>()
        for (const s of sessions) {
            map.set(s.id, s)
        }
        return map
    }, [sessions])

    const toggleCollapse = useCallback(() => {
        if (typeof services?.ui?.toggleGroup === 'function') {
            services.ui.toggleGroup(BOT_GROUP_COLLAPSE_KEY)
        } else {
            setLocalCollapsed((prev) => !prev)
        }
    }, [services?.ui])

    useLayoutEffect(() => {
        if (!menuState) {
            setMenuPosition(null)
            return
        }
        const width = 188
        const height = 136
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
        const vh = typeof window !== 'undefined' ? window.innerHeight : 768
        const left = Math.max(8, Math.min(menuState.x, vw - width - 8))
        const top = Math.max(8, Math.min(menuState.y, vh - height - 8))
        setMenuPosition({ left, top })
    }, [menuState])

    useEffect(() => {
        if (!menuState) return
        const onPointerDown = (event: MouseEvent) => {
            if (menuRef.current?.contains(event.target as Node)) return
            setMenuState(null)
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setMenuState(null)
            }
        }
        window.addEventListener('mousedown', onPointerDown)
        window.addEventListener('keydown', onKeyDown)
        return () => {
            window.removeEventListener('mousedown', onPointerDown)
            window.removeEventListener('keydown', onKeyDown)
        }
    }, [menuState])

    const handleOpenBot = (bot: BotItem) => {
        services?.sessions?.setCurrentSessionId?.(bot.sessionId)
        void services?.navigation?.navigate?.(`/chat/${bot.sessionId}`)
    }

    const handleOpenMenu = (bot: BotItem, event: ReactMouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
        setMenuState({
            bot,
            x: rect.right > 0 ? rect.left : event.clientX,
            y: rect.bottom > 0 ? rect.bottom + 4 : event.clientY,
        })
    }

    const handleContextMenu = (bot: BotItem, event: ReactMouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        setMenuState({
            bot,
            x: event.clientX,
            y: event.clientY,
        })
    }

    const handlePauseOrResume = async (bot: BotItem) => {
        setMenuState(null)
        if (!capabilityClient) return
        try {
            const method = bot.status === 'active' ? 'bot:pause' : 'bot:resume'
            const updated = (await capabilityClient.invoke(method, [bot.id])) as BotItem | null
            if (updated) upsertBot(updated)
        } catch (err) {
            services?.ui?.pushToast?.(
                err instanceof Error ? err.message : String(err),
                'error',
            )
        }
    }

    const renderStatusIndicator = (bot: BotItem, isRunning: boolean) => {
        const title = formatTriggerTooltip(bot, isRunning, t)
        if (bot.status === 'paused' && bot.pauseReason === 'consecutive_failures') {
            return (
                <span
                    data-testid={`bot-status-error-${bot.id}`}
                    title={title}
                    className="inline-flex shrink-0 items-center justify-center text-amber-500"
                >
                    <AlertTriangle className="size-3.5" />
                </span>
            )
        }
        if (bot.status === 'paused') {
            return (
                <span
                    data-testid={`bot-status-paused-${bot.id}`}
                    title={title}
                    className="inline-flex shrink-0 items-center justify-center text-[var(--text-muted)]"
                >
                    <Pause className="size-3" />
                </span>
            )
        }
        return null
    }

    const menuBot = menuState?.bot ?? null

    return (
        <div
            data-testid="bot-sidebar-section"
            className="mb-1.5 flex flex-col gap-0.5 font-[inherit]"
        >
            <div className="flex items-center justify-between gap-1 pl-2.5 pr-1.5 pb-1.5 pt-2.5">
                <button
                    type="button"
                    onClick={toggleCollapse}
                    aria-expanded={!collapsed}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-[inherit] text-[11px] font-medium tracking-wide text-[var(--text-muted)] transition-colors hover:text-[var(--text-secondary)]"
                >
                    <span className="truncate">
                        {t('bot.sidebar.title', { defaultValue: 'Bot' })}
                    </span>
                    {bots.length > 0 ? (
                        <span className="rounded-full bg-[var(--bg-elevated)] px-1.5 py-0 text-[10px] font-normal text-[var(--text-muted)]">
                            {bots.length}
                        </span>
                    ) : null}
                </button>
                <button
                    type="button"
                    data-testid="bot-create-button"
                    aria-label={t('bot.actions.create', { defaultValue: 'New Bot' })}
                    title={t('bot.actions.create', { defaultValue: 'New Bot' })}
                    onClick={() => openCreateModal()}
                    className="-my-0.5 flex size-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]"
                >
                    <Plus className="size-3.5" aria-hidden />
                </button>
            </div>

            {!collapsed ? (
                bots.length === 0 ? (
                    <button
                        type="button"
                        onClick={() => openCreateModal()}
                        className="w-full rounded-md border border-dashed border-[var(--border-subtle)] px-2.5 py-1.5 text-left font-[inherit] text-[12px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]"
                    >
                        {t('bot.sidebar.emptyCta', { defaultValue: 'Create your first Bot...' })}
                    </button>
                ) : (
                    <div
                        data-testid="bot-sidebar-list"
                        className="ml-2 space-y-0.5 border-l border-[var(--border-subtle)] pl-1.5"
                    >
                        {bots.map((bot) => {
                            const isRunning = activeBotIds.includes(bot.id)
                            const isSelected = currentSessionId === bot.sessionId
                            const session = sessionById.get(bot.sessionId)
                            const unread = session?.unread
                            const isManuallyMarkedUnread =
                                services?.sessions?.isManuallyMarkedUnread?.(bot.sessionId) ?? false
                            const showUnread = Boolean(unread && (!isSelected || isManuallyMarkedUnread))
                            const hasConnectionError = hasBotConnectionError(bot)
                            const showRightDot = hasConnectionError || showUnread
                            const isRedDot = hasConnectionError || unread === 'error'
                            const dotLabel = hasConnectionError
                                ? t('bot.connection.failedWithError', {
                                      error: bot.lastError ?? '',
                                      defaultValue: bot.lastError
                                          ? `Connection failed: ${bot.lastError}`
                                          : 'Connection failed',
                                  })
                                : unread === 'error'
                                  ? t('session.unreadError', { defaultValue: 'Unread (Error)' })
                                  : t('session.unread', { defaultValue: 'Unread' })
                            const isMenuOpen = menuState?.bot.id === bot.id

                            return (
                                <div
                                    key={bot.id}
                                    data-testid={`bot-row-${bot.id}`}
                                    title={formatTriggerTooltip(bot, isRunning, t)}
                                    onContextMenu={(e) => handleContextMenu(bot, e)}
                                    className={cn(
                                        'group relative flex h-8 select-none items-center gap-2 rounded-md py-1 pl-2 pr-1 text-[13px] transition-colors cursor-pointer',
                                        isSelected
                                            ? 'bg-[var(--bg-sidebar-hover)] font-medium text-[var(--text-primary)]'
                                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]',
                                    )}
                                    onClick={() => handleOpenBot(bot)}
                                >
                                    {renderStatusIndicator(bot, isRunning)}
                                    <span className={cn('min-w-0 flex-1 truncate', !showRightDot && 'pr-1')}>
                                        {bot.name}
                                    </span>
                                    {showRightDot ? (
                                        <span
                                            data-testid={`bot-unread-slot-${bot.id}`}
                                            className={cn(
                                                'flex size-6 shrink-0 items-center justify-center transition-opacity',
                                                isMenuOpen ? 'opacity-0' : 'group-hover:opacity-0',
                                            )}
                                        >
                                            <span
                                                data-testid={`bot-unread-${bot.id}`}
                                                data-status={
                                                    hasConnectionError
                                                        ? 'connection-error'
                                                        : unread === 'error'
                                                          ? 'unread-error'
                                                          : 'unread'
                                                }
                                                aria-label={dotLabel}
                                                title={dotLabel}
                                                className={cn(
                                                    'size-2 shrink-0 rounded-full',
                                                    isRedDot
                                                        ? 'bg-[var(--accent-red,#ef4444)]'
                                                        : 'bg-[var(--accent-blue,#3b82f6)]',
                                                )}
                                            />
                                        </span>
                                    ) : null}
                                    <button
                                        type="button"
                                        data-testid={`bot-menu-trigger-${bot.id}`}
                                        aria-label={t('bot.actions.more', { defaultValue: 'Bot actions' })}
                                        onClick={(e) => handleOpenMenu(bot, e)}
                                        className={cn(
                                            'pointer-events-none absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded bg-[var(--bg-sidebar-hover)] text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:pointer-events-auto focus-visible:opacity-100',
                                            isMenuOpen
                                                ? 'pointer-events-auto opacity-100'
                                                : 'group-hover:pointer-events-auto group-hover:opacity-100',
                                        )}
                                    >
                                        <MoreHorizontal className="size-3.5" aria-hidden />
                                    </button>
                                </div>
                            )
                        })}
                    </div>
                )
            ) : null}

            {menuBot && typeof document !== 'undefined'
                ? createPortal(
                      <div
                          ref={menuRef}
                          role="menu"
                          style={{
                              left: menuPosition?.left ?? menuState?.x ?? 0,
                              top: menuPosition?.top ?? menuState?.y ?? 0,
                          }}
                          className="fixed z-[70] w-48 overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 shadow-2xl font-[inherit]"
                      >
                          <button
                              type="button"
                              role="menuitem"
                              data-testid={menuBot.status === 'active' ? 'bot-menu-pause' : 'bot-menu-resume'}
                              onClick={() => void handlePauseOrResume(menuBot)}
                              className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]"
                          >
                              {menuBot.status === 'active' ? (
                                  <>
                                      <Pause className="size-3.5 shrink-0 opacity-80" aria-hidden />
                                      <span>{t('bot.actions.pause', { defaultValue: 'Pause' })}</span>
                                  </>
                              ) : (
                                  <>
                                      <Play className="size-3.5 shrink-0 text-emerald-500" aria-hidden />
                                      <span>{t('bot.actions.resume', { defaultValue: 'Resume' })}</span>
                                  </>
                              )}
                          </button>
                          <button
                              type="button"
                              role="menuitem"
                              data-testid="bot-menu-edit"
                              onClick={() => {
                                  setMenuState(null)
                                  openEditModal(menuBot)
                              }}
                              className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)]"
                          >
                              <Pencil className="size-3.5 shrink-0 opacity-80" aria-hidden />
                              <span>{t('bot.actions.edit', { defaultValue: 'Edit' })}</span>
                          </button>
                          <div className="my-1 border-t border-[var(--border-subtle)]" />
                          <button
                              type="button"
                              role="menuitem"
                              data-testid="bot-menu-delete"
                              onClick={() => {
                                  setMenuState(null)
                                  openDeleteModal(menuBot)
                              }}
                              className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] text-red-400 transition-colors hover:bg-red-500/15 hover:text-red-300"
                          >
                              <Trash2 className="size-3.5 shrink-0" aria-hidden />
                              <span>{t('bot.actions.delete', { defaultValue: 'Delete' })}</span>
                          </button>
                      </div>,
                      document.body,
                  )
                : null}
        </div>
    )
}
