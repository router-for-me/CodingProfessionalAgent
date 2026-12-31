import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SessionUnreadRevealRequest } from '@cpa/plugin-api'
import { cn, useChatRenderers, useTranslation } from '@cpa/plugin-ui'
import type {
  DisplayChatMessage,
  DisplayCompaction,
  DisplayMessage,
  ToolLiveOverlay,
  WorktreeSessionSetup,
} from '../types.js'
import { MessageCopyMenu } from './MessageCopyMenu.js'
import { WorktreeSetupCard } from './WorktreeSetupCard.js'
import { CompactionDivider } from './CompactionDivider.js'
import {
  assistantTurnMessages,
  groupChatTurns,
  mergeAssistantTurn,
  type AssistantTurnItem,
  type ChatTurn,
} from '../utils/groupChatTurns.js'
import {
  BotMessageBubble,
  MessageItem,
  resolveBotMessageTimestamp,
} from './MessageItem.js'
import { TurnHeader } from './TurnHeader.js'
import { BotProcessingIndicator } from './BotProcessingIndicator.js'
import { TurnActivityStatus } from './TurnActivityStatus.js'
import {
  expandNestedSubagentParts,
  hasVisibleBotBody,
  hasVisibleTurnContent,
  isRenderableStandalonePart,
  resolvePartGroupKey,
  trailingAssistantText,
} from '../utils/toolActivity.js'

const STICK_TO_BOTTOM_PX = 48
const UNREAD_REVEAL_TOP_PADDING_PX = 16
const BOT_UNREAD_FLASH_DURATION_MS = 1800
export const DEFAULT_WINDOWED_TURNS = 40
export const DEFAULT_WINDOWED_MESSAGES = 50

export interface MessageListProps {
  messages: DisplayMessage[]
  onApproveTool: (toolId: string) => void
  onRejectTool: (toolId: string) => void
  onEditMessage?: (messageId: string, text: string, references?: { start: number; name: string }[]) => void | Promise<void>
  onRetryMessage?: (messageId: string) => void | Promise<void>
  onForkMessage?: (messageId: string) => void | Promise<void>
  onExecuteHook?: (messageId: string) => void | Promise<void>
  /** Ephemeral live overlays keyed by normalized toolCallId. */
  toolOverlays?: Readonly<Record<string, ToolLiveOverlay>>
  /** Main-agent folded tool/turn presentation. */
  compactActivity?: boolean
  /** True while this session's agent run is in flight. */
  isRunActive?: boolean
  /** Suppress empty pending assistant placeholder when an internal silent turn is running. */
  suppressPendingPlaceholder?: boolean
  /** Explicit start time used while a worktree retry hands off to a new run. */
  activeTurnStartedAt?: number
  /** True while this session is summarizing context. */
  isCompacting?: boolean
  /** Ephemeral status while this session builds an enhanced system prompt. */
  isBuildingSystemPrompt?: boolean
  isRetrying?: boolean
  /** Identity used to reset stick-to-bottom when switching conversations. */
  sessionKey?: string
  /** True when rendering a Bot session (left-aligned Bot bubbles, hidden assistant actions). */
  isBotSession?: boolean
  /** Pending unread reply reveal request for Bot sessions (scroll to top + flash theme accent border). */
  unreadRevealRequest?: SessionUnreadRevealRequest
  /** True once persisted entries for the active session have finished loading. */
  isSessionReady?: boolean
  /** Callback invoked once an unread reveal request has been handled. */
  onConsumeUnreadReveal?: (nonce: number) => void
  worktreeSetup?: WorktreeSessionSetup
  onRetryWorktreeSetup?: () => void
  onContinueAnywayWorktreeSetup?: () => void
  onAutoFixWorktreeSetup?: () => void
  onToggleWorktreeSetupDetails?: () => void
  className?: string
  contentClassName?: string
  contentTestId?: string
  maxInitialTurns?: number
}

function computeScrollFingerprint(
  messages: DisplayMessage[],
  isCompacting: boolean,
  sessionKey?: string,
): string {
  const len = messages.length
  if (len === 0) {
    return `${sessionKey ?? ''}:${isCompacting ? '1' : '0'}:0`
  }
  // Fast tail fingerprint: active streaming and tool execution occur on the tail entries
  const tail = messages.slice(-2)
  const tailKey = tail
    .map((message) => {
      if (message.kind === 'compaction') {
        return `c:${message.id}`
      }
      const partsKey =
        message.parts
          ?.map((part) => {
            if (part.type === 'tool_call') {
              return `${part.id}:${part.status}:${part.result?.length ?? 0}`
            }
            if (part.type === 'thinking') {
              return `th:${part.thinking.length}`
            }
            return `t:${((part as any).text ?? '').length}`
          })
          .join(',') ?? ''
      return `${message.id}:${message.status ?? ''}:${message.content.length}:${partsKey}`
    })
    .join('|')
  const firstId = messages[0]?.id ?? ''
  return `${sessionKey ?? ''}:${isCompacting ? '1' : '0'}:${len}:${firstId}#${tailKey}`
}

/**
 * Scrollable message stack that sticks to the bottom as content streams in.
 * Consumes DisplayMessage[] projection (tool results never solo-bubble).
 */
export function MessageList({
  messages,
  onApproveTool,
  onRejectTool,
  onEditMessage,
  onRetryMessage,
  onForkMessage,
  onExecuteHook,
  toolOverlays,
  compactActivity = false,
  isRunActive = false,
  suppressPendingPlaceholder = false,
  activeTurnStartedAt,
  isCompacting = false,
  isBuildingSystemPrompt = false,
  isRetrying = false,
  sessionKey,
  isBotSession = false,
  unreadRevealRequest,
  isSessionReady = true,
  onConsumeUnreadReveal,
  worktreeSetup,
  onRetryWorktreeSetup,
  onContinueAnywayWorktreeSetup,
  onAutoFixWorktreeSetup,
  onToggleWorktreeSetupDetails,
  className,
  contentClassName,
  contentTestId,
  maxInitialTurns = DEFAULT_WINDOWED_TURNS,
}: MessageListProps) {
  const { t } = useTranslation()
  const chatRenderers = useChatRenderers()
  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const floatingInsetRef = useRef<HTMLDivElement>(null)
  const isUnreadRevealPending = Boolean(isBotSession && unreadRevealRequest)
  const isUnreadRevealPendingRef = useRef(isUnreadRevealPending)
  isUnreadRevealPendingRef.current = isUnreadRevealPending
  const pinnedRef = useRef(!isUnreadRevealPending)
  const lastKnownScrollTopRef = useRef(0)
  const floatingInsetHeightRef = useRef(0)
  const [expandedAllHistory, setExpandedAllHistory] = useState(false)
  const [flashingTurnKeys, setFlashingTurnKeys] = useState<ReadonlySet<string>>(() => new Set())
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flashRafRef = useRef<number | null>(null)
  const handledRevealNonceRef = useRef<number | null>(null)
  // Bot session compaction runs silently in the background with no visible UI trace.
  const effectiveMessages = useMemo(
    () =>
      isBotSession
        ? messages.filter((message) => message.kind !== 'compaction')
        : messages,
    [isBotSession, messages],
  )
  const effectiveIsCompacting = isBotSession ? false : isCompacting

  const lastUserMessage = findLastUserMessage(effectiveMessages)
  const lastUserMessageKey = lastUserMessage
    ? `${lastUserMessage.id}:${lastUserMessage.content}`
    : ''
  const lastUserMessageKeyRef = useRef(lastUserMessageKey)

  const scrollKey = computeScrollFingerprint(effectiveMessages, effectiveIsCompacting, sessionKey)
  const activity = isBuildingSystemPrompt ? 'building-system-prompt' : isRetrying ? 'retrying' : null
  const activityStatus = activity ? <TurnActivityStatus key={activity} kind={activity} /> : null

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) {
        clearTimeout(flashTimerRef.current)
        flashTimerRef.current = null
      }
      if (flashRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(flashRafRef.current)
        flashRafRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    pinnedRef.current = !isUnreadRevealPendingRef.current
    setExpandedAllHistory(false)
    lastUserMessageKeyRef.current = lastUserMessageKey
    handledRevealNonceRef.current = null
    setFlashingTurnKeys(new Set())
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current)
      flashTimerRef.current = null
    }
    if (flashRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(flashRafRef.current)
      flashRafRef.current = null
    }
  }, [sessionKey])

  useEffect(() => {
    // When a new user message is sent or edited, re-pin and jump to the bottom.
    if (lastUserMessageKey && lastUserMessageKey !== lastUserMessageKeyRef.current) {
      lastUserMessageKeyRef.current = lastUserMessageKey
      if (isUnreadRevealPendingRef.current) return
      pinnedRef.current = true
      const scroller = scrollerRef.current
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight
        lastKnownScrollTopRef.current = scroller.scrollTop
      }
    }
  }, [lastUserMessageKey])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    lastKnownScrollTopRef.current = scroller.scrollTop
    const onScroll = () => {
      const spacer = floatingInsetRef.current
      // Preserve pre-layout state until the spacer observer compensates browser clamping.
      if (spacer && spacer.getBoundingClientRect().height !== floatingInsetHeightRef.current) return
      lastKnownScrollTopRef.current = scroller.scrollTop
      const gap =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
      pinnedRef.current = gap <= STICK_TO_BOTTOM_PX
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
    }
  }, [sessionKey])

  useEffect(() => {
    if (isUnreadRevealPending) return
    const scroller = scrollerRef.current
    if (!scroller || !pinnedRef.current) return
    scroller.scrollTop = scroller.scrollHeight
    lastKnownScrollTopRef.current = scroller.scrollTop
  }, [scrollKey, activity, isUnreadRevealPending])

  useEffect(() => {
    const scroller = scrollerRef.current
    const content = contentRef.current
    if (!scroller || !content || typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(() => {
      if (!pinnedRef.current || isUnreadRevealPendingRef.current) return
      scroller.scrollTop = scroller.scrollHeight
      lastKnownScrollTopRef.current = scroller.scrollTop
    })
    observer.observe(content)
    return () => {
      observer.disconnect()
    }
  }, [sessionKey])

  useEffect(() => {
    if (!isBotSession || !unreadRevealRequest) return
    if (isSessionReady === false) return
    if (handledRevealNonceRef.current === unreadRevealRequest.nonce) return

    const targetInfo = compactActivity
      ? resolveUnreadBotRevealTargets(
          groupChatTurns(effectiveMessages),
          unreadRevealRequest.afterMessageId,
          toolOverlays,
          chatRenderers,
        )
      : resolveNonCompactUnreadBotRevealTargets(
          effectiveMessages,
          unreadRevealRequest.afterMessageId,
          toolOverlays,
          chatRenderers,
        )

    if (!targetInfo) {
      handledRevealNonceRef.current = unreadRevealRequest.nonce
      pinnedRef.current = true
      const scroller = scrollerRef.current
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight
        lastKnownScrollTopRef.current = scroller.scrollTop
      }
      onConsumeUnreadReveal?.(unreadRevealRequest.nonce)
      return
    }

    const totalItems = compactActivity ? groupChatTurns(effectiveMessages).length : effectiveMessages.length
    const maxVisible = compactActivity ? maxInitialTurns : DEFAULT_WINDOWED_MESSAGES
    const hiddenCount = !expandedAllHistory && totalItems > maxVisible ? totalItems - maxVisible : 0
    if (targetInfo.firstIndex < hiddenCount) {
      setExpandedAllHistory(true)
      return
    }

    handledRevealNonceRef.current = unreadRevealRequest.nonce

    const scroller = scrollerRef.current
    const scrollToTargetTop = () => {
      if (!scroller) return
      const selector = `[data-bot-turn-key="${escapeCssAttributeValue(targetInfo.scrollTargetKey)}"]`
      const turnEl = scroller.querySelector<HTMLElement>(selector)
      const bubbleEl =
        turnEl?.querySelector<HTMLElement>('[data-testid="bot-message-bubble"]') ?? turnEl
      if (!bubbleEl) return
      const scrollerRect = scroller.getBoundingClientRect()
      const bubbleRect = bubbleEl.getBoundingClientRect()
      const topOffset = bubbleRect.top - scrollerRect.top + scroller.scrollTop
      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const desiredScrollTop = Math.max(
        0,
        Math.min(maxScrollTop, Math.round(topOffset - UNREAD_REVEAL_TOP_PADDING_PX)),
      )
      scroller.scrollTop = desiredScrollTop
      lastKnownScrollTopRef.current = scroller.scrollTop
      pinnedRef.current = maxScrollTop - scroller.scrollTop <= 1
    }

    scrollToTargetTop()

    // Re-align once on the next animation frame in case layout height settles after first paint.
    if (typeof requestAnimationFrame === 'function') {
      if (flashRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(flashRafRef.current)
      }
      const expectedScrollTop = scroller?.scrollTop ?? 0
      flashRafRef.current = requestAnimationFrame(() => {
        flashRafRef.current = null
        if (scroller && scroller.scrollTop === expectedScrollTop) {
          scrollToTargetTop()
        }
      })
    }

    setFlashingTurnKeys(new Set(targetInfo.highlightKeys))
    if (flashTimerRef.current !== null) {
      clearTimeout(flashTimerRef.current)
    }
    flashTimerRef.current = setTimeout(() => {
      flashTimerRef.current = null
      setFlashingTurnKeys(new Set())
    }, BOT_UNREAD_FLASH_DURATION_MS)

    onConsumeUnreadReveal?.(unreadRevealRequest.nonce)
  }, [
    isBotSession,
    unreadRevealRequest,
    isSessionReady,
    compactActivity,
    effectiveMessages,
    toolOverlays,
    chatRenderers,
    expandedAllHistory,
    maxInitialTurns,
    onConsumeUnreadReveal,
  ])

  useEffect(() => {
    const scroller = scrollerRef.current
    const spacer = floatingInsetRef.current
    if (!scroller || !spacer || typeof ResizeObserver === 'undefined') return
    floatingInsetHeightRef.current = spacer.getBoundingClientRect().height
    const observer = new ResizeObserver(() => {
      const height = spacer.getBoundingClientRect().height
      const delta = height - floatingInsetHeightRef.current
      floatingInsetHeightRef.current = height
      if (delta === 0) return
      const wasPinned = pinnedRef.current
      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const target = wasPinned
        ? scroller.scrollHeight
        : Math.max(0, Math.min(maxScrollTop, lastKnownScrollTopRef.current + delta))
      scroller.scrollTop = target
      lastKnownScrollTopRef.current = scroller.scrollTop
      pinnedRef.current = wasPinned || maxScrollTop - scroller.scrollTop <= STICK_TO_BOTTOM_PX
    })
    observer.observe(spacer)
    return () => observer.disconnect()
  }, [sessionKey])

  return (
    <div className={cn('flex h-full min-h-0 flex-col', className)}>
      <MessageCopyMenu
        key={sessionKey}
        scrollerRef={scrollerRef}
        lastKnownScrollTopRef={lastKnownScrollTopRef}
      />
      <div
        ref={scrollerRef}
        className="min-h-0 flex-1 overflow-y-auto"
        data-testid="message-list-scroller"
      >
        <div
          className="w-full min-h-full transition-[padding] duration-200 ease-out motion-reduce:transition-none"
          style={{
            paddingRight: 'var(--pinned-summary-shift, 0px)',
          }}
        >
          <div
            ref={contentRef}
            data-testid={contentTestId}
            className={
              contentClassName ??
              'mx-auto flex min-h-full w-full max-w-3xl flex-col gap-4 px-6 pb-44 pt-8'
            }
          >
          {compactActivity
            ? renderCompactTurns(
                effectiveMessages,
                isRunActive,
                activeTurnStartedAt,
                effectiveIsCompacting,
                activityStatus,
                {
                  onApproveTool,
                  onRejectTool,
                  onEditMessage,
                  onRetryMessage,
                  onForkMessage,
                  onExecuteHook,
                  toolOverlays,
                  isBotSession,
                  flashingTurnKeys,
                  worktreeSetup,
                  onRetryWorktreeSetup,
                  onContinueAnywayWorktreeSetup,
                  onAutoFixWorktreeSetup,
                  onToggleWorktreeSetupDetails,
                },
                {
                  expandedAllHistory,
                  onExpandAllHistory: () => setExpandedAllHistory(true),
                  maxVisibleTurns: maxInitialTurns,
                  suppressPendingPlaceholder,
                  t,
                },
              )
            : (() => {
                const shouldWindowMessages =
                  !expandedAllHistory && effectiveMessages.length > DEFAULT_WINDOWED_MESSAGES
                const hiddenCount = shouldWindowMessages
                  ? effectiveMessages.length - DEFAULT_WINDOWED_MESSAGES
                  : 0
                const visibleMessages = shouldWindowMessages
                  ? effectiveMessages.slice(hiddenCount)
                  : effectiveMessages

                return (
                  <>
                    {hiddenCount > 0 && (
                      <div className="flex justify-center py-2">
                        <button
                          type="button"
                          data-testid="load-earlier-messages-button"
                          onClick={() => setExpandedAllHistory(true)}
                          className="flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
                        >
                          <span>
                            {t('chat.loadEarlierMessages', {
                              count: hiddenCount,
                              defaultValue: `Expand ${hiddenCount} earlier messages`,
                            })}
                          </span>
                        </button>
                      </div>
                    )}
                    {visibleMessages.map((message, index) => {
                      if (message.kind === 'compaction') {
                        return <CompactionDivider key={message.id} />
                      }
                      // User message edit menus must escape the row's paint bounds.
                      const isUser = message.role === 'user'
                      const isPendingUser =
                        isUser && Boolean((message as any).pendingStatus) && !isBotSession
                      const isHighlighted = !isUser && flashingTurnKeys.has(message.id)
                      const followedByCompaction = index === visibleMessages.length - 1
                        ? effectiveIsCompacting
                        : visibleMessages[index + 1]?.kind === 'compaction'
                      return (
                        <div
                          key={message.id}
                          data-user-turn={isUser || undefined}
                          data-bot-turn-key={!isUser ? message.id : undefined}
                          className={cn(
                            '[contain-intrinsic-size:120px]',
                            isUser || isHighlighted ? 'overflow-visible' : '[content-visibility:auto]',
                            isPendingUser && 'py-1',
                          )}
                        >
                          <MessageItem
                            message={message}
                            onApproveTool={onApproveTool}
                            onRejectTool={onRejectTool}
                            onEditMessage={onEditMessage}
                            onRetry={
                              onRetryMessage
                                ? () => onRetryMessage(message.id)
                                : undefined
                            }
                            onFork={
                              onForkMessage
                                ? () => onForkMessage(message.id)
                                : undefined
                            }
                            onExecuteHook={
                              onExecuteHook
                                ? () => onExecuteHook(message.id)
                                : undefined
                            }
                            toolOverlays={toolOverlays}
                            isBotSession={isBotSession}
                            suppressActions={!isUser && followedByCompaction}
                            highlightUnread={isHighlighted}
                          />
                        </div>
                      )
                    })}
                  </>
                )
              })()}
          {!compactActivity && effectiveIsCompacting ? (
            <CompactionDivider pending />
          ) : null}
          {!compactActivity && activityStatus ? (
            isBotSession ? (
              <BotStatusBubble>{activityStatus}</BotStatusBubble>
            ) : (
              activityStatus
            )
          ) : null}
          </div>
          <div
            ref={floatingInsetRef}
            aria-hidden
            data-testid="message-list-floating-inset"
            style={{ height: 'var(--floating-cover-inset, 0px)', flexShrink: 0 }}
          />
        </div>
      </div>
    </div>
  )
}

function renderCompactTurns(
  messages: DisplayMessage[],
  isRunActive: boolean,
  activeTurnStartedAt: number | undefined,
  isCompacting: boolean,
  activityStatus: React.ReactElement | null,
  handlers: CompactTurnHandlers,
  windowOptions?: {
    expandedAllHistory?: boolean
    onExpandAllHistory?: () => void
    maxVisibleTurns?: number
    suppressPendingPlaceholder?: boolean
    t?: (key: string, options?: Record<string, unknown>) => string
  },
) {
  const turns = groupChatTurns(messages)
  const nodes: React.ReactNode[] = []
  let worktreeCardRendered = false

  const maxTurns = windowOptions?.maxVisibleTurns ?? DEFAULT_WINDOWED_TURNS
  const shouldWindow = !windowOptions?.expandedAllHistory && turns.length > maxTurns
  const hiddenCount = shouldWindow ? turns.length - maxTurns : 0
  const visibleTurns = shouldWindow ? turns.slice(hiddenCount) : turns

  if (hiddenCount > 0) {
    const t = windowOptions?.t
    nodes.push(
      <div key="expand-earlier-turns-wrapper" className="flex justify-center py-2">
        <button
          type="button"
          data-testid="load-earlier-turns-button"
          onClick={windowOptions?.onExpandAllHistory}
          className="flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-1 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <span>
            {t
              ? t('chat.loadEarlierTurns', {
                  count: hiddenCount,
                  defaultValue: `Expand ${hiddenCount} earlier turns`,
                })
              : `Expand ${hiddenCount} earlier turns`}
          </span>
        </button>
      </div>,
    )
  }

  // Find the index of the assistant turn that is currently actively running.
  // When messages are queued or steered during an active run, those user turns are pending (not yet sent to LLM),
  // so the active run belongs to the assistant turn before the pending user turns.
  let activeAssistantTurnIndex = -1
  if (isRunActive) {
    for (let i = visibleTurns.length - 1; i >= 0; i--) {
      const t = visibleTurns[i]
      if (t.type === 'assistant') {
        activeAssistantTurnIndex = i
        break
      }
      if (t.type === 'user' && Boolean((t.message as any).pendingStatus)) {
        continue
      }
      break
    }
  }

  visibleTurns.forEach((turn, index) => {
    if (turn.type === 'compaction') {
      nodes.push(
        <div key={turn.message.id} className="[content-visibility:auto] [contain-intrinsic-size:40px]">
          <CompactionDivider />
        </div>,
      )
      return
    }
    if (turn.type === 'user') {
      const isPendingUser = Boolean((turn.message as any).pendingStatus) && !handlers.isBotSession
      nodes.push(
        <div
          key={turn.message.id}
          data-user-turn
          className={cn(
            // Paint containment would clip the inline skill menu outside this row.
            '[contain-intrinsic-size:100px] overflow-visible',
            isPendingUser && 'py-1',
          )}
        >
          <MessageItem
            message={turn.message}
            onApproveTool={handlers.onApproveTool}
            onRejectTool={handlers.onRejectTool}
            onEditMessage={handlers.onEditMessage}
            toolOverlays={handlers.toolOverlays}
            isBotSession={handlers.isBotSession}
          />
        </div>,
      )
      if (
        !worktreeCardRendered &&
        handlers.worktreeSetup &&
        handlers.worktreeSetup.status !== 'pending'
      ) {
        nodes.push(
          <WorktreeSetupCard
            key="worktree-setup-card"
            setup={handlers.worktreeSetup}
            onRetry={handlers.onRetryWorktreeSetup}
            onContinueAnyway={handlers.onContinueAnywayWorktreeSetup}
            onAutoFix={handlers.onAutoFixWorktreeSetup}
            onToggleDetails={handlers.onToggleWorktreeSetupDetails}
          />,
        )
        worktreeCardRendered = true
      }
      return
    }
    const live = isRunActive && index === activeAssistantTurnIndex
    const displayedTurn =
      live && activeTurnStartedAt !== undefined
        ? { ...turn, startedAt: activeTurnStartedAt }
        : turn
    const turnKey = compactAssistantTurnKey(turn)
    const isHighlighted = Boolean(handlers.flashingTurnKeys?.has(turnKey))
    nodes.push(
      <div
        key={turnKey}
        data-bot-turn-key={turnKey}
        className={cn(
          '[contain-intrinsic-size:120px]',
          isHighlighted ? 'overflow-visible' : '[content-visibility:auto]',
        )}
      >
        <CompactAssistantTurn
          turn={displayedTurn}
          live={live}
          compacting={isCompacting && index === activeAssistantTurnIndex}
          activityStatus={live ? activityStatus : null}
          highlightUnread={isHighlighted}
          handlers={handlers}
        />
      </div>,
    )
  })

  if (
    !worktreeCardRendered &&
    handlers.worktreeSetup &&
    handlers.worktreeSetup.status !== 'pending'
  ) {
    nodes.unshift(
      <WorktreeSetupCard
        key="worktree-setup-card"
        setup={handlers.worktreeSetup}
        onRetry={handlers.onRetryWorktreeSetup}
        onContinueAnyway={handlers.onContinueAnywayWorktreeSetup}
        onAutoFix={handlers.onAutoFixWorktreeSetup}
        onToggleDetails={handlers.onToggleWorktreeSetupDetails}
      />,
    )
  }

  const lastTurn = turns[turns.length - 1]
  const lastTurnIsPendingUser =
    lastTurn?.type === 'user' && Boolean((lastTurn.message as any).pendingStatus)

  const needsPendingAssistantTurn =
    !windowOptions?.suppressPendingPlaceholder &&
    isRunActive &&
    lastTurn?.type !== 'assistant' &&
    !lastTurnIsPendingUser &&
    activeAssistantTurnIndex === -1

  if (needsPendingAssistantTurn) {
    nodes.push(
      <CompactAssistantTurn
        key="pending-assistant-turn"
        turn={{
          type: 'assistant',
          items: [],
          startedAt: activeTurnStartedAt ?? pendingAssistantStartedAt(turns),
        }}
        live
        compacting={isCompacting}
        activityStatus={activityStatus}
        handlers={handlers}
      />,
    )
  } else if (isCompacting && lastTurn?.type !== 'assistant') {
    nodes.push(<CompactionDivider key="compaction-progress" pending />)
  }
  if (activityStatus && activeAssistantTurnIndex === -1 && !needsPendingAssistantTurn) {
    nodes.push(activityStatus)
  }
  return nodes
}

interface CompactTurnHandlers {
  onApproveTool: (toolId: string) => void
  onRejectTool: (toolId: string) => void
  onEditMessage?: (messageId: string, text: string, references?: { start: number; name: string }[]) => void | Promise<void>
  onRetryMessage?: (messageId: string) => void | Promise<void>
  onForkMessage?: (messageId: string) => void | Promise<void>
  onExecuteHook?: (messageId: string) => void | Promise<void>
  toolOverlays?: Readonly<Record<string, ToolLiveOverlay>>
  isBotSession?: boolean
  flashingTurnKeys?: ReadonlySet<string>
  worktreeSetup?: WorktreeSessionSetup
  onRetryWorktreeSetup?: () => void
  onContinueAnywayWorktreeSetup?: () => void
  onAutoFixWorktreeSetup?: () => void
  onToggleWorktreeSetupDetails?: () => void
}

function CompactAssistantTurn({
  turn,
  live,
  compacting,
  activityStatus,
  highlightUnread = false,
  handlers,
}: {
  turn: Extract<ChatTurn, { type: 'assistant' }>
  live: boolean
  compacting: boolean
  activityStatus?: React.ReactNode
  highlightUnread?: boolean
  handlers: CompactTurnHandlers
}) {
  const messages = assistantTurnMessages(turn)
  const merged = mergeAssistantTurn(messages, turn.startedAt, live, turn.pausedMs)
  const last = messages[messages.length - 1]
  const hasCompaction = turn.items.some((item) => item.type === 'compaction')
  const onRetryMessage = handlers.onRetryMessage
  const onForkMessage = handlers.onForkMessage
  const onExecuteHook = handlers.onExecuteHook
  const targetId = last ? last.id : merged.id
  if (!hasCompaction && !compacting) {
    return (
      <MessageItem
        message={merged}
        onApproveTool={handlers.onApproveTool}
        onRejectTool={handlers.onRejectTool}
        onEditMessage={handlers.onEditMessage}
        onRetry={
          onRetryMessage
            ? () => onRetryMessage(targetId)
            : undefined
        }
        onFork={
          onForkMessage
            ? () => onForkMessage(targetId)
            : undefined
        }
        onExecuteHook={
          onExecuteHook
            ? () => onExecuteHook(targetId)
            : undefined
        }
        toolOverlays={handlers.toolOverlays}
        compactActivity
        isBotSession={handlers.isBotSession}
        highlightUnread={highlightUnread}
        activityStatus={activityStatus}
        collapsedText={
          last ? trailingAssistantText(last.parts, last.content) : undefined
        }
      />
    )
  }
  return (
    <CompactAssistantTurnWithCompaction
      turn={turn}
      merged={merged}
      last={last}
      compacting={compacting}
      activityStatus={activityStatus}
      highlightUnread={highlightUnread}
      handlers={handlers}
    />
  )
}

interface AssistantMessagesSection {
  type: 'messages'
  messages: DisplayChatMessage[]
  merged: DisplayChatMessage
  isCutByCompaction: boolean
}

interface AssistantCompactionSection {
  type: 'compaction'
  message: DisplayCompaction
}

type AssistantTurnSection = AssistantMessagesSection | AssistantCompactionSection

function splitAssistantTurnSections(
  items: readonly AssistantTurnItem[],
  startedAt: number,
  live: boolean,
  pausedMs?: number,
  compacting = false,
): AssistantTurnSection[] {
  const sections: AssistantTurnSection[] = []
  let currentMessages: DisplayChatMessage[] = []

  const flushMessages = (isFollowedByCompaction: boolean, isLastStage: boolean) => {
    if (currentMessages.length === 0) return
    const isCutByCompaction = isFollowedByCompaction || (compacting && isLastStage)
    const stageLive = !isCutByCompaction && live

    const messagesToMerge = isCutByCompaction
      ? currentMessages.map((msg) =>
          msg.status === 'streaming'
            ? { ...msg, status: 'done' as const }
            : msg,
        )
      : currentMessages

    const stageMerged = mergeAssistantTurn(
      messagesToMerge,
      messagesToMerge[0]?.createdAt ?? startedAt,
      stageLive,
      pausedMs,
    )

    const finalMerged =
      isCutByCompaction && stageMerged.status === 'streaming'
        ? { ...stageMerged, status: 'done' as const }
        : stageMerged

    sections.push({
      type: 'messages',
      messages: currentMessages,
      merged: finalMerged,
      isCutByCompaction,
    })
    currentMessages = []
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.type === 'compaction') {
      flushMessages(true, false)
      sections.push({
        type: 'compaction',
        message: item.message,
      })
    } else {
      currentMessages.push(item.message)
    }
  }
  flushMessages(false, true)

  return sections
}

function CompactAssistantTurnWithCompaction({
  turn,
  merged,
  last,
  compacting,
  activityStatus,
  highlightUnread = false,
  handlers,
}: {
  turn: Extract<ChatTurn, { type: 'assistant' }>
  merged: DisplayChatMessage
  last: DisplayChatMessage | undefined
  compacting: boolean
  activityStatus?: React.ReactNode
  highlightUnread?: boolean
  handlers: CompactTurnHandlers
}) {
  const chatRenderers = useChatRenderers()
  const [historyOpen, setHistoryOpen] = useState(
    () => merged.status === 'streaming',
  )

  useEffect(() => {
    if (merged.status === 'streaming') {
      setHistoryOpen(true)
      return
    }
    if (
      merged.status === 'done' ||
      merged.status === 'error' ||
      merged.status === 'aborted'
    ) {
      setHistoryOpen(false)
    }
  }, [merged.status])

  const streaming = merged.status === 'streaming'
  const terminal =
    merged.status === 'done' ||
    merged.status === 'error' ||
    merged.status === 'aborted'
  const visible = hasVisibleTurnContent(merged.parts, merged.content)
  const showFull = streaming || historyOpen
  const isInterrupted =
    !streaming &&
    (merged.status === 'aborted' ||
      merged.status === 'error' ||
      (merged as any).interrupted === true)

  const onRetryMessage = handlers.onRetryMessage
  const onForkMessage = handlers.onForkMessage
  const onExecuteHook = handlers.onExecuteHook
  const targetId = last ? last.id : merged.id

  const sections = splitAssistantTurnSections(
    turn.items,
    turn.startedAt,
    streaming,
    turn.pausedMs,
    compacting,
  )

  let lastMessagesSectionIndex = -1
  for (let i = sections.length - 1; i >= 0; i--) {
    if (sections[i].type === 'messages') {
      lastMessagesSectionIndex = i
      break
    }
  }

  const isBotSession = Boolean(handlers.isBotSession)
  const showTurnHeader = !isBotSession
  const lastSection = sections[sections.length - 1]
  const showTrailingBotProcessing =
    isBotSession &&
    streaming &&
    !compacting &&
    (lastSection === undefined ||
      lastSection.type === 'compaction' ||
      !hasVisibleBotBody(
        lastSection.merged.parts,
        lastSection.merged.content,
        chatRenderers,
      ))
  const innerContent = (
    <>
      {showTurnHeader ? (
        <TurnHeader
          startedAt={merged.createdAt}
          completedAt={(merged as any).completedAt}
          streaming={streaming}
          status={merged.status}
          interrupted={isInterrupted}
          expanded={historyOpen}
          pausedMs={(merged as any).pausedMs}
          onToggle={
            terminal && visible
              ? () => setHistoryOpen((open) => !open)
              : undefined
          }
        />
      ) : null}
      {showFull
        ? sections.map((section, index) => {
            if (section.type === 'compaction') {
              return <CompactionDivider key={section.message.id} />
            }
            const isLast = index === lastMessagesSectionIndex
            const stageLast = section.messages[section.messages.length - 1]
            const stageTargetId = isLast ? targetId : (stageLast?.id ?? section.merged.id)
            return (
              <MessageItem
                key={section.merged.id}
                message={section.merged}
                onApproveTool={handlers.onApproveTool}
                onRejectTool={handlers.onRejectTool}
                onEditMessage={handlers.onEditMessage}
                onRetry={
                  onRetryMessage
                    ? () => onRetryMessage(stageTargetId)
                    : undefined
                }
                onFork={
                  onForkMessage
                    ? () => onForkMessage(stageTargetId)
                    : undefined
                }
                onExecuteHook={
                  onExecuteHook
                    ? () => onExecuteHook(stageTargetId)
                    : undefined
                }
                toolOverlays={handlers.toolOverlays}
                compactActivity
                isBotSession={isBotSession}
                suppressBotBubble={isBotSession}
                suppressTurnHeader
                forceExpanded
                suppressActions={section.isCutByCompaction}
              />
            )
          })
        : (
            <>
              {sections.map((section, index) => {
                if (section.type === 'compaction') {
                  return <CompactionDivider key={section.message.id} />
                }
                const isLast = index === lastMessagesSectionIndex
                if (!isLast) {
                  const standaloneParts = Array.isArray(section.merged.parts)
                    ? (isBotSession
                        ? section.merged.parts
                        : expandNestedSubagentParts(
                            section.merged.parts,
                            handlers.toolOverlays,
                          )
                      ).filter(
                        (part) =>
                          part.type === 'tool_call' &&
                          resolvePartGroupKey(part, chatRenderers) === 'standalone' &&
                          (!isBotSession || isRenderableStandalonePart(part)),
                      )
                    : []
                  if (standaloneParts.length === 0) {
                    return null
                  }
                  return (
                    <MessageItem
                      key={section.merged.id}
                      message={
                        isBotSession
                          ? { ...section.merged, content: '', parts: standaloneParts }
                          : { ...section.merged, content: '' }
                      }
                      onApproveTool={handlers.onApproveTool}
                      onRejectTool={handlers.onRejectTool}
                      toolOverlays={handlers.toolOverlays}
                      compactActivity
                      isBotSession={isBotSession}
                      suppressBotBubble={isBotSession}
                      suppressTurnHeader
                      suppressActions
                      collapsedText=""
                    />
                  )
                }
                return (
                  <MessageItem
                    key={section.merged.id}
                    message={section.merged}
                    onApproveTool={handlers.onApproveTool}
                    onRejectTool={handlers.onRejectTool}
                    onEditMessage={handlers.onEditMessage}
                    onRetry={
                      onRetryMessage
                        ? () => onRetryMessage(targetId)
                        : undefined
                    }
                    onFork={
                      onForkMessage
                        ? () => onForkMessage(targetId)
                        : undefined
                    }
                    onExecuteHook={
                      onExecuteHook
                        ? () => onExecuteHook(targetId)
                        : undefined
                    }
                    toolOverlays={handlers.toolOverlays}
                    compactActivity
                    isBotSession={isBotSession}
                    suppressBotBubble={isBotSession}
                    suppressTurnHeader
                    suppressActions={section.isCutByCompaction}
                    collapsedText={trailingAssistantText(
                      last?.parts,
                      last?.content ?? merged.content,
                    )}
                  />
                )
              })}
            </>
          )}
      {compacting ? <CompactionDivider pending /> : null}
      {showTrailingBotProcessing ? (
        <BotProcessingIndicator className={sections.length > 0 ? 'mt-2' : undefined} />
      ) : null}
      {activityStatus}
    </>
  )

  if (isBotSession) {
    const hasAssistantMessages = lastMessagesSectionIndex !== -1
    const hasVisibleBotContent =
      hasVisibleBotBody(merged.parts, merged.content, chatRenderers) ||
      merged.status === 'error'
    return (
      <BotMessageBubble
        timestamp={
          hasAssistantMessages && hasVisibleBotContent
            ? resolveBotMessageTimestamp(merged)
            : undefined
        }
        highlightUnread={highlightUnread}
      >
        {innerContent}
      </BotMessageBubble>
    )
  }

  return <div className="w-full text-[14px]">{innerContent}</div>
}

function BotStatusBubble({ children }: { children: ReactNode }) {
  return <BotMessageBubble>{children}</BotMessageBubble>
}

function findLastUserMessage(
  messages: readonly DisplayMessage[],
): DisplayChatMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index]
    if (item && item.kind === 'message' && item.role === 'user') {
      return item
    }
  }
  return undefined
}

function compactAssistantTurnKey(
  turn: Extract<ChatTurn, { type: 'assistant' }>,
): string {
  const first = turn.items[0]
  return (first?.type === 'message' ? first.message.id : first?.message.id) ?? `assistant-turn-${turn.startedAt}`
}

function pendingAssistantStartedAt(turns: readonly ChatTurn[]): number {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn?.type === 'user') return turn.message.createdAt
    if (turn?.type === 'assistant') return turn.startedAt
  }
  return Date.now()
}

function escapeCssAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function isVisibleBotAssistantMessage(
  message: DisplayChatMessage,
  _toolOverlays?: Readonly<Record<string, ToolLiveOverlay>>,
  chatRenderers?: readonly any[],
): boolean {
  if (message.role !== 'assistant') return false
  if (message.status === 'streaming' || message.status === 'error') return true
  return hasVisibleBotBody(message.parts, message.content, chatRenderers)
}

function isVisibleBotAssistantTurn(
  turn: Extract<ChatTurn, { type: 'assistant' }>,
  _toolOverlays?: Readonly<Record<string, ToolLiveOverlay>>,
  chatRenderers?: readonly any[],
): boolean {
  const messages = assistantTurnMessages(turn)
  if (messages.length === 0) return false
  const merged = mergeAssistantTurn(messages, turn.startedAt, false, turn.pausedMs)
  if (merged.status === 'streaming' || merged.status === 'error') return true
  return hasVisibleBotBody(merged.parts, merged.content, chatRenderers)
}

export function findLastVisibleBotAssistantMessageId(
  messages: readonly DisplayMessage[],
  toolOverlays?: Readonly<Record<string, ToolLiveOverlay>>,
  chatRenderers?: readonly any[],
): string | undefined {
  const turns = groupChatTurns(messages)
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (!turn || turn.type !== 'assistant') continue
    if (!isVisibleBotAssistantTurn(turn, toolOverlays, chatRenderers)) continue
    const turnMessages = assistantTurnMessages(turn)
    const last = turnMessages[turnMessages.length - 1]
    if (last?.id) return last.id
  }
  return undefined
}

interface UnreadBotRevealTargets {
  firstIndex: number
  scrollTargetKey: string
  highlightKeys: string[]
}

function resolveUnreadBotRevealTargets(
  turns: readonly ChatTurn[],
  afterMessageId: string | undefined,
  toolOverlays?: Readonly<Record<string, ToolLiveOverlay>>,
  chatRenderers?: readonly any[],
): UnreadBotRevealTargets | null {
  const visibleTurns: Array<{ index: number; key: string; messageIds: Set<string> }> = []
  let anchorTurnIndex = -1

  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]
    if (!turn || turn.type !== 'assistant') continue
    const turnMessages = assistantTurnMessages(turn)
    const messageIds = new Set(turnMessages.map((msg) => msg.id))
    if (afterMessageId && messageIds.has(afterMessageId)) {
      anchorTurnIndex = index
    }
    if (isVisibleBotAssistantTurn(turn, toolOverlays, chatRenderers)) {
      visibleTurns.push({
        index,
        key: compactAssistantTurnKey(turn),
        messageIds,
      })
    }
  }

  if (visibleTurns.length === 0) return null

  if (anchorTurnIndex >= 0) {
    const newerTurns = visibleTurns.filter((item) => item.index > anchorTurnIndex)
    if (newerTurns.length > 0) {
      return {
        firstIndex: newerTurns[0].index,
        scrollTargetKey: newerTurns[0].key,
        highlightKeys: [newerTurns[0].key],
      }
    }
  }

  const latest = visibleTurns[visibleTurns.length - 1]
  return {
    firstIndex: latest.index,
    scrollTargetKey: latest.key,
    highlightKeys: [latest.key],
  }
}

function resolveNonCompactUnreadBotRevealTargets(
  messages: readonly DisplayMessage[],
  afterMessageId: string | undefined,
  toolOverlays?: Readonly<Record<string, ToolLiveOverlay>>,
  chatRenderers?: readonly any[],
): UnreadBotRevealTargets | null {
  const visibleMessages: Array<{ index: number; key: string }> = []
  let anchorIndex = -1

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message || message.kind !== 'message' || message.role !== 'assistant') continue
    if (afterMessageId && message.id === afterMessageId) {
      anchorIndex = index
    }
    if (isVisibleBotAssistantMessage(message, toolOverlays, chatRenderers)) {
      visibleMessages.push({ index, key: message.id })
    }
  }

  if (visibleMessages.length === 0) return null

  if (anchorIndex >= 0) {
    const newer = visibleMessages.filter((item) => item.index > anchorIndex)
    if (newer.length > 0) {
      return {
        firstIndex: newer[0].index,
        scrollTargetKey: newer[0].key,
        highlightKeys: [newer[0].key],
      }
    }
  }

  const latest = visibleMessages[visibleMessages.length - 1]
  return {
    firstIndex: latest.index,
    scrollTargetKey: latest.key,
    highlightKeys: [latest.key],
  }
}
