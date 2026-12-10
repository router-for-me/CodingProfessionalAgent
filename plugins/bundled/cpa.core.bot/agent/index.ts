import { definePluginEntry } from '@cpa/plugin-sdk'
import {
    AgentRunServiceToken,
    ChatMessageServiceToken,
    FileSystemServiceToken,
    ModelCatalogServiceToken,
    PersistenceServiceToken,
    ProjectServiceToken,
    SessionServiceToken,
    SettingsServiceToken,
    SubAgentServiceToken,
    type BotClaimResult,
    type BotItem,
    type BotSettingsBotSnapshot,
    type BotSettingsLookupResult,
    type HookContribution,
    type HookInput,
    type HookResult,
    type PluginCapabilityClient,
    type PluginContext,
    type SessionRunFinishMeta,
    type SubagentRole,
    type ToolFactoryContext,
    type ToolFactoryContribution,
} from '@cpa/plugin-api'
import {
    buildBotCoreSystemPrompt,
    computeBotSubagentRolesRevision,
    resolveEffectiveBotSubagentRoles,
} from '../shared/botPrompt.js'
import { waitForPendingBotSettingsSave } from '../shared/botSettingsSync.js'
import {
    BOT_ALLOWED_TOOLS,
    BOT_CREATE_PROJECT_TOOL_NAME,
    BOT_CREATE_SESSION_TOOL_NAME,
    BOT_LIST_SUBAGENTS_TOOL_NAME,
    BOT_NOTIFY_USER_TOOL_NAME,
    BOT_PAUSED_USER_TURN_ALLOWED_TOOLS,
    BOT_READ_SESSION_OUTPUT_TOOL_NAME,
    BOT_RETRY_DELAYS_MS,
    BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
    BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
    BOT_SET_TIMER_TOOL_NAME,
} from '../shared/botTypes.js'
import {
    BOT_LIST_SUBAGENTS_DESCRIPTION,
    BOT_LIST_SUBAGENTS_PARAMETERS,
    BOT_NOTIFY_USER_DESCRIPTION,
    BOT_NOTIFY_USER_PARAMETERS,
    BOT_SET_TIMER_DESCRIPTION,
    BOT_SET_TIMER_PARAMETERS,
    createBotListSubagentsTool,
    createBotNotifyUserTool,
    createBotSetTimerTool,
    type BotSessionLookupResult,
} from './botTools.js'
import {
    BOT_CREATE_PROJECT_DESCRIPTION,
    BOT_CREATE_PROJECT_PARAMETERS,
    BOT_CREATE_SESSION_DESCRIPTION,
    BOT_CREATE_SESSION_PARAMETERS,
    BOT_READ_SESSION_OUTPUT_DESCRIPTION,
    BOT_READ_SESSION_OUTPUT_PARAMETERS,
    BOT_SEARCH_PROJECT_SESSIONS_DESCRIPTION,
    BOT_SEARCH_PROJECT_SESSIONS_PARAMETERS,
    BOT_SEND_SESSION_MESSAGE_DESCRIPTION,
    BOT_SEND_SESSION_MESSAGE_PARAMETERS,
    createBotCreateProjectTool,
    createBotCreateSessionTool,
    createBotReadSessionOutputTool,
    createBotSearchProjectSessionsTool,
    createBotSendSessionMessageTool,
    type BotProjectSessionServices,
} from './botProjectSessionTools.js'

export {
    BOT_SET_TIMER_TOOL_NAME,
    BOT_NOTIFY_USER_TOOL_NAME,
    BOT_LIST_SUBAGENTS_TOOL_NAME,
    BOT_CREATE_PROJECT_TOOL_NAME,
    BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
    BOT_CREATE_SESSION_TOOL_NAME,
    BOT_READ_SESSION_OUTPUT_TOOL_NAME,
    BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
    createBotSetTimerTool,
    createBotNotifyUserTool,
    createBotListSubagentsTool,
    createBotCreateProjectTool,
    createBotSearchProjectSessionsTool,
    createBotCreateSessionTool,
    createBotReadSessionOutputTool,
    createBotSendSessionMessageTool,
}

function resolveSessionInfo(
    context: PluginContext,
    factoryContext: ToolFactoryContext | undefined,
    sessionId: string,
): BotSessionLookupResult | undefined {
    try {
        const sessionService =
            factoryContext?.services?.sessions ?? context.getService?.(SessionServiceToken)
        const snapshot = sessionService?.getSnapshot?.()
        if (!Array.isArray(snapshot)) return undefined
        const matched = snapshot.find((item) => item?.id === sessionId)
        if (!matched) return undefined
        const botId =
            typeof matched.botId === 'string' && matched.botId.trim().length > 0
                ? matched.botId.trim()
                : undefined
        const title =
            typeof matched.title === 'string' && matched.title.trim().length > 0
                ? matched.title.trim()
                : undefined
        const scheduleId =
            typeof matched.scheduleId === 'string' && matched.scheduleId.trim().length > 0
                ? matched.scheduleId.trim()
                : undefined
        return { botId, title, scheduleId }
    } catch {
        return undefined
    }
}

function resolveHostServices(
    context: PluginContext,
    factoryContext?: ToolFactoryContext,
): BotProjectSessionServices {
    const fcServices = factoryContext?.services
    const safeGet = <T>(token: any): T | undefined => {
        try {
            return context.getService?.(token) as T | undefined
        } catch {
            return undefined
        }
    }
    return {
        projects: fcServices?.projects ?? safeGet(ProjectServiceToken),
        sessions: fcServices?.sessions ?? safeGet(SessionServiceToken),
        chatMessages: fcServices?.chatMessages ?? safeGet(ChatMessageServiceToken),
        agentRun: fcServices?.agentRun ?? safeGet(AgentRunServiceToken),
        fileSystem: fcServices?.fileSystem ?? safeGet(FileSystemServiceToken),
        models: fcServices?.models ?? safeGet(ModelCatalogServiceToken),
        settings: fcServices?.settings ?? safeGet(SettingsServiceToken),
        persistence: fcServices?.persistence ?? safeGet(PersistenceServiceToken),
        subAgents: fcServices?.subAgents ?? safeGet(SubAgentServiceToken),
    }
}

interface ResolvedBotSettingsSnapshot {
    roles: SubagentRole[]
    promptRevision?: number
    botSnapshot?: BotSettingsBotSnapshot
}

async function resolveBotSubagentRoles(
    context: PluginContext,
    client?: PluginCapabilityClient,
    botId?: string,
): Promise<ResolvedBotSettingsSnapshot> {
    // Wait for any in-flight local Bot settings save so immediate runs see committed settings.
    await waitForPendingBotSettingsSave()

    // Prefer authoritative Main KVStore settings (atomically paired with botSnapshot & promptRevision when botId is supplied).
    if (client && typeof client.invoke === 'function') {
        try {
            const remote = (await client.invoke(
                'bot:getSettings',
                botId ? [botId] : [],
            )) as BotSettingsLookupResult | null | undefined
            if (remote && Array.isArray(remote.subagentRoles)) {
                const botSnapshot =
                    remote.botSnapshot &&
                    typeof remote.botSnapshot === 'object' &&
                    (!botId || remote.botSnapshot.id === botId)
                        ? remote.botSnapshot
                        : undefined
                const promptRevision =
                    typeof botSnapshot?.promptRevision === 'number' &&
                    Number.isFinite(botSnapshot.promptRevision)
                        ? botSnapshot.promptRevision
                        : typeof remote.botPromptRevision === 'number' &&
                            Number.isFinite(remote.botPromptRevision)
                          ? remote.botPromptRevision
                          : undefined
                return {
                    roles: resolveEffectiveBotSubagentRoles(remote),
                    promptRevision,
                    botSnapshot,
                }
            }
        } catch {
            // Fall through to local SettingsService snapshot or built-in defaults.
        }
    }
    try {
        const settingsService = context.getService?.(SettingsServiceToken)
        const localBotSettings = settingsService?.getSnapshot?.()?.bot
        if (localBotSettings) {
            return { roles: resolveEffectiveBotSubagentRoles(localBotSettings) }
        }
    } catch {
        // Ignore when SettingsServiceToken is unavailable in isolated tests.
    }
    return { roles: resolveEffectiveBotSubagentRoles(undefined) }
}

export const botAgentEntry = definePluginEntry({
    runtime: 'agent',
    activate(context: PluginContext) {
        const buildToolOptions = (factoryContext?: ToolFactoryContext) => {
            const client =
                ((factoryContext as { capabilityClient?: PluginCapabilityClient } | undefined)
                    ?.capabilityClient) ?? context.capabilityClient
            return {
                capabilityClient: client,
                resolveSession: (sessionId: string) =>
                    resolveSessionInfo(context, factoryContext, sessionId),
                getCurrentSessionId: () => {
                    try {
                        const sessionService =
                            factoryContext?.services?.sessions ??
                            context.getService?.(SessionServiceToken)
                        return sessionService?.getCurrentSessionId?.() ?? null
                    } catch {
                        return null
                    }
                },
                markSessionUnread: (sessionId: string, unread: boolean) => {
                    try {
                        const sessionService =
                            factoryContext?.services?.sessions ??
                            context.getService?.(SessionServiceToken)
                        sessionService?.markUnread?.(sessionId, unread)
                    } catch {
                        // Ignore unread failures in isolated test contexts
                    }
                },
                subAgents: (() => {
                    try {
                        return (
                            factoryContext?.services?.subAgents ??
                            context.getService?.(SubAgentServiceToken)
                        )
                    } catch {
                        return undefined
                    }
                })(),
            }
        }

        context.register<ToolFactoryContribution>({
            kind: 'tool-factory',
            id: BOT_SET_TIMER_TOOL_NAME,
            value: {
                id: BOT_SET_TIMER_TOOL_NAME,
                name: BOT_SET_TIMER_TOOL_NAME,
                label: BOT_SET_TIMER_TOOL_NAME,
                description: BOT_SET_TIMER_DESCRIPTION,
                parameters: BOT_SET_TIMER_PARAMETERS,
                order: 160,
                targets: ['main'],
                riskLevel: 'session',
                requiresApproval: false,
                approvalCategory: 'bot-schedule',
                create: async (ctx: ToolFactoryContext) => {
                    if ((ctx as { targetAgent?: string }).targetAgent === 'subagent') {
                        return null
                    }
                    const sessionId =
                        typeof ctx?.sessionId === 'string' ? ctx.sessionId.trim() : ''
                    if (!sessionId) return null
                    const sessionInfo = resolveSessionInfo(context, ctx, sessionId)
                    if (!sessionInfo?.botId) return null

                    // Manually paused bots answering a one-off user turn must not expose bot_set_timer.
                    const client =
                        ((ctx as { capabilityClient?: PluginCapabilityClient })?.capabilityClient) ??
                        context.capabilityClient
                    if (client && typeof client.invoke === 'function') {
                        try {
                            const bot = (await client.invoke('bot:get', [
                                sessionInfo.botId,
                            ])) as BotItem | null
                            if (bot && bot.status === 'paused' && bot.pauseReason === 'user') {
                                return null
                            }
                        } catch {
                            // Fall through if lookup fails transiently
                        }
                    }

                    return createBotSetTimerTool(buildToolOptions(ctx))
                },
            },
        })

        context.register<ToolFactoryContribution>({
            kind: 'tool-factory',
            id: BOT_NOTIFY_USER_TOOL_NAME,
            value: {
                id: BOT_NOTIFY_USER_TOOL_NAME,
                name: BOT_NOTIFY_USER_TOOL_NAME,
                label: BOT_NOTIFY_USER_TOOL_NAME,
                description: BOT_NOTIFY_USER_DESCRIPTION,
                parameters: BOT_NOTIFY_USER_PARAMETERS,
                order: 161,
                targets: ['main'],
                riskLevel: 'session',
                requiresApproval: false,
                approvalCategory: 'user-interaction',
                create: (ctx: ToolFactoryContext) => {
                    if ((ctx as { targetAgent?: string }).targetAgent === 'subagent') {
                        return null
                    }
                    const sessionId =
                        typeof ctx?.sessionId === 'string' ? ctx.sessionId.trim() : ''
                    if (!sessionId) return null
                    const sessionInfo = resolveSessionInfo(context, ctx, sessionId)
                    if (!sessionInfo?.botId) return null
                    return createBotNotifyUserTool(buildToolOptions(ctx))
                },
            },
        })

        const buildProjectSessionToolOptions = (factoryContext?: ToolFactoryContext) => {
            const client =
                ((factoryContext as { capabilityClient?: PluginCapabilityClient } | undefined)
                    ?.capabilityClient) ?? context.capabilityClient
            return {
                capabilityClient: client,
                services: resolveHostServices(context, factoryContext),
                resolveSession: (sessionId: string) =>
                    resolveSessionInfo(context, factoryContext, sessionId),
            }
        }

        const isBotMainSessionFactoryContext = (ctx: ToolFactoryContext): boolean => {
            if ((ctx as { targetAgent?: string }).targetAgent === 'subagent') {
                return false
            }
            const ctxScheduleId = (ctx as { scheduleId?: unknown }).scheduleId
            if (typeof ctxScheduleId === 'string' && ctxScheduleId.trim().length > 0) {
                return false
            }
            const sessionId = typeof ctx?.sessionId === 'string' ? ctx.sessionId.trim() : ''
            if (!sessionId) return false
            const sessionInfo = resolveSessionInfo(context, ctx, sessionId)
            return Boolean(sessionInfo?.botId && !sessionInfo?.scheduleId)
        }

        context.register<ToolFactoryContribution>({
            kind: 'tool-factory',
            id: BOT_LIST_SUBAGENTS_TOOL_NAME,
            value: {
                id: BOT_LIST_SUBAGENTS_TOOL_NAME,
                name: BOT_LIST_SUBAGENTS_TOOL_NAME,
                label: BOT_LIST_SUBAGENTS_TOOL_NAME,
                description: BOT_LIST_SUBAGENTS_DESCRIPTION,
                parameters: BOT_LIST_SUBAGENTS_PARAMETERS,
                order: 161.5,
                targets: ['main'],
                riskLevel: 'read',
                requiresApproval: false,
                approvalCategory: 'subagent-query',
                create: (ctx: ToolFactoryContext) => {
                    if (!isBotMainSessionFactoryContext(ctx)) {
                        return null
                    }
                    return createBotListSubagentsTool(buildToolOptions(ctx))
                },
            },
        })

        const projectSessionFactories: Array<{
            id: string
            description: string
            parameters: Record<string, unknown>
            order: number
            riskLevel: 'read' | 'write' | 'session'
            approvalCategory: string
            factory: (opts: ReturnType<typeof buildProjectSessionToolOptions>) => any
        }> = [
            {
                id: BOT_CREATE_PROJECT_TOOL_NAME,
                description: BOT_CREATE_PROJECT_DESCRIPTION,
                parameters: BOT_CREATE_PROJECT_PARAMETERS,
                order: 162,
                riskLevel: 'write',
                approvalCategory: 'bot-project-management',
                factory: createBotCreateProjectTool,
            },
            {
                id: BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
                description: BOT_SEARCH_PROJECT_SESSIONS_DESCRIPTION,
                parameters: BOT_SEARCH_PROJECT_SESSIONS_PARAMETERS,
                order: 163,
                riskLevel: 'read',
                approvalCategory: 'bot-session-management',
                factory: createBotSearchProjectSessionsTool,
            },
            {
                id: BOT_CREATE_SESSION_TOOL_NAME,
                description: BOT_CREATE_SESSION_DESCRIPTION,
                parameters: BOT_CREATE_SESSION_PARAMETERS,
                order: 164,
                riskLevel: 'session',
                approvalCategory: 'bot-session-management',
                factory: createBotCreateSessionTool,
            },
            {
                id: BOT_READ_SESSION_OUTPUT_TOOL_NAME,
                description: BOT_READ_SESSION_OUTPUT_DESCRIPTION,
                parameters: BOT_READ_SESSION_OUTPUT_PARAMETERS,
                order: 165,
                riskLevel: 'read',
                approvalCategory: 'bot-session-management',
                factory: createBotReadSessionOutputTool,
            },
            {
                id: BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
                description: BOT_SEND_SESSION_MESSAGE_DESCRIPTION,
                parameters: BOT_SEND_SESSION_MESSAGE_PARAMETERS,
                order: 166,
                riskLevel: 'session',
                approvalCategory: 'bot-session-management',
                factory: createBotSendSessionMessageTool,
            },
        ]

        for (const item of projectSessionFactories) {
            context.register<ToolFactoryContribution>({
                kind: 'tool-factory',
                id: item.id,
                value: {
                    id: item.id,
                    name: item.id,
                    label: item.id,
                    description: item.description,
                    parameters: item.parameters,
                    order: item.order,
                    targets: ['main'],
                    riskLevel: item.riskLevel,
                    requiresApproval: false,
                    approvalCategory: item.approvalCategory,
                    create: (ctx: ToolFactoryContext) => {
                        if (!isBotMainSessionFactoryContext(ctx)) {
                            return null
                        }
                        return item.factory(buildProjectSessionToolOptions(ctx))
                    },
                },
            })
        }

        context.register<HookContribution>({
            kind: 'hook',
            id: 'bot-session-policy',
            value: {
                id: 'bot-session-policy',
                event: 'BeforeSessionRun',
                order: 10,
                failureMode: 'closed',
                async execute(input: HookInput): Promise<HookResult> {
                    const payload = (input.payload ?? {}) as {
                        session?: { id?: string; botId?: string | null } | null
                        trigger?: string
                        botId?: string | null
                        claimToken?: string
                        turnVisibility?: 'visible' | 'internal'
                        isDelegated?: boolean
                        readOnlyPolicy?: boolean
                    }
                    const client = context.capabilityClient
                    const suppliedClaimToken =
                        typeof payload.claimToken === 'string' && payload.claimToken.trim().length > 0
                            ? payload.claimToken.trim()
                            : undefined

                    let botId: string | undefined =
                        typeof payload.botId === 'string' && payload.botId.trim().length > 0
                            ? payload.botId.trim()
                            : typeof payload.session?.botId === 'string' && payload.session.botId.trim().length > 0
                              ? payload.session.botId.trim()
                              : undefined

                    if (!botId && input.sessionId) {
                        botId = resolveSessionInfo(context, undefined, input.sessionId)?.botId
                    }

                    // Always verify authoritative Bot ownership by sessionId when botId is not yet known
                    // (protects against Desktop placeholder sessions created for delegated Web runs).
                    if (!botId && input.sessionId) {
                        if (!client || typeof client.invoke !== 'function') {
                            return {
                                continue: false,
                                message: 'Failed to verify Bot session identity.',
                            }
                        }
                        try {
                            const list = await client.invoke('bot:list', [])
                            if (!Array.isArray(list)) {
                                return {
                                    continue: false,
                                    message: 'Failed to verify Bot session identity.',
                                }
                            }
                            const matched = (list as BotItem[]).find(
                                (item) => item.sessionId === input.sessionId,
                            )
                            if (matched?.id) {
                                botId = matched.id
                            }
                        } catch {
                            // Fail closed on any lookup or capability error; only allow non-bot pass-through after a confirmed array lookup.
                            return {
                                continue: false,
                                message: 'Failed to verify Bot session identity.',
                            }
                        }
                    }

                    if (!botId) {
                        return { continue: true }
                    }

                    if (!client || typeof client.invoke !== 'function') {
                        return {
                            continue: false,
                            message: 'Bot capability client is unavailable.',
                        }
                    }

                    // Caller supplied a claimToken (e.g. Desktop BotRunner background wakeup):
                    // NEVER blindly trust it — verify sessionId + botId + activeClaimToken against Main
                    // and still construct the authoritative policy from Main state.
                    if (suppliedClaimToken) {
                        let authoritativeBot: BotItem | null = null
                        try {
                            authoritativeBot = (await client.invoke('bot:get', [botId])) as BotItem | null
                        } catch (error) {
                            return {
                                continue: false,
                                message:
                                    error instanceof Error
                                        ? error.message
                                        : 'Failed to verify Bot execution lease.',
                            }
                        }
                        if (
                            !input.sessionId ||
                            !authoritativeBot ||
                            authoritativeBot.sessionId !== input.sessionId ||
                            !authoritativeBot.activeClaimToken ||
                            authoritativeBot.activeClaimToken !== suppliedClaimToken
                        ) {
                            return {
                                continue: false,
                                message: 'Unauthorized or expired Bot execution lease.',
                            }
                        }
                        const resolvedSettings = await resolveBotSubagentRoles(
                            context,
                            client,
                            authoritativeBot.id,
                        )
                        const effectiveBot = resolvedSettings.botSnapshot
                            ? { ...authoritativeBot, ...resolvedSettings.botSnapshot }
                            : authoritativeBot
                        const isManualPause =
                            effectiveBot.status === 'paused' &&
                            effectiveBot.pauseReason === 'user'
                        const botSubagentRoles = resolvedSettings.roles
                        const promptRev =
                            resolvedSettings.promptRevision ??
                            Number(effectiveBot.promptRevision ?? 0)
                        const rolesRev = computeBotSubagentRolesRevision(botSubagentRoles)
                        return {
                            continue: true,
                            sessionRunPolicy: {
                                botId: effectiveBot.id,
                                claimToken: suppliedClaimToken,
                                workingDirectory: effectiveBot.workingDirectory,
                                clearProjectContext: true,
                                modelId: effectiveBot.modelId,
                                reasoningEffort: effectiveBot.reasoningEffort,
                                customSystemPrompt: buildBotCoreSystemPrompt(effectiveBot.systemPrompt),
                                systemPromptRevision: `bot:${effectiveBot.id}:rev:${promptRev}:roles:${rolesRev}`,
                                expectedPromptRevision: promptRev,
                                ignoreGlobalSystemFiles: true,
                                allowedToolNames: isManualPause
                                    ? BOT_PAUSED_USER_TURN_ALLOWED_TOOLS
                                    : BOT_ALLOWED_TOOLS,
                                requestApproval: false,
                                retryDelaysMs: BOT_RETRY_DELAYS_MS,
                                retryOnAllErrors: true,
                                subagentExecutionMode: isManualPause ? 'sync' : 'async',
                                ensureSubagentsEnabled: true,
                                subagentRoles: botSubagentRoles,
                            },
                        }
                    }

                    if (!input.sessionId) {
                        return {
                            continue: false,
                            message: 'Bot session mismatch.',
                        }
                    }

                    // Compaction does not execute a Bot turn or claim a turn lease,
                    // but still requires authoritative Bot prompt and subagent role policy so
                    // prompt enhancement and compaction preserve Bot isolation.
                    if (payload.trigger === 'compact' && payload.readOnlyPolicy === true) {
                        let authoritativeBot: BotItem | null = null
                        try {
                            authoritativeBot = (await client.invoke('bot:get', [botId])) as BotItem | null
                        } catch (error) {
                            return {
                                continue: false,
                                message:
                                    error instanceof Error
                                        ? error.message
                                        : 'Failed to verify Bot state for compaction.',
                            }
                        }
                        if (!authoritativeBot || authoritativeBot.sessionId !== input.sessionId) {
                            return {
                                continue: false,
                                message: 'Bot session mismatch for compaction.',
                            }
                        }
                        const resolvedSettings = await resolveBotSubagentRoles(
                            context,
                            client,
                            authoritativeBot.id,
                        )
                        const effectiveBot = resolvedSettings.botSnapshot
                            ? { ...authoritativeBot, ...resolvedSettings.botSnapshot }
                            : authoritativeBot
                        const isManualPause =
                            effectiveBot.status === 'paused' &&
                            effectiveBot.pauseReason === 'user'
                        const botSubagentRoles = resolvedSettings.roles
                        const promptRev =
                            resolvedSettings.promptRevision ??
                            Number(effectiveBot.promptRevision ?? 0)
                        const rolesRev = computeBotSubagentRolesRevision(botSubagentRoles)
                        return {
                            continue: true,
                            sessionRunPolicy: {
                                botId: effectiveBot.id,
                                workingDirectory: effectiveBot.workingDirectory,
                                clearProjectContext: true,
                                modelId: effectiveBot.modelId,
                                reasoningEffort: effectiveBot.reasoningEffort,
                                customSystemPrompt: buildBotCoreSystemPrompt(effectiveBot.systemPrompt),
                                systemPromptRevision: `bot:${effectiveBot.id}:rev:${promptRev}:roles:${rolesRev}`,
                                expectedPromptRevision: promptRev,
                                ignoreGlobalSystemFiles: true,
                                allowedToolNames: isManualPause
                                    ? BOT_PAUSED_USER_TURN_ALLOWED_TOOLS
                                    : BOT_ALLOWED_TOOLS,
                                requestApproval: false,
                                subagentExecutionMode: isManualPause ? 'sync' : 'async',
                                ensureSubagentsEnabled: true,
                                subagentRoles: botSubagentRoles,
                            },
                        }
                    }

                    // Resuming detached background subagents on startup does not run a parent Bot turn,
                    // so supply authoritative runtime policy without holding a parent run lease.
                    if (payload.trigger === 'resume-subagents') {
                        let authoritativeBot: BotItem | null = null
                        try {
                            authoritativeBot = (await client.invoke('bot:get', [botId])) as BotItem | null
                        } catch (error) {
                            return {
                                continue: false,
                                message:
                                    error instanceof Error
                                        ? error.message
                                        : 'Failed to verify Bot state for subagent resume.',
                            }
                        }
                        if (
                            !authoritativeBot ||
                            authoritativeBot.sessionId !== input.sessionId ||
                            authoritativeBot.status !== 'active'
                        ) {
                            return {
                                continue: false,
                                message: 'Bot is not active for background subagent resume.',
                            }
                        }
                        const resolvedSettings = await resolveBotSubagentRoles(
                            context,
                            client,
                            authoritativeBot.id,
                        )
                        const effectiveBot = resolvedSettings.botSnapshot
                            ? { ...authoritativeBot, ...resolvedSettings.botSnapshot }
                            : authoritativeBot
                        const botSubagentRoles = resolvedSettings.roles
                        const promptRev =
                            resolvedSettings.promptRevision ??
                            Number(effectiveBot.promptRevision ?? 0)
                        const rolesRev = computeBotSubagentRolesRevision(botSubagentRoles)
                        return {
                            continue: true,
                            sessionRunPolicy: {
                                botId: effectiveBot.id,
                                workingDirectory: effectiveBot.workingDirectory,
                                clearProjectContext: true,
                                modelId: effectiveBot.modelId,
                                reasoningEffort: effectiveBot.reasoningEffort,
                                customSystemPrompt: buildBotCoreSystemPrompt(effectiveBot.systemPrompt),
                                systemPromptRevision: `bot:${effectiveBot.id}:rev:${promptRev}:roles:${rolesRev}`,
                                expectedPromptRevision: promptRev,
                                ignoreGlobalSystemFiles: true,
                                allowedToolNames: BOT_ALLOWED_TOOLS,
                                requestApproval: false,
                                retryDelaysMs: BOT_RETRY_DELAYS_MS,
                                retryOnAllErrors: true,
                                subagentExecutionMode: 'async',
                                ensureSubagentsEnabled: true,
                                subagentRoles: botSubagentRoles,
                            },
                        }
                    }

                    const isSubagentCallback = payload.trigger === 'subagent-callback'
                    let claim: BotClaimResult | null = null
                    try {
                        claim = (await client.invoke('bot:claimRun', [
                            botId,
                            isSubagentCallback
                                ? { isSubagentCallback: true, expectedSessionId: input.sessionId }
                                : { isUserTurn: true, expectedSessionId: input.sessionId },
                        ])) as BotClaimResult | null
                    } catch (error) {
                        return {
                            continue: false,
                            // Transient RPC/transport error on subagent-callback lease claim:
                            // retain the persisted callback batch and retry with backoff rather than dropping it.
                            ...(isSubagentCallback ? { retryable: true } : {}),
                            message:
                                error instanceof Error
                                    ? error.message
                                    : 'Failed to claim Bot execution lease.',
                        }
                    }

                    if (!claim || !claim.claimToken) {
                        let retryable = false
                        if (isSubagentCallback) {
                            try {
                                const latestBot = (await client.invoke('bot:get', [
                                    botId,
                                ])) as BotItem | null
                                if (
                                    latestBot &&
                                    latestBot.sessionId === input.sessionId &&
                                    latestBot.status === 'active'
                                ) {
                                    retryable = true
                                }
                            } catch {
                                // Transport/RPC lookup failed without authoritative paused/deleted/mismatch state:
                                // retain the callback batch and retry with backoff.
                                retryable = true
                            }
                        }
                        return {
                            continue: false,
                            ...(retryable ? { retryable: true } : {}),
                            message: 'Bot is currently busy executing another turn.',
                        }
                    }

                    let botLookupFailed = false
                    let activeBot: BotItem | null = claim.bot ?? null
                    if (!activeBot) {
                        try {
                            activeBot = (await client.invoke('bot:get', [botId])) as BotItem | null
                        } catch {
                            botLookupFailed = true
                            activeBot = null
                        }
                    }
                    if (!activeBot || !input.sessionId || activeBot.sessionId !== input.sessionId) {
                        const mismatchMsg = botLookupFailed
                            ? 'Failed to load Bot metadata.'
                            : !activeBot
                              ? 'Bot record not found.'
                              : 'Bot session mismatch.'
                        void client
                            .invoke('bot:settleRun', [
                                {
                                    botId,
                                    claimToken: claim.claimToken,
                                    succeeded: false,
                                    aborted: true,
                                    error: mismatchMsg,
                                },
                            ])
                            .catch(() => {})
                        return {
                            continue: false,
                            ...(isSubagentCallback && botLookupFailed ? { retryable: true } : {}),
                            message: mismatchMsg,
                        }
                    }

                    const resolvedSettings = await resolveBotSubagentRoles(
                        context,
                        client,
                        activeBot.id,
                    )
                    const effectiveBot = resolvedSettings.botSnapshot
                        ? { ...activeBot, ...resolvedSettings.botSnapshot }
                        : activeBot
                    const isManualPause =
                        effectiveBot.status === 'paused' && effectiveBot.pauseReason === 'user'
                    const claimToken = claim.claimToken
                    const workingDirectory =
                        effectiveBot.workingDirectory || claim.workingDirectory || activeBot.workingDirectory
                    const botSubagentRoles = resolvedSettings.roles
                    const promptRev =
                        resolvedSettings.promptRevision ?? Number(effectiveBot.promptRevision ?? 0)
                    const rolesRev = computeBotSubagentRolesRevision(botSubagentRoles)

                    let settled = false
                    const onRunFinish = (
                        succeeded: boolean,
                        errorMessage?: string,
                        meta?: SessionRunFinishMeta,
                    ): Promise<void> => {
                        if (settled) return Promise.resolve()
                        settled = true
                        return client
                            .invoke('bot:settleRun', [
                                {
                                    botId: activeBot.id,
                                    claimToken,
                                    succeeded,
                                    aborted: Boolean(meta?.aborted),
                                    error: errorMessage ?? null,
                                },
                            ])
                            .then(() => undefined)
                            .catch((err) => {
                                console.error(
                                    `[cpa.core.bot] Failed to settle user/resume turn for bot [${activeBot.id}]:`,
                                    err,
                                )
                            })
                    }

                    return {
                        continue: true,
                        sessionRunPolicy: {
                            botId: effectiveBot.id,
                            claimToken,
                            workingDirectory,
                            clearProjectContext: true,
                            modelId: effectiveBot.modelId,
                            reasoningEffort: effectiveBot.reasoningEffort,
                            customSystemPrompt: buildBotCoreSystemPrompt(effectiveBot.systemPrompt),
                            systemPromptRevision: `bot:${effectiveBot.id}:rev:${promptRev}:roles:${rolesRev}`,
                            expectedPromptRevision: promptRev,
                            ignoreGlobalSystemFiles: true,
                            allowedToolNames: isManualPause
                                ? BOT_PAUSED_USER_TURN_ALLOWED_TOOLS
                                : BOT_ALLOWED_TOOLS,
                            requestApproval: false,
                            retryDelaysMs: BOT_RETRY_DELAYS_MS,
                            retryOnAllErrors: true,
                            subagentExecutionMode: isManualPause ? 'sync' : 'async',
                            ensureSubagentsEnabled: true,
                            subagentRoles: botSubagentRoles,
                            turnVisibility: isSubagentCallback
                                ? (payload.turnVisibility === 'internal' ? 'internal' : 'visible')
                                : 'visible',
                            onRunFinish,
                        },
                    }
                },
            },
        })
    },
    deactivate() {},
})

export const entry = botAgentEntry
export default botAgentEntry
