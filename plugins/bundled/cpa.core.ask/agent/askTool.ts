import type {
    AgentTool,
    PluginCapabilityClient,
    ToolExecutionContext,
    ToolResult,
} from '@cpa/plugin-api'
import {
    defaultAskController,
    invokeAskRpc,
    parseAskEventPayload,
    useAskStore,
} from '../shared/askStore.js'
import type { AskDecision, AskOption, AskRequest } from '../shared/types.js'

export const ASK_TOOL_NAME = 'ask'
export const ASK_COUNTDOWN_SECONDS = 180

export const ASK_TOOL_DESCRIPTION = `Ask the user a question with structured multiple-choice options or collect freeform text input. Use when you need clarification, confirmation, choices, or input from the user to proceed. When providing options, exactly one must be marked recommended; it will be auto-selected after a 180-second countdown if the user does not respond.`

export const ASK_TOOL_PARAMETERS = {
    type: 'object',
    properties: {
        question: {
            type: 'string',
            description: 'The question or prompt to ask the user.',
        },
        options: {
            type: 'array',
            description:
                'Optional list of choices for the user to select from. Each option should have a title and optional description.',
            items: {
                type: 'object',
                properties: {
                    title: {
                        type: 'string',
                        description: 'Concise title or label for this option.',
                    },
                    description: {
                        type: 'string',
                        description: 'Optional detailed explanation for this option.',
                    },
                    recommended: {
                        type: 'boolean',
                        description: 'Mark exactly one option as the recommended default. If the user does not respond within 180 seconds, this option is selected automatically.',
                    },
                },
                required: ['title'],
            },
        },
        allowCustom: {
            type: 'boolean',
            description:
                'Whether to allow the user to input a custom text response (default: true).',
        },
        customPrompt: {
            type: 'string',
            description:
                'Optional placeholder or prompt text for the custom input option (e.g. "No, and tell CPA what to do differently").',
        },
        allowSkip: {
            type: 'boolean',
            description:
                'Whether to allow the user to skip answering the question (default: true).',
        },
    },
    required: ['question'],
}

export function parseAskOptions(rawOptions: unknown): AskOption[] {
    if (!Array.isArray(rawOptions)) {
        return []
    }
    const options: AskOption[] = []
    let hasRecommended = false
    for (const item of rawOptions) {
        if (!item) continue
        if (typeof item === 'string') {
            const title = item.trim()
            if (title) {
                options.push({ title })
            }
        } else if (typeof item === 'object') {
            const record = item as Record<string, unknown>
            const title =
                typeof record.title === 'string'
                    ? record.title.trim()
                    : typeof record.label === 'string'
                      ? record.label.trim()
                      : typeof record.text === 'string'
                        ? record.text.trim()
                        : typeof record.value === 'string'
                          ? record.value.trim()
                          : ''
            if (title) {
                const description =
                    typeof record.description === 'string'
                        ? record.description.trim()
                        : typeof record.desc === 'string'
                          ? record.desc.trim()
                          : undefined
                const recommended = record.recommended === true && !hasRecommended
                if (recommended) hasRecommended = true
                options.push({
                    title,
                    description: description || undefined,
                    ...(recommended ? { recommended: true } : {}),
                })
            }
        }
    }
    if (options.length > 0 && !hasRecommended) {
        options[0].recommended = true
    }
    return options
}

function resolveSessionId(context: unknown): string {
    if (context && typeof context === 'object') {
        const ctx = context as Record<string, unknown>
        if (typeof ctx.sessionId === 'string' && ctx.sessionId.length > 0) {
            return ctx.sessionId
        }
    }
    return 'default'
}

export interface CreateAskToolOptions {
    capabilityClient?: PluginCapabilityClient
    getSessionTitle?: (sessionId: string) => string | undefined
    isBotSession?: (sessionId: string) => boolean
    getCurrentSessionId?: () => string | null
    markSessionUnread?: (sessionId: string, unread: boolean) => void
}

export function createAskTool(toolOptions?: CreateAskToolOptions): AgentTool {
    return {
        name: ASK_TOOL_NAME,
        label: ASK_TOOL_NAME,
        description: ASK_TOOL_DESCRIPTION,
        parameters: ASK_TOOL_PARAMETERS,
        targetAgent: 'main',
        validate(input: unknown): Record<string, unknown> {
            if (input && typeof input === 'object' && !Array.isArray(input)) {
                return input as Record<string, unknown>
            }
            return {}
        },
        async execute(
            toolCallId: string,
            args: Record<string, unknown>,
            toolContext: ToolExecutionContext
        ): Promise<ToolResult> {
            const rawQuestion =
                typeof args.question === 'string'
                    ? args.question.trim()
                    : typeof args.prompt === 'string'
                      ? args.prompt.trim()
                      : typeof args.query === 'string'
                        ? args.query.trim()
                        : typeof args.text === 'string'
                          ? args.text.trim()
                          : ''

            if (!rawQuestion) {
                throw new Error(
                    'Missing required parameter "question" for ask tool.'
                )
            }

            const options = parseAskOptions(args.options)
            const recommendedIndex = options.findIndex(option => option.recommended)
            const allowCustom = args.allowCustom !== false
            const customPrompt =
                typeof args.customPrompt === 'string'
                    ? args.customPrompt.trim()
                    : undefined
            const allowSkip = args.allowSkip !== false

            const sessionId = resolveSessionId(toolContext)
            const effectiveCallId =
                toolCallId ||
                (toolContext &&
                typeof toolContext === 'object' &&
                'toolCallId' in toolContext &&
                typeof (toolContext as { toolCallId: unknown }).toolCallId === 'string'
                    ? (toolContext as { toolCallId: string }).toolCallId
                    : `ask_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)

            const isBot = Boolean(toolOptions?.isBotSession?.(sessionId))
            const enableAutoCountdown = options.length > 0 && !isBot

            const request: AskRequest = {
                id: `ask_req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                toolCallId: effectiveCallId,
                sessionId,
                question: rawQuestion,
                options,
                allowCustom,
                customPrompt,
                allowSkip,
                createdAt: Date.now(),
                countdownDeadline: enableAutoCountdown ? Date.now() + ASK_COUNTDOWN_SECONDS * 1000 : undefined,
            }

            // Register active request in store so UI renders overlay
            useAskStore.getState().setRequest(sessionId, request)
            if (isBot && sessionId && sessionId !== 'default') {
                const currentId = toolOptions?.getCurrentSessionId?.() ?? null
                if (currentId !== sessionId) {
                    try {
                        toolOptions?.markSessionUnread?.(sessionId, true)
                    } catch {
                        // Best-effort unread flag for background Bot questions
                    }
                }
            }
            const effectiveCapClient =
                toolOptions?.capabilityClient ??
                ((toolContext as unknown as { capabilityClient?: PluginCapabilityClient })
                    ?.capabilityClient)
            const sessionTitle = toolOptions?.getSessionTitle?.(sessionId)?.trim()
            const setRequestArgs: unknown[] = sessionTitle
                ? [sessionId, request, { sessionTitle }]
                : [sessionId, request]
            void invokeAskRpc('ask:setRequest', setRequestArgs, effectiveCapClient)

            let unsubAction: (() => void) | undefined
            if (typeof effectiveCapClient?.subscribe === 'function') {
                try {
                    unsubAction = effectiveCapClient.subscribe('ask:action', (raw) => {
                        const data = parseAskEventPayload<{
                            action?: string
                            sessionId?: string
                            toolCallId?: string
                            decision?: AskDecision
                        }>(raw)
                        if (!data || data.sessionId !== sessionId) return
                        if (data.toolCallId && data.toolCallId !== effectiveCallId) return
                        if (data.action === 'submitAnswer' && data.decision) {
                            useAskStore
                                .getState()
                                .submitAnswer(sessionId, effectiveCallId, data.decision)
                        } else if (data.action === 'cancelCountdown') {
                            useAskStore.getState().cancelCountdown(sessionId, effectiveCallId)
                        } else if (data.action === 'cancel') {
                            useAskStore.getState().cancel(sessionId, effectiveCallId)
                        }
                    })
                } catch {
                    // Ignore capability subscription failure in non-host environments
                }
            }

            let pollTimer: ReturnType<typeof setInterval> | undefined
            if (typeof effectiveCapClient?.invoke === 'function') {
                let syncInFlight = false
                pollTimer = setInterval(() => {
                    if (syncInFlight || !defaultAskController.hasWaiter(sessionId, effectiveCallId)) {
                        return
                    }
                    syncInFlight = true
                    void invokeAskRpc<{
                        request?: AskRequest | null
                        resolved?: {
                            action?: 'submitAnswer' | 'cancel'
                            decision?: AskDecision
                        } | null
                    }>(
                        'ask:getRequests',
                        [{ sessionId, toolCallId: effectiveCallId }],
                        effectiveCapClient,
                    )
                        .then((remote) => {
                            if (!remote || typeof remote !== 'object') return
                            if ('resolved' in remote && remote.resolved) {
                                if (
                                    remote.resolved.action === 'submitAnswer' &&
                                    remote.resolved.decision
                                ) {
                                    useAskStore
                                        .getState()
                                        .submitAnswer(
                                            sessionId,
                                            effectiveCallId,
                                            remote.resolved.decision,
                                        )
                                    return
                                }
                                if (remote.resolved.action === 'cancel') {
                                    useAskStore
                                        .getState()
                                        .cancel(sessionId, effectiveCallId)
                                    return
                                }
                            }
                            const remoteReq =
                                'request' in remote
                                    ? remote.request
                                    : ((remote as Record<string, AskRequest | undefined>)[
                                          sessionId
                                      ] ?? null)
                            if (
                                remoteReq &&
                                remoteReq.id === request.id &&
                                remoteReq.countdownDeadline === undefined
                            ) {
                                useAskStore.getState().cancelCountdown(sessionId, effectiveCallId)
                            }
                        })
                        .finally(() => {
                            syncInFlight = false
                        })
                }, 1000)
            }

            const signal = toolContext?.signal

            try {
                const decision = await defaultAskController.waitForAnswer(
                    sessionId,
                    effectiveCallId,
                    signal,
                    enableAutoCountdown ? {
                        timeoutMs: ASK_COUNTDOWN_SECONDS * 1000,
                        decision: {
                            type: 'timeout',
                            option: options[recommendedIndex],
                            index: recommendedIndex,
                        },
                    } : undefined
                )

                switch (decision.type) {
                    case 'selected': {
                        const opt = decision.option
                        const resultText = `User selected: ${opt.title}${opt.description ? ` (${opt.description})` : ''}`
                        return {
                            content: [{ type: 'text', text: resultText }],
                            details: resultText,
                            isError: false,
                        }
                    }
                    case 'timeout': {
                        const opt = decision.option
                        const resultText = `No response from the user within 180 seconds. The countdown expired, so the recommended option was automatically selected: ${opt.title}${opt.description ? ` (${opt.description})` : ''}. Note: this was an automatic timeout decision, not an explicit user choice.`
                        return {
                            content: [{ type: 'text', text: resultText }],
                            details: resultText,
                            isError: false,
                        }
                    }
                    case 'custom': {
                        const resultText = `User response: ${decision.text}`
                        return {
                            content: [{ type: 'text', text: resultText }],
                            details: resultText,
                            isError: false,
                        }
                    }
                    case 'skipped': {
                        const resultText = 'User skipped this question.'
                        return {
                            content: [{ type: 'text', text: resultText }],
                            details: resultText,
                            isError: false,
                        }
                    }
                    case 'cancelled': {
                        const resultText = 'User dismissed or cancelled this question.'
                        return {
                            content: [{ type: 'text', text: resultText }],
                            details: resultText,
                            isError: false,
                        }
                    }
                    case 'aborted': {
                        throw new Error('Tool execution aborted')
                    }
                }
            } finally {
                if (pollTimer !== undefined) {
                    clearInterval(pollTimer)
                }
                if (typeof unsubAction === 'function') {
                    try {
                        unsubAction()
                    } catch {
                        // Ignore unsubscribe error
                    }
                }
                useAskStore.getState().clearRequest(sessionId, request.id)
                void invokeAskRpc('ask:clearRequest', [sessionId, request.id], effectiveCapClient)
            }
        },
    }
}
