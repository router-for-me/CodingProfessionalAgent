import type {
    AgentTool,
    HostServices,
    PluginCapabilityClient,
    SessionService,
    ToolExecutionContext,
    ToolResult,
} from '@cpa/plugin-api'

export const SET_SESSION_TITLE_TOOL_NAME = 'title'
export const TITLE_TOOL_NAME = 'title'

const TITLE_TOOL_NAMES = new Set<string>([SET_SESSION_TITLE_TOOL_NAME, 'set_session_title'])

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
}

function createAbortError(): Error {
    const error = new Error('Operation aborted')
    error.name = 'AbortError'
    return error
}

function throwIfAborted(context: ToolExecutionContext): void {
    if (context.signal?.aborted) {
        throw createAbortError()
    }
}

export function hasPriorTitleToolCall(
    entries: readonly unknown[] | null | undefined,
    currentToolCallId?: string,
): boolean {
    if (!Array.isArray(entries) || entries.length === 0) {
        return false
    }
    for (const rawEntry of entries) {
        const entry = asRecord(rawEntry)
        if (!entry || entry.kind !== 'toolResult') {
            continue
        }
        const toolName = typeof entry.toolName === 'string' ? entry.toolName : ''
        if (TITLE_TOOL_NAMES.has(toolName)) {
            if (currentToolCallId && entry.toolCallId === currentToolCallId) {
                continue
            }
            if (entry.isError !== true) {
                return true
            }
        }
        const displayMetadata = asRecord(entry.displayMetadata)
        const details = asRecord(entry.details)
        const nestedTools = Array.isArray(displayMetadata?.nestedTools)
            ? displayMetadata.nestedTools
            : Array.isArray(details?.nestedTools)
              ? details.nestedTools
              : null
        if (!nestedTools) {
            continue
        }
        for (const rawNested of nestedTools) {
            const nested = asRecord(rawNested)
            if (!nested) {
                continue
            }
            const nestedName =
                typeof nested.name === 'string'
                    ? nested.name
                    : typeof nested.toolName === 'string'
                      ? nested.toolName
                      : ''
            if (!TITLE_TOOL_NAMES.has(nestedName)) {
                continue
            }
            if (currentToolCallId && nested.id === currentToolCallId) {
                continue
            }
            if (nested.status === 'done') {
                return true
            }
        }
    }
    return false
}

export type SetSessionTitleArgs = {
    title: string
} & Record<string, unknown>

export const SET_SESSION_TITLE_DESCRIPTION =
    'Set the session title. Call on first turn before other actions.'

const setSessionTitleParameters: Record<string, unknown> = {
    type: 'object',
    properties: {
        title: {
            type: 'string',
            description: 'Session title (2-6 words).',
        },
    },
    required: ['title'],
    additionalProperties: false,
}

export function validateSetSessionTitleArgs(input: unknown): SetSessionTitleArgs {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new Error('title arguments must be an object')
    }
    const source = input as Record<string, unknown>
    for (const key of Object.keys(source)) {
        if (key !== 'title') {
            throw new Error(`unknown argument: ${key}`)
        }
    }

    const title = source.title
    if (typeof title !== 'string' || title.trim().length === 0) {
        throw new Error('title must be a non-empty string')
    }

    return { title: title.trim() }
}

export type SetSessionTitleRenameFn =
    | ((sessionId: string, title: string) => void)
    | ((title: string) => void)

export interface SetSessionTitleToolOptions {
    onRename?: SetSessionTitleRenameFn
    services?: HostServices | { sessions?: SessionService }
    capabilityClient?: PluginCapabilityClient
    /** When true, the tool stays valid and callable, but leaves the session title unchanged. */
    preserveTitle?: boolean
    /** Optional shared set tracking sessions that have already applied a title tool call. */
    titledSessionIds?: Set<string>
    /** Optional per-session queue map to serialize concurrent title tool invocations. */
    sessionQueues?: Map<string, Promise<unknown>>
    /** Optional loader for persisted conversation entries to detect prior title calls across restarts. */
    loadSessionEntries?: (sessionId: string) => Promise<readonly unknown[] | null | undefined>
}

function createAlreadySetResult(trimmedTitle: string): ToolResult {
    return {
        content: [
            {
                type: 'text',
                text: 'Session title has already been set for this session and was not changed.',
            },
        ],
        details: { title: trimmedTitle, alreadySet: true },
        isError: false,
    }
}

export function createSetSessionTitleTool(
    optionsOrRename?: SetSessionTitleRenameFn | SetSessionTitleToolOptions,
): AgentTool<SetSessionTitleArgs> {
    const options: SetSessionTitleToolOptions =
        typeof optionsOrRename === 'function'
            ? { onRename: optionsOrRename }
            : (optionsOrRename ?? {})
    const titledSessionIds = options.titledSessionIds ?? new Set<string>()
    const sessionQueues = options.sessionQueues ?? new Map<string, Promise<unknown>>()

    return {
        name: SET_SESSION_TITLE_TOOL_NAME,
        label: SET_SESSION_TITLE_TOOL_NAME,
        description: SET_SESSION_TITLE_DESCRIPTION,
        parameters: setSessionTitleParameters,
        validate(input: unknown): SetSessionTitleArgs {
            return validateSetSessionTitleArgs(input)
        },
        async execute(
            toolCallId: string,
            args: SetSessionTitleArgs,
            context: ToolExecutionContext,
        ): Promise<ToolResult> {
            const trimmedTitle = args.title.trim()
            const sessionId = context.sessionId
            const preserveTitle =
                options.preserveTitle === true || (context as any)?.preserveTitle === true
            if (preserveTitle) {
                return {
                    content: [
                        {
                            type: 'text',
                            text: 'Session title is preserved and unchanged.',
                        },
                    ],
                    details: { title: trimmedTitle, preserved: true },
                    isError: false,
                }
            }

            const executeRename = async (): Promise<ToolResult> => {
                throwIfAborted(context)

                const effectiveOnRename = options.onRename ?? (context as any)?.onRename
                const effectiveSessions =
                    (context.services as { sessions?: SessionService } | undefined)?.sessions ??
                    (options.services as { sessions?: SessionService } | undefined)?.sessions
                const effectiveCapClient = options.capabilityClient ?? (context as any)?.capabilityClient

                if (sessionId) {
                    if (titledSessionIds.has(sessionId)) {
                        return createAlreadySetResult(trimmedTitle)
                    }

                    const inMemoryEntries = effectiveSessions?.getEntriesBySession?.()?.[sessionId]
                    if (hasPriorTitleToolCall(inMemoryEntries, toolCallId)) {
                        titledSessionIds.add(sessionId)
                        return createAlreadySetResult(trimmedTitle)
                    }

                    if (typeof options.loadSessionEntries === 'function') {
                        const persistedEntries = await options.loadSessionEntries(sessionId)
                        throwIfAborted(context)
                        if (hasPriorTitleToolCall(persistedEntries, toolCallId)) {
                            titledSessionIds.add(sessionId)
                            return createAlreadySetResult(trimmedTitle)
                        }
                    }

                    if (typeof effectiveOnRename === 'function') {
                        if (effectiveOnRename.length === 1) {
                            (effectiveOnRename as (title: string) => void)(trimmedTitle)
                        } else {
                            (effectiveOnRename as (sid: string, title: string) => void)(sessionId, trimmedTitle)
                        }
                        if (effectiveCapClient && typeof effectiveCapClient.invoke === 'function') {
                            await effectiveCapClient.invoke('session:setMeta', [{ id: sessionId, title: trimmedTitle }])
                        }
                    } else if (effectiveSessions?.update) {
                        if (effectiveSessions.renameSession) {
                            await effectiveSessions.renameSession(sessionId, trimmedTitle)
                        }
                        await effectiveSessions.update(sessionId, { title: trimmedTitle })
                    } else if (effectiveSessions?.renameSession) {
                        await effectiveSessions.renameSession(sessionId, trimmedTitle)
                        if (effectiveCapClient && typeof effectiveCapClient.invoke === 'function') {
                            await effectiveCapClient.invoke('session:setMeta', [{ id: sessionId, title: trimmedTitle }])
                        }
                    } else if (effectiveCapClient && typeof effectiveCapClient.invoke === 'function') {
                        await effectiveCapClient.invoke('session:setMeta', [{ id: sessionId, title: trimmedTitle }])
                    }

                    titledSessionIds.add(sessionId)
                }

                return {
                    content: [
                        {
                            type: 'text',
                            text: `Session title successfully set to "${trimmedTitle}".`,
                        },
                    ],
                    details: { title: trimmedTitle },
                    isError: false,
                }
            }

            if (!sessionId) {
                return executeRename()
            }

            // Serialize per-session executions so concurrent title calls cannot both pass the single-use guard.
            const previous = sessionQueues.get(sessionId) ?? Promise.resolve()
            const execution = previous.then(executeRename, executeRename)
            sessionQueues.set(sessionId, execution)
            try {
                return await execution
            } finally {
                if (sessionQueues.get(sessionId) === execution) {
                    sessionQueues.delete(sessionId)
                }
            }
        },
    }
}
