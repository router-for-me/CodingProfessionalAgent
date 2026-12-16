import { adaptPluginToolToAgentTool, definePluginEntry } from '@cpa/plugin-sdk'
import {
    SessionServiceToken,
    type PluginContext,
    type ToolFactoryContribution,
} from '@cpa/plugin-api'
import {
    createSetSessionTitleTool,
    hasPriorTitleToolCall,
    SET_SESSION_TITLE_TOOL_NAME,
} from './sessionTitle.js'
import {
    createSessionSearchTool,
    createSessionCreateTool,
    resolveSessionScheduleId,
    SESSION_SEARCH_TOOL_NAME,
    SESSION_CREATE_TOOL_NAME,
    CREATE_SESSION_TOOL_NAME,
} from './sessionTools.js'

export {
    SET_SESSION_TITLE_TOOL_NAME,
    SESSION_SEARCH_TOOL_NAME,
    SESSION_CREATE_TOOL_NAME,
    CREATE_SESSION_TOOL_NAME,
    createSetSessionTitleTool,
    hasPriorTitleToolCall,
    createSessionSearchTool,
    createSessionCreateTool,
    resolveSessionScheduleId,
}

function resolveSessionsService(ctx: any, context: PluginContext) {
    if (ctx?.services?.sessions) {
        return ctx.services.sessions
    }
    try {
        return context.getService?.(SessionServiceToken)
    } catch {
        return undefined
    }
}

const activationCleanups = new WeakMap<PluginContext, () => void>()

export const sessionManagerAgentEntry = definePluginEntry({
    runtime: 'agent',
    activate(context: PluginContext) {
        const titledSessionIds = new Set<string>()
        const titleSessionQueues = new Map<string, Promise<unknown>>()
        activationCleanups.set(context, () => {
            titledSessionIds.clear()
            titleSessionQueues.clear()
        })

        const loadSessionEntries =
            context.capabilityClient && typeof context.capabilityClient.invoke === 'function'
                ? async (sessionId: string): Promise<readonly unknown[] | null> => {
                      try {
                          const session = await context.capabilityClient!.invoke('session:get', [sessionId])
                          if (!session || typeof session !== 'object') {
                              return null
                          }
                          const entries = (session as Record<string, unknown>).entries
                          return Array.isArray(entries) ? entries : null
                      } catch {
                          return null
                      }
                  }
                : undefined

        context.register<ToolFactoryContribution>({
            kind: 'tool-factory',
            id: SET_SESSION_TITLE_TOOL_NAME,
            value: {
                id: SET_SESSION_TITLE_TOOL_NAME,
                name: SET_SESSION_TITLE_TOOL_NAME,
                label: 'Title',
                description: 'Set the session title. Call on first turn before other actions.',
                parameters: {
                    type: 'object',
                    properties: {
                        title: { type: 'string', description: 'Session title (2-6 words).' },
                    },
                    required: ['title'],
                },
                order: 100,
                targets: ['main', 'all'],
                riskLevel: 'session',
                requiresApproval: false,
                approvalCategory: 'session-metadata',
                create: (ctx: any) => {
                    const sessionsService = resolveSessionsService(ctx, context)
                    return createSetSessionTitleTool({
                        onRename: ctx?.onRename,
                        services: sessionsService
                            ? { ...(ctx?.services ?? {}), sessions: sessionsService }
                            : ctx?.services,
                        capabilityClient: context.capabilityClient,
                        preserveTitle: ctx?.preserveTitle === true,
                        titledSessionIds,
                        sessionQueues: titleSessionQueues,
                        loadSessionEntries,
                    })
                },
            },
        })

        context.register<ToolFactoryContribution>({
            kind: 'tool-factory',
            id: SESSION_SEARCH_TOOL_NAME,
            value: {
                id: SESSION_SEARCH_TOOL_NAME,
                name: SESSION_SEARCH_TOOL_NAME,
                label: 'Search Sessions',
                description: 'Search historical conversation sessions by keyword or title.',
                parameters: {
                    type: 'object',
                    properties: {
                        query: { type: 'string', description: 'Search keyword' },
                    },
                    required: ['query'],
                },
                order: 110,
                targets: ['main', 'all'],
                requiresScheduledSession: true,
                riskLevel: 'session',
                requiresApproval: false,
                approvalCategory: 'session-query',
                create: (ctx: any) => {
                    const sid = resolveSessionScheduleId(ctx, {
                        services: ctx?.services,
                        capabilityClient: context.capabilityClient,
                    })
                    if (!sid) {
                        return undefined
                    }
                    return adaptPluginToolToAgentTool(
                        createSessionSearchTool({
                            services: ctx?.services,
                            capabilityClient: context.capabilityClient,
                        }),
                    )
                },
            },
        })

        context.register<ToolFactoryContribution>({
            kind: 'tool-factory',
            id: SESSION_CREATE_TOOL_NAME,
            value: {
                id: SESSION_CREATE_TOOL_NAME,
                name: SESSION_CREATE_TOOL_NAME,
                label: 'Create Session',
                description: 'Create a new conversation session.',
                parameters: {
                    type: 'object',
                    properties: {
                        title: { type: 'string', description: 'Optional initial title' },
                    },
                },
                order: 111,
                targets: ['main', 'all'],
                requiresScheduledSession: true,
                riskLevel: 'session',
                requiresApproval: false,
                approvalCategory: 'session-lifecycle',
                create: (ctx: any) => {
                    const sid = resolveSessionScheduleId(ctx, {
                        services: ctx?.services,
                        capabilityClient: context.capabilityClient,
                    })
                    if (!sid) {
                        return undefined
                    }
                    return adaptPluginToolToAgentTool(
                        createSessionCreateTool({
                            services: ctx?.services,
                            capabilityClient: context.capabilityClient,
                        }),
                    )
                },
            },
        })
    },
    deactivate(context: PluginContext) {
        activationCleanups.get(context)?.()
        activationCleanups.delete(context)
    },
})

export const entry = sessionManagerAgentEntry
export default sessionManagerAgentEntry
