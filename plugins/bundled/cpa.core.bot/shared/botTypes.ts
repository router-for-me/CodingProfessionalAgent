import type {
    BotClaimResult,
    BotItem,
    BotPauseReason,
    BotSettleInput,
    BotStatus,
    BotTriggerKind,
    CreateBotInput,
    UpdateBotInput,
} from '@cpa/plugin-api'

export type {
    BotClaimResult,
    BotItem,
    BotPauseReason,
    BotSettleInput,
    BotStatus,
    BotTriggerKind,
    CreateBotInput,
    UpdateBotInput,
}

export const BOT_SET_TIMER_TOOL_NAME = 'bot_set_timer'
export const BOT_NOTIFY_USER_TOOL_NAME = 'bot_notify_user'
export const BOT_LIST_SUBAGENTS_TOOL_NAME = 'bot_list_subagents'
export const BOT_CREATE_PROJECT_TOOL_NAME = 'bot_create_project'
export const BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME = 'bot_search_project_sessions'
export const BOT_CREATE_SESSION_TOOL_NAME = 'bot_create_session'
export const BOT_READ_SESSION_OUTPUT_TOOL_NAME = 'bot_read_session_output'
export const BOT_SEND_SESSION_MESSAGE_TOOL_NAME = 'bot_send_session_message'

export const BOT_PROJECT_SESSION_TOOL_NAMES: readonly string[] = Object.freeze([
    BOT_CREATE_PROJECT_TOOL_NAME,
    BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
    BOT_CREATE_SESSION_TOOL_NAME,
    BOT_READ_SESSION_OUTPUT_TOOL_NAME,
    BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
])

/** Completed project sessions older than 4 hours have cold prompt caches and are excluded from search. */
export const BOT_SEARCH_COMPLETED_SESSION_MAX_AGE_MS = 4 * 60 * 60 * 1000

/**
 * Strict allowlist of tools exposed to Bot main sessions (direct & Code Mode nested).
 * The Bot main agent acts as a lightweight conversational coordinator: heavy execution tools
 * (read/bash/pwsh/web_search/edit/write) are intentionally excluded from the main session so
 * substantive tasks are delegated asynchronously to subagents (which retain full toolsets).
 * The interactive `ask` modal tool is also excluded because Bots must ask the user directly
 * inside the conversation (via normal visible replies or `bot_notify_user` during background wakeups).
 */
export const BOT_ALLOWED_TOOLS: readonly string[] = Object.freeze([
    'memories_search',
    'memories_read',
    'session_search',
    'skill_search',
    'spawn_agent',
    'send_message',
    'stop_agent',
    BOT_LIST_SUBAGENTS_TOOL_NAME,
    BOT_SET_TIMER_TOOL_NAME,
    BOT_NOTIFY_USER_TOOL_NAME,
    ...BOT_PROJECT_SESSION_TOOL_NAMES,
    'exec',
    'wait',
])

/**
 * Allowed tool list when a manually paused Bot answers a one-off user question.
 * Excludes bot_set_timer so manual pauses are never accidentally re-armed.
 */
export const BOT_PAUSED_USER_TURN_ALLOWED_TOOLS: readonly string[] = Object.freeze(
    BOT_ALLOWED_TOOLS.filter((name) => name !== BOT_SET_TIMER_TOOL_NAME),
)

export const BOT_RETRY_DELAYS_MS: readonly number[] = Object.freeze([2000])
export const BOT_FALLBACK_DELAY_MS = 180_000
export const BOT_MAX_CONSECUTIVE_FALLBACK_FAILURES = 3

/**
 * Returns true when the Bot's latest upstream request failed or did not return normally.
 */
export function hasBotConnectionError(
    bot: Pick<BotItem, 'lastError'> | null | undefined,
): boolean {
    return typeof bot?.lastError === 'string' && bot.lastError.trim().length > 0
}

export interface BotSetTimerInput {
    botId: string
    claimToken?: string
    delaySeconds: number
    note?: string
    now?: number
}

export interface BotAbortRunEventPayload {
    botId: string
    sessionId: string
    reason: 'paused' | 'deleted'
}
