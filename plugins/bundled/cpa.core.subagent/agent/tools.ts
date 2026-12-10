/**
 * spawn_agent / send_message / stop_agent tools for the parent agent.
 */

import {
    AgentRuntimeServiceToken,
    SubAgentServiceToken,
    type AgentTool,
    type ModelCatalogEntry,
    type ToolExecutionContext,
    type ToolResult,
} from '@cpa/plugin-api'

export interface SubAgentExecutionCoordinator {
    spawn(
        prompt: string,
        options?: {
            name?: string
            toolCallId?: string
            parentSessionId?: string
            modelId?: string
            reasoningEffort?: string
            role?: string
            roleId?: string
            roleName?: string
            rolePrompt?: string
            signal?: AbortSignal
            onUpdate?: (partial: {
                content: { type: 'text'; text: string }[]
                details?: unknown
                isError?: boolean
            }) => void
        },
    ): Promise<ToolResult>
    sendMessage(
        agentId: string,
        message: string,
        signal?: AbortSignal,
        options?: { parentSessionId?: string; toolCallId?: string },
    ): Promise<ToolResult>
    stop?(agentId: string, options?: { parentSessionId?: string }): Promise<ToolResult> | ToolResult
    stopAgent?(agentId: string, options?: { parentSessionId?: string }): Promise<ToolResult> | ToolResult
}

export type SpawnAgentArgs = {
    prompt: string
    name: string
    model?: string
    role?: string
    reasoning_effort?: string
    thinking?: string
} & Record<string, unknown>

export type SendMessageArgs = {
    agent_id: string
    message: string
} & Record<string, unknown>

export type StopAgentArgs = {
    agent_id: string
} & Record<string, unknown>

function requireString(input: unknown, field: string, retryHint?: string): string {
    const hint = retryHint ? ` ${retryHint}` : ''
    if (!input || typeof input !== 'object') {
        throw new Error(`${field} is required.${hint}`)
    }
    const value = (input as Record<string, unknown>)[field]
    if (value === undefined || value === null) {
        throw new Error(`${field} is required and must be a non-empty string.${hint}`)
    }
    if (typeof value !== 'string') {
        throw new Error(`${field} must be a string.${hint}`)
    }
    const trimmed = value.trim()
    if (!trimmed) {
        throw new Error(`${field} must be a non-empty string.${hint}`)
    }
    return trimmed
}

function formatModelChoices(models: readonly ModelCatalogEntry[]): string {
    return models.map((entry) => `${entry.id} (${entry.label})`).join(', ')
}

function resolveCoordinator(
    host?: SubAgentExecutionCoordinator,
    context?: ToolExecutionContext,
): SubAgentExecutionCoordinator | undefined {
    if (host) return host
    if (!context) return undefined
    const ctx = context as Record<string, unknown>
    if (ctx.subAgents && typeof (ctx.subAgents as any).spawn === 'function') {
        return ctx.subAgents as SubAgentExecutionCoordinator
    }
    const services = ctx.services as Record<string, unknown> | undefined
    if (services?.subAgents && typeof (services.subAgents as any).spawn === 'function') {
        return services.subAgents as SubAgentExecutionCoordinator
    }
    if (typeof ctx.getService === 'function') {
        const fromService =
            (ctx.getService as any)(AgentRuntimeServiceToken) ??
            (ctx.getService as any)(SubAgentServiceToken)
        if (fromService && typeof fromService.spawn === 'function') {
            return fromService as SubAgentExecutionCoordinator
        }
    }
    return undefined
}

export interface SubAgentToolOptions {
    executionMode?: 'sync' | 'async'
}

export function createSpawnAgentTool(
    host?: SubAgentExecutionCoordinator,
    models: readonly ModelCatalogEntry[] = [],
    options?: SubAgentToolOptions,
): AgentTool<SpawnAgentArgs> {
    const isAsync = options?.executionMode === 'async'
    const choices = formatModelChoices(models)
    const modelProperty: Record<string, unknown> = {
        type: 'string',
        description: choices
            ? `Model id (with optional :reasoning_effort suffix, e.g. "grok-4.6:xhigh") the sub-agent must use when talking to the upstream. One of: ${choices}`
            : 'Model id (with optional :reasoning_effort suffix, e.g. "grok-4.6:xhigh") the sub-agent must use when talking to the upstream',
    }
    if (models.length > 0) {
        modelProperty.enum = models.map((entry) => entry.id)
    }
    return {
        name: 'spawn_agent',
        exposure: 'direct',
        label: 'spawn_agent',
        description: isAsync
            ? 'Dispatch a sub-agent asynchronously in the background to execute a task without blocking your reply. Choose a short, human-readable name randomly and pass it in name. If a pre-configured role is specified via role, model is optional and defaults to the role\'s configured model. If no role is specified, always pass model as a catalog model id. Returns immediately with the agent id and initial status (running or queued). After dispatching, give the user a concise, natural first-person acknowledgment of what you are going to do (never mention sub-agents, background delegation, or agent IDs/names to the user) and finish your turn; when the sub-agent finishes, its final output and context metrics (context_tokens, max_context_tokens, context_usage) will be delivered back to you automatically. Use the returned id with send_message or stop_agent.'
            : 'Dispatch a sub-agent to work on an independent task. Choose a short, human-readable name randomly and pass it in name. If a pre-configured role is specified via role, model is optional and defaults to the role\'s configured model. If no role is specified, always pass model as a catalog model id. Waits until the sub-agent finishes and returns its last message, prefixed with the agent id and the sub-agent model\'s context metrics (context_tokens, max_context_tokens, context_usage): exact token counts when upstream usage and catalog context window are known, or qualified as (estimated) / unknown when unavailable (do not treat estimated or unknown counts as exact for mandatory reuse). Use that id with send_message or stop_agent. Do not spawn a sub-agent for work you can finish with a single tool call.',
        targetAgent: 'main',
        parameters: {
            type: 'object',
            properties: {
                prompt: {
                    type: 'string',
                    description:
                        'Required. Full task instructions for the sub-agent. Never omit this field.',
                },
                name: {
                    type: 'string',
                    description: 'A short, human-readable name chosen randomly for this sub-agent',
                },
                role: {
                    type: 'string',
                    description:
                        'Optional subagent role name or id from available roles. If specified, the subagent adopts this role configuration and prompt instructions.',
                },
                model: modelProperty,
                reasoning_effort: {
                    type: 'string',
                    description:
                        'Optional thinking / reasoning effort for the sub-agent (e.g. "xhigh", "high", "medium", "low")',
                },
                thinking: {
                    type: 'string',
                    description: 'Alias for reasoning_effort',
                },
            },
            required: ['prompt', 'name'],
            additionalProperties: false,
        },
        validate(input: unknown): SpawnAgentArgs {
            const prompt = requireString(
                input,
                'prompt',
                'Retry spawn_agent once with the complete task instructions in prompt; do not omit prompt.',
            )
            const name = requireString(input, 'name')
            const raw = input as Record<string, unknown>
            const role =
                typeof raw.role === 'string'
                    ? raw.role.trim() || undefined
                    : undefined
            const rawModel =
                typeof raw.model === 'string'
                    ? raw.model.trim() || undefined
                    : undefined
            if (!rawModel && !role) {
                throw new Error('model is required when role is not specified')
            }
            const reasoning_effort =
                typeof raw.reasoning_effort === 'string'
                    ? raw.reasoning_effort.trim() || undefined
                    : undefined
            const thinking =
                typeof raw.thinking === 'string'
                    ? raw.thinking.trim() || undefined
                    : undefined
            return { prompt, name, model: rawModel, role, reasoning_effort, thinking }
        },
        async execute(
            toolCallId: string,
            args: SpawnAgentArgs,
            context: ToolExecutionContext,
        ): Promise<ToolResult> {
            const coordinator = resolveCoordinator(host, context)
            if (!coordinator) {
                return {
                    content: [{ type: 'text', text: 'SubAgent runtime coordinator is not available' }],
                    isError: true,
                }
            }
            return coordinator.spawn(args.prompt, {
                name: args.name,
                role: args.role,
                toolCallId,
                parentSessionId: context.sessionId ?? undefined,
                modelId: args.model,
                reasoningEffort: args.reasoning_effort ?? args.thinking,
                signal: context.signal,
                onUpdate: context.onUpdate,
            })
        },
    }
}

export function createSendMessageTool(
    host?: SubAgentExecutionCoordinator,
    options?: SubAgentToolOptions,
): AgentTool<SendMessageArgs> {
    const isAsync = options?.executionMode === 'async'
    return {
        name: 'send_message',
        exposure: 'direct',
        label: 'send_message',
        description: isAsync
            ? 'Send a follow-up message to an existing sub-agent asynchronously without blocking. If the sub-agent is still running or queued, the message is queued into its inbox and returns immediately. If it is idle, a new background turn is started immediately and returns without waiting; when the sub-agent finishes, its updated output and context metrics (context_tokens, max_context_tokens, context_usage) will be delivered back to you automatically. Keep user-facing replies in natural first person without mentioning sub-agents or internal delegation.'
            : 'Send a follow-up message to an existing sub-agent. If the sub-agent is still running, the message is queued and returns immediately with the agent id and latest known context metrics (context_tokens, max_context_tokens, context_usage; marked last_completed_turn or unknown while in progress). If it is idle, this starts a new turn and waits for the last message, prefixed with the agent id and the sub-agent model\'s context metrics (context_tokens, max_context_tokens, context_usage): exact token counts when upstream usage and catalog context window are known, or qualified as (estimated) / unknown when unavailable (do not treat estimated or unknown counts as exact for mandatory reuse).',
        targetAgent: 'main',
        parameters: {
            type: 'object',
            properties: {
                agent_id: {
                    type: 'string',
                    description: 'Id returned when the sub-agent was spawned',
                },
                message: {
                    type: 'string',
                    description:
                        'Required. Follow-up instructions for the sub-agent. Never omit this field.',
                },
            },
            required: ['agent_id', 'message'],
            additionalProperties: false,
        },
        validate(input: unknown): SendMessageArgs {
            const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
            const idVal = raw.agent_id ?? raw.agentId ?? raw.target
            const msgVal = raw.message ?? raw.prompt ?? raw.text
            const resolvedInput = { agent_id: idVal, message: msgVal }
            return {
                agent_id: requireString(resolvedInput, 'agent_id'),
                message: requireString(
                    resolvedInput,
                    'message',
                    'Retry send_message with the follow-up text in message; do not omit message.',
                ),
            }
        },
        async execute(
            toolCallId: string,
            args: SendMessageArgs,
            context: ToolExecutionContext,
        ): Promise<ToolResult> {
            const coordinator = resolveCoordinator(host, context)
            if (!coordinator) {
                return {
                    content: [{ type: 'text', text: 'SubAgent runtime coordinator is not available' }],
                    isError: true,
                }
            }
            const callerSessionId =
                typeof context.sessionId === 'string' ? context.sessionId.trim() : ''
            if (!callerSessionId) {
                return {
                    content: [{ type: 'text', text: 'Missing active session context for send_message' }],
                    isError: true,
                }
            }
            return coordinator.sendMessage(args.agent_id, args.message, context.signal, {
                parentSessionId: callerSessionId,
                toolCallId,
            })
        },
    }
}

export function createStopAgentTool(
    host?: SubAgentExecutionCoordinator,
): AgentTool<StopAgentArgs> {
    return {
        name: 'stop_agent',
        exposure: 'direct',
        label: 'stop_agent',
        description: 'Stop a running sub-agent by id.',
        targetAgent: 'main',
        parameters: {
            type: 'object',
            properties: {
                agent_id: {
                    type: 'string',
                    description: 'Id of the sub-agent to stop',
                },
            },
            required: ['agent_id'],
            additionalProperties: false,
        },
        validate(input: unknown): StopAgentArgs {
            const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
            const idVal = raw.agent_id ?? raw.agentId ?? raw.target
            return { agent_id: requireString({ agent_id: idVal }, 'agent_id') }
        },
        async execute(
            _toolCallId: string,
            args: StopAgentArgs,
            context: ToolExecutionContext,
        ): Promise<ToolResult> {
            const coordinator = resolveCoordinator(host, context)
            if (!coordinator) {
                return {
                    content: [{ type: 'text', text: 'SubAgent runtime coordinator is not available' }],
                    isError: true,
                }
            }
            const callerSessionId =
                typeof context.sessionId === 'string' ? context.sessionId.trim() : ''
            if (!callerSessionId) {
                return {
                    content: [{ type: 'text', text: 'Missing active session context for stop_agent' }],
                    isError: true,
                }
            }
            const scope = { parentSessionId: callerSessionId }
            return typeof coordinator.stopAgent === 'function'
                ? coordinator.stopAgent(args.agent_id, scope)
                : coordinator.stop
                  ? coordinator.stop(args.agent_id, scope)
                  : { content: [{ type: 'text', text: `Stopped ${args.agent_id}` }] }
        },
    }
}

export const createSendInputTool = createSendMessageTool

export function createSubAgentTools(
    host?: SubAgentExecutionCoordinator,
    models: readonly ModelCatalogEntry[] = [],
    options?: SubAgentToolOptions,
): AgentTool[] {
    return [
        createSpawnAgentTool(host, models, options),
        createSendMessageTool(host, options),
        createStopAgentTool(host),
    ]
}
