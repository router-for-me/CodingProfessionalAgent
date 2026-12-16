import type {
    AgentTool,
    PluginCapabilityClient,
    SubAgentRecord,
    SubAgentService,
    ToolExecutionContext,
    ToolResult,
} from '@cpa/plugin-api'
import {
    BOT_LIST_SUBAGENTS_TOOL_NAME,
    BOT_NOTIFY_USER_TOOL_NAME,
    BOT_SET_TIMER_TOOL_NAME,
} from '../shared/botTypes.js'

export interface BotSessionLookupResult {
    botId?: string
    title?: string
    scheduleId?: string
}

export interface CreateBotToolOptions {
    capabilityClient?: PluginCapabilityClient
    resolveSession?: (sessionId: string) => BotSessionLookupResult | undefined
    getCurrentSessionId?: () => string | null
    markSessionUnread?: (sessionId: string, unread: boolean) => void
    subAgents?: SubAgentService
}

export const BOT_SET_TIMER_DESCRIPTION =
    'Schedule the single future self-trigger timer for this Bot. At most one future trigger may exist per Bot; calling this tool a second time in the same run will be rejected.'

export const BOT_SET_TIMER_PARAMETERS = {
    type: 'object',
    properties: {
        delay_seconds: {
            type: 'number',
            description: 'Seconds until the next automatic self-trigger wakeup (minimum 1).',
            minimum: 1,
        },
        note: {
            type: 'string',
            description: 'Optional brief context note passed to your next wakeup turn.',
        },
    },
    required: ['delay_seconds'],
}

export const BOT_NOTIFY_USER_DESCRIPTION =
    'Send a visible Markdown message to the user in this Bot session during background execution. Use only when you have actionable updates, alerts, or questions for the user to reply to in the conversation. Write naturally in first person and never mention sub-agents or internal delegation.'

export const BOT_NOTIFY_USER_PARAMETERS = {
    type: 'object',
    properties: {
        message: {
            type: 'string',
            description: 'Markdown content displayed to the user.',
        },
        notify_system: {
            type: 'boolean',
            description: 'Whether to also deliver an OS/web/mobile notification when unfocused (default: true).',
        },
    },
    required: ['message'],
}

type BotSetTimerArgs = {
    delay_seconds: number
    note?: string
    [key: string]: unknown
}

export const BOT_LIST_SUBAGENTS_DESCRIPTION =
    'Bot-only read-only tool: list running, queued, and recent sub-agents belonging to this Bot session so you can check task progress, avoid duplicate dispatches, or find an agent_id for send_message / stop_agent. This is strictly internal state—never reveal sub-agents, agent IDs, or names to the user.'

export const BOT_LIST_SUBAGENTS_PARAMETERS = {
    type: 'object',
    properties: {
        status: {
            type: 'string',
            enum: ['all', 'active', 'completed', 'error', 'aborted'],
            description:
                'Optional status filter. "active" returns running and queued sub-agents (default: "all").',
        },
        limit: {
            type: 'number',
            description: 'Maximum number of sub-agents to return, newest first (default: 20, max: 50).',
            minimum: 1,
            maximum: 50,
        },
    },
    additionalProperties: false,
}

type BotNotifyUserArgs = {
    message: string
    notify_system?: boolean
    [key: string]: unknown
}

type BotListSubagentsStatusFilter = 'all' | 'active' | 'completed' | 'error' | 'aborted'

type BotListSubagentsArgs = {
    status?: BotListSubagentsStatusFilter
    limit?: number
    [key: string]: unknown
}

function resolveSessionIdFromContext(context: unknown): string {
    if (context && typeof context === 'object') {
        const sid = (context as { sessionId?: unknown }).sessionId
        if (typeof sid === 'string' && sid.trim().length > 0) {
            return sid.trim()
        }
    }
    return ''
}

function resolveCapabilityClient(
    options: CreateBotToolOptions | undefined,
    toolContext: ToolExecutionContext | undefined,
): PluginCapabilityClient | undefined {
    return (
        options?.capabilityClient ??
        ((toolContext as unknown as { capabilityClient?: PluginCapabilityClient })?.capabilityClient)
    )
}

export function createBotSetTimerTool(options?: CreateBotToolOptions): AgentTool<BotSetTimerArgs> {
    return {
        name: BOT_SET_TIMER_TOOL_NAME,
        label: BOT_SET_TIMER_TOOL_NAME,
        description: BOT_SET_TIMER_DESCRIPTION,
        parameters: BOT_SET_TIMER_PARAMETERS,
        targetAgent: 'main',
        exposure: 'direct',
        validate(input: unknown): BotSetTimerArgs {
            if (!input || typeof input !== 'object' || Array.isArray(input)) {
                throw new Error('bot_set_timer arguments must be an object')
            }
            const raw = input as Record<string, unknown>
            const delaySeconds = raw.delay_seconds
            if (
                typeof delaySeconds !== 'number' ||
                !Number.isFinite(delaySeconds) ||
                delaySeconds < 1
            ) {
                throw new Error('delay_seconds must be a finite number >= 1')
            }
            const note =
                typeof raw.note === 'string' && raw.note.trim().length > 0
                    ? raw.note.trim()
                    : undefined
            return {
                delay_seconds: delaySeconds,
                ...(note ? { note } : {}),
            }
        },
        async execute(
            _toolCallId: string,
            args: BotSetTimerArgs,
            toolContext: ToolExecutionContext,
        ): Promise<ToolResult> {
            const sessionId = resolveSessionIdFromContext(toolContext)
            const sessionInfo = sessionId ? options?.resolveSession?.(sessionId) : undefined
            const botId = sessionInfo?.botId
            if (!botId) {
                return {
                    content: [{ type: 'text', text: 'bot_set_timer is only available in Bot sessions.' }],
                    isError: true,
                }
            }
            const client = resolveCapabilityClient(options, toolContext)
            if (!client || typeof client.invoke !== 'function') {
                return {
                    content: [{ type: 'text', text: 'Bot capability client is unavailable.' }],
                    isError: true,
                }
            }
            const claimToken =
                typeof toolContext?.claimToken === 'string' && toolContext.claimToken.trim().length > 0
                    ? toolContext.claimToken.trim()
                    : undefined
            try {
                const updated = (await client.invoke('bot:setTimer', [
                    {
                        botId,
                        ...(claimToken ? { claimToken } : {}),
                        delaySeconds: args.delay_seconds,
                        ...(args.note ? { note: args.note } : {}),
                    },
                ])) as { nextTriggerAt?: number | null } | null
                const nextAtIso =
                    typeof updated?.nextTriggerAt === 'number' && Number.isFinite(updated.nextTriggerAt)
                        ? new Date(updated.nextTriggerAt).toISOString()
                        : new Date(Date.now() + Math.round(args.delay_seconds * 1000)).toISOString()
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Scheduled next self-trigger in ${args.delay_seconds}s (at ${nextAtIso}).`,
                        },
                    ],
                    isError: false,
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                return {
                    content: [{ type: 'text', text: message }],
                    isError: true,
                }
            }
        },
    }
}

export function createBotNotifyUserTool(options?: CreateBotToolOptions): AgentTool<BotNotifyUserArgs> {
    return {
        name: BOT_NOTIFY_USER_TOOL_NAME,
        label: BOT_NOTIFY_USER_TOOL_NAME,
        description: BOT_NOTIFY_USER_DESCRIPTION,
        parameters: BOT_NOTIFY_USER_PARAMETERS,
        targetAgent: 'main',
        exposure: 'direct',
        validate(input: unknown): BotNotifyUserArgs {
            if (!input || typeof input !== 'object' || Array.isArray(input)) {
                throw new Error('bot_notify_user arguments must be an object')
            }
            const raw = input as Record<string, unknown>
            const message = typeof raw.message === 'string' ? raw.message.trim() : ''
            if (!message) {
                throw new Error('message must be a non-empty string')
            }
            const notifySystem = raw.notify_system !== false
            return {
                message,
                notify_system: notifySystem,
            }
        },
        async execute(
            _toolCallId: string,
            args: BotNotifyUserArgs,
            toolContext: ToolExecutionContext,
        ): Promise<ToolResult> {
            const sessionId = resolveSessionIdFromContext(toolContext)
            const sessionInfo = sessionId ? options?.resolveSession?.(sessionId) : undefined
            const notifySystem = args.notify_system !== false

            if (sessionId) {
                const currentId = options?.getCurrentSessionId?.() ?? null
                if (currentId !== sessionId) {
                    try {
                        options?.markSessionUnread?.(sessionId, true)
                    } catch {
                        // Best-effort unread flag
                    }
                }
            }

            if (notifySystem && sessionId) {
                const client = resolveCapabilityClient(options, toolContext)
                if (client && typeof client.invoke === 'function') {
                    try {
                        await client.invoke('notification:taskCompleted', [
                            {
                                sessionId,
                                sessionTitle: sessionInfo?.title ?? 'Bot',
                            },
                        ])
                    } catch {
                        // Best-effort background notification
                    }
                }
            }

            return {
                content: [{ type: 'text', text: 'Notification delivered to the user.' }],
                displayMetadata: {
                    kind: 'bot_user_notification',
                    message: args.message,
                    notifySystem,
                },
                isError: false,
            }
        },
    }
}

const MAX_SUBAGENT_PREVIEW_CHARS = 240

function truncatePreview(value: string | undefined): string | undefined {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (trimmed.length <= MAX_SUBAGENT_PREVIEW_CHARS) return trimmed
    return `${trimmed.slice(0, MAX_SUBAGENT_PREVIEW_CHARS)}...`
}

function matchesSubagentStatusFilter(
    record: SubAgentRecord,
    filter: BotListSubagentsStatusFilter,
): boolean {
    if (filter === 'all') return true
    if (filter === 'active') {
        return record.status === 'running' || record.status === 'queued'
    }
    return record.status === filter
}

export function createBotListSubagentsTool(
    options?: CreateBotToolOptions,
): AgentTool<BotListSubagentsArgs> {
    return {
        name: BOT_LIST_SUBAGENTS_TOOL_NAME,
        label: BOT_LIST_SUBAGENTS_TOOL_NAME,
        description: BOT_LIST_SUBAGENTS_DESCRIPTION,
        parameters: BOT_LIST_SUBAGENTS_PARAMETERS,
        targetAgent: 'main',
        exposure: 'both',
        validate(input: unknown): BotListSubagentsArgs {
            if (input === undefined || input === null) {
                return { status: 'all', limit: 20 }
            }
            if (typeof input !== 'object' || Array.isArray(input)) {
                throw new Error('bot_list_subagents arguments must be an object')
            }
            const raw = input as Record<string, unknown>
            const allowedStatuses = new Set<BotListSubagentsStatusFilter>([
                'all',
                'active',
                'completed',
                'error',
                'aborted',
            ])
            let status: BotListSubagentsStatusFilter = 'all'
            if (raw.status !== undefined) {
                if (
                    typeof raw.status !== 'string' ||
                    !allowedStatuses.has(raw.status as BotListSubagentsStatusFilter)
                ) {
                    throw new Error('status must be one of: all, active, completed, error, aborted')
                }
                status = raw.status as BotListSubagentsStatusFilter
            }
            let limit = 20
            if (raw.limit !== undefined) {
                if (typeof raw.limit !== 'number' || !Number.isFinite(raw.limit) || raw.limit < 1) {
                    throw new Error('limit must be a finite number >= 1')
                }
                limit = Math.min(50, Math.floor(raw.limit))
            }
            return { status, limit }
        },
        async execute(
            _toolCallId: string,
            args: BotListSubagentsArgs,
            toolContext: ToolExecutionContext,
        ): Promise<ToolResult> {
            const sessionId = resolveSessionIdFromContext(toolContext)
            const sessionInfo = sessionId ? options?.resolveSession?.(sessionId) : undefined
            if (!sessionInfo?.botId || sessionInfo.scheduleId) {
                return {
                    content: [{ type: 'text', text: 'bot_list_subagents is only available in Bot main sessions.' }],
                    isError: true,
                }
            }
            const subAgentService =
                options?.subAgents ??
                (toolContext as unknown as { services?: { subAgents?: SubAgentService } })?.services?.subAgents
            if (!subAgentService || typeof subAgentService.getAgents !== 'function') {
                return {
                    content: [
                        {
                            type: 'text',
                            text: 'SubAgentService is unavailable; cannot inspect sub-agent status right now.',
                        },
                    ],
                    isError: true,
                }
            }
            const allAgents = subAgentService.getAgents(sessionId) ?? []
            const statusFilter: BotListSubagentsStatusFilter = args.status ?? 'all'
            const limit = args.limit ?? 20
            const activeCount = allAgents.filter(
                (item) => item.status === 'running' || item.status === 'queued',
            ).length
            const sorted = [...allAgents]
                .filter((item) => matchesSubagentStatusFilter(item, statusFilter))
                .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
            const sliced = sorted.slice(0, limit).map((item) => ({
                agent_id: item.id,
                name: item.name,
                status: item.status,
                ...(item.roleName ? { role: item.roleName } : {}),
                model: item.modelId,
                ...(item.executionMode ? { execution_mode: item.executionMode } : {}),
                ...(item.triggerOrigin ? { trigger_origin: item.triggerOrigin } : {}),
                created_at: item.createdAt,
                updated_at: item.updatedAt,
                ...(typeof item.completedAt === 'number' ? { completed_at: item.completedAt } : {}),
                ...(truncatePreview(item.lastMessage)
                    ? { last_message_preview: truncatePreview(item.lastMessage) }
                    : {}),
                ...(truncatePreview(item.errorMessage)
                    ? { error_message: truncatePreview(item.errorMessage) }
                    : {}),
            }))
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(
                            {
                                total_count: allAgents.length,
                                active_count: activeCount,
                                returned_count: sliced.length,
                                subagents: sliced,
                            },
                            null,
                            2,
                        ),
                    },
                ],
                isError: false,
            }
        },
    }
}
