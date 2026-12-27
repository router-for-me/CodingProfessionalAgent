import {
    isAbsolutePath,
    normalizePath,
} from '@cpa/plugin-sdk'
import type {
    AgentRunService,
    AgentRunStatus,
    AgentTool,
    AssistantEntry,
    ChatMessageService,
    ConversationEntry,
    FileSystemService,
    ModelCatalogService,
    PersistenceService,
    PluginCapabilityClient,
    Project,
    ProjectService,
    SessionItem,
    SessionService,
    SettingsService,
    SubAgentService,
    ToolExecutionContext,
    ToolResult,
} from '@cpa/plugin-api'
import {
    BOT_CREATE_PROJECT_TOOL_NAME,
    BOT_CREATE_SESSION_TOOL_NAME,
    BOT_READ_SESSION_OUTPUT_TOOL_NAME,
    BOT_SEARCH_COMPLETED_SESSION_MAX_AGE_MS,
    BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
    BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
} from '../shared/botTypes.js'
import type { BotSessionLookupResult } from './botTools.js'

const ACTIVE_RUN_STATUSES = new Set<string>([
    'running',
    'thinking',
    'tool',
    'building-system-prompt',
])

const MAX_FALLBACK_VERIFICATIONS = 20

/** Process-wide async serialization lock so concurrent bot_create_project calls across Bots stay atomic. */
let projectCreateLockTail: Promise<void> = Promise.resolve()

async function withProjectCreateLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = projectCreateLockTail
    let release!: () => void
    projectCreateLockTail = new Promise<void>((resolve) => {
        release = resolve
    })
    await prev
    try {
        return await fn()
    } finally {
        release()
    }
}

const MAX_TRUSTED_FRESH_SESSION_IDS = 500

/**
 * Tracks brand-new empty session IDs created via bot_create_session in this process
 * before their first message is persisted to SQLite (persistenceService skips empty sessions).
 */
const trustedFreshSessionIds = new Set<string>()

function rememberTrustedFreshSession(sessionId: string): void {
    trustedFreshSessionIds.add(sessionId)
    while (trustedFreshSessionIds.size > MAX_TRUSTED_FRESH_SESSION_IDS) {
        const oldest = trustedFreshSessionIds.values().next().value
        if (oldest === undefined) break
        trustedFreshSessionIds.delete(oldest)
    }
}

export interface BotProjectSessionServices {
    projects?: ProjectService
    sessions?: SessionService
    chatMessages?: ChatMessageService
    agentRun?: AgentRunService
    fileSystem?: FileSystemService
    models?: ModelCatalogService
    settings?: SettingsService
    persistence?: PersistenceService
    subAgents?: SubAgentService
}

export interface BotProjectSessionToolOptions {
    capabilityClient?: PluginCapabilityClient
    services?: BotProjectSessionServices
    resolveSession: (sessionId: string) => BotSessionLookupResult | undefined
    now?: () => number
    generateId?: () => string
}

export type BotCreateProjectInput = {
    name: string
    path?: string
    paths?: string[]
    work_location?: 'local' | 'worktree'
}

export type BotSearchProjectSessionsInput = {
    project_id?: string
    project_name?: string
    project_path?: string
    query?: string
    status?: 'all' | 'running' | 'idle' | 'error'
    include_archived?: boolean
    limit?: number
}

export type BotCreateSessionInput = {
    project_id?: string
    project_path?: string
    title: string
    work_location?: 'local' | 'worktree'
    branch?: string
    model_id?: string
    reasoning_effort?: string
}

export type BotReadSessionOutputInput = {
    session_id: string
    from?: 'latest' | 'oldest'
    offset?: number
    limit?: number
    include_intermediate_text?: boolean
    max_chars_per_turn?: number
    max_total_chars?: number
}

export type BotSendSessionMessageInput = {
    session_id: string
    message: string
    follow_up_mode?: 'queue' | 'steer'
    model_id?: string
    reasoning_effort?: string
}

export interface ExtractedSessionOutputTurn {
    turnIndex: number
    entryId: string
    createdAt: number
    completedAt?: number
    model?: string
    status: AssistantEntry['status']
    stopReason: AssistantEntry['stopReason']
    text: string
    truncated: boolean
}

export interface ExtractSessionOutputsOptions {
    from?: 'latest' | 'oldest'
    offset?: number
    limit?: number
    includeIntermediateText?: boolean
    maxCharsPerTurn?: number
    maxTotalChars?: number
}

export interface ExtractSessionOutputsResult {
    totalTurns: number
    returnedTurns: number
    hasMore: boolean
    truncated: boolean
    outputs: ExtractedSessionOutputTurn[]
}

export const BOT_CREATE_PROJECT_DESCRIPTION =
    'Bot-only tool: register one or more existing local directories as a CPA workspace project (idempotent by canonical path set; does not create directories on disk).'

export const BOT_CREATE_PROJECT_PARAMETERS: Record<string, unknown> = {
    type: 'object',
    properties: {
        name: {
            type: 'string',
            description: 'Display name for the project.',
        },
        path: {
            type: 'string',
            description: 'Primary existing absolute directory path on disk (provide path, paths, or both).',
        },
        paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'One or more existing absolute directory paths for single- or multi-folder projects.',
        },
        work_location: {
            type: 'string',
            enum: ['local', 'worktree'],
            description: 'Optional default work location preference for the new project.',
        },
    },
    required: ['name'],
    additionalProperties: false,
}

export const BOT_SEARCH_PROJECT_SESSIONS_DESCRIPTION =
    'Bot-only tool: search CPA projects and non-Bot project sessions. Completed sessions are restricted to the last 4 hours (prompt-cache window); running or unfinished sessions are always included regardless of age.'

export const BOT_SEARCH_PROJECT_SESSIONS_PARAMETERS: Record<string, unknown> = {
    type: 'object',
    properties: {
        project_id: {
            type: 'string',
            description: 'Exact project ID filter.',
        },
        project_name: {
            type: 'string',
            description: 'Case-insensitive substring filter on project name.',
        },
        project_path: {
            type: 'string',
            description: 'Directory path filter (canonicalized across symlinks and trailing slashes).',
        },
        query: {
            type: 'string',
            description: 'Case-insensitive substring filter on session title, branch, session ID, or project name.',
        },
        status: {
            type: 'string',
            enum: ['all', 'running', 'idle', 'error'],
            description: 'Filter sessions by live execution state (default: all).',
        },
        include_archived: {
            type: 'boolean',
            description: 'Whether to include archived sessions (default: false).',
        },
        limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            description: 'Maximum number of sessions to return (default: 20, max: 100).',
        },
    },
    additionalProperties: false,
}

export const BOT_CREATE_SESSION_DESCRIPTION =
    'Bot-only tool: silently create a new project session without stealing UI focus or overwriting project defaults. Choose work_location (local or worktree) based on the task itself.'

export const BOT_CREATE_SESSION_PARAMETERS: Record<string, unknown> = {
    type: 'object',
    properties: {
        project_id: {
            type: 'string',
            description: 'Target project ID (provide project_id, project_path, or both pointing to the same project).',
        },
        project_path: {
            type: 'string',
            description: 'Target project directory path (provide project_id, project_path, or both pointing to the same project).',
        },
        title: {
            type: 'string',
            description: 'Descriptive task title for the new session.',
        },
        work_location: {
            type: 'string',
            enum: ['local', 'worktree'],
            description: 'Execution workspace choice decided by the Bot based on the task (local or worktree).',
        },
        branch: {
            type: 'string',
            description: 'Optional Git branch name or base branch for the session.',
        },
        model_id: {
            type: 'string',
            description: 'Optional model ID override for the session.',
        },
        reasoning_effort: {
            type: 'string',
            description: 'Optional reasoning effort override supported by the selected model.',
        },
    },
    required: ['title'],
    additionalProperties: false,
}

export const BOT_READ_SESSION_OUTPUT_DESCRIPTION =
    'Bot-only tool: read ONLY visible assistant model output text from a non-Bot project session (excludes user prompts, thinking traces, tool calls, tool outputs, compaction summaries, error diagnostics, and internal entries).'

export const BOT_READ_SESSION_OUTPUT_PARAMETERS: Record<string, unknown> = {
    type: 'object',
    properties: {
        session_id: {
            type: 'string',
            description: 'Target non-Bot project session ID.',
        },
        from: {
            type: 'string',
            enum: ['latest', 'oldest'],
            description: 'Pagination anchor direction (default: latest).',
        },
        offset: {
            type: 'integer',
            minimum: 0,
            description: 'Number of turns to skip from the anchor (default: 0).',
        },
        limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Maximum number of assistant turns to return (default: 5, max: 50).',
        },
        include_intermediate_text: {
            type: 'boolean',
            description: 'When true (default), concatenate all assistant text blocks within a turn; when false, keep only the final non-empty text block per turn.',
        },
        max_chars_per_turn: {
            type: 'integer',
            minimum: 200,
            maximum: 20000,
            description: 'Maximum characters retained per turn (default: 4000, range: 200..20000).',
        },
        max_total_chars: {
            type: 'integer',
            minimum: 500,
            maximum: 40000,
            description: 'Maximum total characters retained across all returned turns (default: 16000, range: 500..40000).',
        },
    },
    required: ['session_id'],
    additionalProperties: false,
}

export const BOT_SEND_SESSION_MESSAGE_DESCRIPTION =
    'Bot-only tool: asynchronously dispatch a message to a non-Bot project session without blocking the Bot turn. Preserves the existing session title. Defaults to queue when the target session is already running; supports steer for immediate redirection.'

export const BOT_SEND_SESSION_MESSAGE_PARAMETERS: Record<string, unknown> = {
    type: 'object',
    properties: {
        session_id: {
            type: 'string',
            description: 'Target non-Bot, non-archived project session ID.',
        },
        message: {
            type: 'string',
            description: 'Instruction text to send to the target session.',
        },
        follow_up_mode: {
            type: 'string',
            enum: ['queue', 'steer'],
            description: 'Delivery mode when the target session is currently running (default: queue).',
        },
        model_id: {
            type: 'string',
            description: 'Optional model ID override for this dispatch.',
        },
        reasoning_effort: {
            type: 'string',
            description: 'Optional reasoning effort override for this dispatch.',
        },
    },
    required: ['session_id', 'message'],
    additionalProperties: false,
}

function errorResult(message: string): ToolResult {
    return {
        content: [{ type: 'text', text: message }],
        isError: true,
    }
}

function jsonResult(payload: Record<string, unknown>): ToolResult {
    return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        details: payload,
        isError: false,
    }
}

function assertBotCaller(
    options: BotProjectSessionToolOptions,
    toolContext: ToolExecutionContext,
    toolName: string,
): { botId: string; sessionId: string } | ToolResult {
    const sessionId = typeof toolContext?.sessionId === 'string' ? toolContext.sessionId.trim() : ''
    if (!sessionId) {
        return errorResult(`${toolName} can only be called inside a Bot session.`)
    }
    const info = options.resolveSession(sessionId)
    if (!info?.botId || info.scheduleId) {
        return errorResult(`${toolName} can only be called inside a Bot session.`)
    }
    return { botId: info.botId, sessionId }
}

/**
 * Strips trailing path separators while preserving filesystem roots ('/', 'C:/', 'C:\\')
 * without lexically collapsing '..' segments so OS stat/realPath resolves symlinks authentically.
 */
function stripTrailingSlashes(rawPath: string): string {
    const trimmed = rawPath.trim()
    if (!trimmed || trimmed === '/' || /^[a-zA-Z]:[\/]?$/.test(trimmed)) {
        return trimmed
    }
    const stripped = trimmed.replace(/[\/]+$/, '')
    if (!stripped) return '/'
    if (/^[a-zA-Z]:$/.test(stripped)) return `${stripped}${trimmed.includes('\\') ? '\\' : '/'}`
    return stripped
}

async function canonicalizePath(
    rawPath: string,
    capabilityClient?: PluginCapabilityClient,
    opts?: { strict?: boolean },
): Promise<string> {
    const osPath = stripTrailingSlashes(rawPath)
    if (!capabilityClient || typeof capabilityClient.invoke !== 'function') {
        if (opts?.strict) {
            throw new Error(`Cannot canonicalize directory path without native:realPath capability: ${osPath}`)
        }
        return normalizePath(osPath)
    }
    try {
        const resolved = await capabilityClient.invoke('native:realPath', [osPath])
        if (typeof resolved === 'string' && resolved.trim().length > 0) {
            return normalizePath(resolved.trim())
        }
        if (opts?.strict) {
            throw new Error(`native:realPath returned empty path for ${osPath}`)
        }
    } catch (err) {
        if (opts?.strict) {
            const detail = err instanceof Error ? err.message : String(err)
            throw new Error(`Failed to resolve canonical path for ${osPath}: ${detail}`)
        }
    }
    return normalizePath(osPath)
}

async function assertExistingDirectory(
    rawPath: string,
    options: BotProjectSessionToolOptions,
    opts?: { strictRealPath?: boolean },
): Promise<{ ok: true; canonicalPath: string } | { ok: false; error: string }> {
    const trimmed = rawPath.trim()
    if (!trimmed || !isAbsolutePath(trimmed)) {
        return { ok: false, error: `Path must be an absolute directory path: ${rawPath}` }
    }
    const osPath = stripTrailingSlashes(trimmed)

    let stat: Record<string, unknown> | null = null
    if (options.capabilityClient && typeof options.capabilityClient.invoke === 'function') {
        try {
            stat = (await options.capabilityClient.invoke('native:stat', [osPath])) as Record<string, unknown> | null
        } catch (err) {
            if (!options.services?.fileSystem?.stat) {
                const detail = err instanceof Error ? err.message : String(err)
                return { ok: false, error: `Directory does not exist or cannot be accessed (${osPath}): ${detail}` }
            }
        }
    }

    if (!stat && options.services?.fileSystem?.stat) {
        try {
            stat = (await options.services.fileSystem.stat(osPath)) as Record<string, unknown> | null
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err)
            return { ok: false, error: `Directory does not exist or cannot be accessed (${osPath}): ${detail}` }
        }
    }

    if (!stat) {
        return { ok: false, error: `Unable to verify directory path: ${osPath}` }
    }

    const isDir = stat.isDir === true || stat.isDirectory === true
    if (!isDir) {
        return { ok: false, error: `Path is not a directory: ${osPath}` }
    }

    try {
        const canonicalPath = await canonicalizePath(osPath, options.capabilityClient, {
            strict: opts?.strictRealPath,
        })
        return { ok: true, canonicalPath }
    } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        return { ok: false, error: detail }
    }
}

function getProjectRawPaths(project: Project): string[] {
    const list: string[] = []
    if (typeof project.path === 'string' && project.path.trim()) {
        list.push(project.path.trim())
    }
    if (Array.isArray(project.paths)) {
        for (const p of project.paths) {
            if (typeof p === 'string' && p.trim() && !list.includes(p.trim())) {
                list.push(p.trim())
            }
        }
    }
    return list
}

async function getProjectCanonicalPaths(
    project: Project,
    capabilityClient?: PluginCapabilityClient,
): Promise<string[]> {
    const rawPaths = getProjectRawPaths(project)
    const canonical = await Promise.all(
        rawPaths.map((p) => canonicalizePath(p, capabilityClient)),
    )
    return [...new Set(canonical)]
}

function buildCanonicalPathSetKey(paths: readonly string[]): string {
    return [...new Set(paths)].sort().join('\0')
}

async function listProjects(services?: BotProjectSessionServices): Promise<readonly Project[]> {
    const snapshot = services?.projects?.getSnapshot?.()
    if (Array.isArray(snapshot)) {
        return snapshot
    }
    if (services?.projects?.list) {
        const listed = await services.projects.list()
        if (Array.isArray(listed)) return listed
    }
    return []
}

async function listSessions(services?: BotProjectSessionServices): Promise<readonly SessionItem[]> {
    const snapshot = services?.sessions?.getSnapshot?.()
    if (Array.isArray(snapshot)) {
        return snapshot
    }
    if (services?.sessions?.list) {
        const listed = await services.sessions.list()
        if (Array.isArray(listed)) return listed
    }
    return []
}

async function findSessionById(
    sessionId: string,
    services?: BotProjectSessionServices,
): Promise<SessionItem | undefined> {
    const snapshot = services?.sessions?.getSnapshot?.()
    if (Array.isArray(snapshot)) {
        const matched = snapshot.find((item) => item.id === sessionId)
        if (matched) return matched
    }
    if (services?.sessions?.get) {
        return await services.sessions.get(sessionId)
    }
    return undefined
}

function collectSubAgentSessionIds(services?: BotProjectSessionServices): Set<string> {
    const ids = new Set<string>()
    const records = services?.subAgents?.getAgents?.() ?? []
    for (const record of records) {
        if (typeof record?.sessionId === 'string' && record.sessionId.trim()) {
            ids.add(record.sessionId.trim())
        }
    }
    return ids
}

function resolveSessionRunStatus(
    sessionId: string,
    services?: BotProjectSessionServices,
): { isRunning: boolean; runStatus: AgentRunStatus } {
    const runState = services?.agentRun?.getRunState?.(sessionId)
    const activeRun = services?.sessions?.getActiveRun?.(sessionId)
    if (runState?.isStreaming) {
        const status: AgentRunStatus =
            activeRun && ACTIVE_RUN_STATUSES.has(activeRun.status)
                ? activeRun.status
                : 'running'
        return { isRunning: true, runStatus: status }
    }
    if (activeRun && ACTIVE_RUN_STATUSES.has(activeRun.status)) {
        return { isRunning: true, runStatus: activeRun.status }
    }
    if (activeRun?.status === 'error') {
        return { isRunning: false, runStatus: 'error' }
    }
    return { isRunning: false, runStatus: 'idle' }
}

/**
 * Checks whether a loaded session's conversation entries indicate an unfinished turn.
 * Skips internal entries and trailing compaction markers so user -> compaction remains unfinished.
 */
function readSessionEntries(chat: ChatMessageService | undefined, sessionId: string): readonly ConversationEntry[] {
    return chat?.getEntriesSnapshot?.(sessionId) ?? chat?.getEntries?.(sessionId) ?? []
}

function isEntriesUnfinished(entries: readonly ConversationEntry[]): boolean {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]
        if (!entry || entry.visibility === 'internal' || entry.kind === 'compaction') {
            continue
        }
        if (entry.kind === 'user' || entry.kind === 'toolResult') {
            return true
        }
        if (entry.kind === 'assistant') {
            return (
                entry.status === 'streaming' ||
                entry.stopReason === 'toolUse' ||
                entry.stopReason === 'pending'
            )
        }
        return false
    }
    return false
}

function validateModelAndReasoning(
    options: BotProjectSessionToolOptions,
    requestedModelId: string | undefined,
    requestedReasoningEffort: string | undefined,
    fallbackModelId: string | undefined,
    fallbackReasoningEffort: string | undefined,
): { ok: true; modelId?: string; reasoningEffort?: string } | { ok: false; error: string } {
    const catalog = options.services?.models?.getModels?.() ?? []
    const effectiveModelId = requestedModelId ?? fallbackModelId

    if (requestedModelId !== undefined && catalog.length > 0) {
        const matched = catalog.find((item: any) => item?.id === requestedModelId)
        if (!matched) {
            return { ok: false, error: `Unknown model_id: ${requestedModelId}` }
        }
    }

    const effectiveReasoningEffort = requestedReasoningEffort ?? fallbackReasoningEffort
    if (requestedReasoningEffort !== undefined && effectiveModelId && catalog.length > 0) {
        const matched = catalog.find((item: any) => item?.id === effectiveModelId)
        const levels = Array.isArray(matched?.reasoningLevels) ? matched.reasoningLevels : []
        if (levels.length > 0) {
            const valid = levels.some(
                (level: any) =>
                    level?.id === requestedReasoningEffort ||
                    level?.requestValue === requestedReasoningEffort,
            )
            if (!valid) {
                const allowed = levels.map((level: any) => level?.id ?? level?.requestValue).filter(Boolean).join(', ')
                return {
                    ok: false,
                    error: `Unsupported reasoning_effort "${requestedReasoningEffort}" for model "${effectiveModelId}". Allowed values: ${allowed}`,
                }
            }
        }
    }

    return {
        ok: true,
        modelId: effectiveModelId,
        reasoningEffort: effectiveReasoningEffort,
    }
}

async function resolveTargetProject(
    options: BotProjectSessionToolOptions,
    projectId?: string,
    projectPath?: string,
): Promise<{ ok: true; project: Project } | { ok: false; error: string }> {
    const projects = await listProjects(options.services)
    if (projectId) {
        const found = projects.find((item) => item.id === projectId)
        if (!found) {
            return { ok: false, error: `Project not found for project_id: ${projectId}` }
        }
        if (projectPath) {
            const targetCanonical = await canonicalizePath(projectPath, options.capabilityClient)
            const canonicalPaths = await getProjectCanonicalPaths(found, options.capabilityClient)
            if (!canonicalPaths.includes(targetCanonical)) {
                return {
                    ok: false,
                    error: `Inconsistent project arguments: project_id "${projectId}" does not match project_path "${projectPath}".`,
                }
            }
        }
        return { ok: true, project: found }
    }
    if (projectPath) {
        const targetCanonical = await canonicalizePath(projectPath, options.capabilityClient)
        for (const project of projects) {
            const canonicalPaths = await getProjectCanonicalPaths(project, options.capabilityClient)
            if (canonicalPaths.includes(targetCanonical)) {
                return { ok: true, project }
            }
        }
        return { ok: false, error: `Project not found for project_path: ${projectPath}` }
    }
    return { ok: false, error: 'Either project_id or project_path must be provided.' }
}

async function assertTargetSessionAllowed(
    session: SessionItem | undefined,
    sessionId: string,
    subAgentSessionIds: Set<string>,
    services: BotProjectSessionServices | undefined,
    opts: { allowArchived: boolean },
): Promise<{ ok: true; session: SessionItem; project: Project } | { ok: false; error: string }> {
    if (!session) {
        return { ok: false, error: `Session not found: ${sessionId}` }
    }
    if (typeof session.botId === 'string' && session.botId.trim().length > 0) {
        return { ok: false, error: `Access denied: target session ${sessionId} is a Bot session.` }
    }
    if (subAgentSessionIds.has(session.id)) {
        return { ok: false, error: `Access denied: target session ${sessionId} is a subagent session.` }
    }
    if (!opts.allowArchived && session.archivedAt) {
        return { ok: false, error: `Cannot send message to archived session: ${sessionId}` }
    }
    const projectId = typeof session.projectId === 'string' ? session.projectId.trim() : ''
    if (!projectId) {
        return { ok: false, error: `Access denied: target session ${sessionId} does not belong to any project.` }
    }
    const projects = await listProjects(services)
    const matchedProject = projects.find((p) => p.id === projectId)
    if (!matchedProject) {
        return { ok: false, error: `Access denied: project "${projectId}" for target session ${sessionId} no longer exists.` }
    }
    return { ok: true, session, project: matchedProject }
}

/**
 * Pure extractor returning ONLY visible assistant text output turns from raw session entries.
 * Never exposes user prompts, thinking blocks, tool call arguments, tool outputs,
 * compaction summaries, raw error diagnostics, or internal entries.
 */
export function extractSessionModelOutputs(
    entries: readonly ConversationEntry[],
    options: ExtractSessionOutputsOptions = {},
): ExtractSessionOutputsResult {
    const includeIntermediateText = options.includeIntermediateText !== false
    const from = options.from === 'oldest' ? 'oldest' : 'latest'
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    const limit = Math.min(50, Math.max(1, Math.floor(options.limit ?? 5)))
    const maxCharsPerTurn = Math.min(20_000, Math.max(1, Math.floor(options.maxCharsPerTurn ?? 4_000)))
    const maxTotalChars = Math.min(40_000, Math.max(1, Math.floor(options.maxTotalChars ?? 16_000)))

    interface RawTurn {
        entryId: string
        createdAt: number
        completedAt?: number
        model?: string
        status: AssistantEntry['status']
        stopReason: AssistantEntry['stopReason']
        segments: string[]
    }

    const turns: RawTurn[] = []
    let activeTurn: RawTurn | null = null

    for (const entry of entries) {
        if (!entry || entry.visibility === 'internal') {
            continue
        }
        if (entry.kind === 'user' || entry.kind === 'compaction') {
            activeTurn = null
            continue
        }
        if (entry.kind !== 'assistant') {
            continue
        }

        const blockSegments: string[] = []
        if (Array.isArray(entry.content)) {
            for (const block of entry.content) {
                if (block && block.type === 'text' && typeof block.text === 'string') {
                    const trimmedText = block.text.trim()
                    if (trimmedText.length > 0) {
                        blockSegments.push(trimmedText)
                    }
                }
            }
        }

        if (!activeTurn) {
            activeTurn = {
                entryId: entry.id,
                createdAt: entry.createdAt,
                completedAt: entry.completedAt,
                model: entry.model,
                status: entry.status,
                stopReason: entry.stopReason,
                segments: [...blockSegments],
            }
            turns.push(activeTurn)
        } else {
            activeTurn.entryId = entry.id
            activeTurn.completedAt = entry.completedAt ?? activeTurn.completedAt
            activeTurn.model = entry.model ?? activeTurn.model
            activeTurn.status = entry.status
            activeTurn.stopReason = entry.stopReason
            if (blockSegments.length > 0) {
                activeTurn.segments.push(...blockSegments)
            }
        }
    }

    const indexedTurns = turns.map((turn, idx) => {
        const text = includeIntermediateText
            ? turn.segments.join('\n\n')
            : (turn.segments.length > 0 ? turn.segments[turn.segments.length - 1]! : '')
        return {
            turnIndex: idx + 1,
            entryId: turn.entryId,
            createdAt: turn.createdAt,
            ...(turn.completedAt !== undefined ? { completedAt: turn.completedAt } : {}),
            ...(turn.model ? { model: turn.model } : {}),
            status: turn.status,
            stopReason: turn.stopReason,
            text,
        }
    })

    const totalTurns = indexedTurns.length
    let start = 0
    let end = 0
    let hasMore = false

    if (from === 'latest') {
        end = Math.max(0, totalTurns - offset)
        start = Math.max(0, end - limit)
        hasMore = start > 0
    } else {
        start = Math.min(totalTurns, offset)
        end = Math.min(totalTurns, start + limit)
        hasMore = end < totalTurns
    }

    const selected = indexedTurns.slice(start, end)
    let remainingTotalChars = maxTotalChars
    let anyTruncated = false

    // Prioritize newest turns when reading from 'latest' so recent conclusions are never starved
    const allocationOrder =
        from === 'latest'
            ? selected.map((_, i) => selected.length - 1 - i)
            : selected.map((_, i) => i)

    const outputs = new Array<ExtractedSessionOutputTurn>(selected.length)
    for (const idx of allocationOrder) {
        const item = selected[idx]!
        const cap = Math.min(maxCharsPerTurn, Math.max(0, remainingTotalChars))
        let text = item.text
        let truncated = false
        if (text.length > cap) {
            text = cap > 0 ? text.slice(0, cap) : ''
            truncated = true
            anyTruncated = true
        }
        remainingTotalChars = Math.max(0, remainingTotalChars - text.length)
        outputs[idx] = {
            ...item,
            text,
            truncated,
        }
    }

    return {
        totalTurns,
        returnedTurns: outputs.length,
        hasMore,
        truncated: anyTruncated,
        outputs,
    }
}

export function createBotCreateProjectTool(
    options: BotProjectSessionToolOptions,
): AgentTool<BotCreateProjectInput> {
    const now = options.now ?? (() => Date.now())
    return {
        name: BOT_CREATE_PROJECT_TOOL_NAME,
        label: BOT_CREATE_PROJECT_TOOL_NAME,
        description: BOT_CREATE_PROJECT_DESCRIPTION,
        parameters: BOT_CREATE_PROJECT_PARAMETERS,
        targetAgent: 'main',
        exposure: 'both',
        validate(raw: unknown): BotCreateProjectInput {
            if (!raw || typeof raw !== 'object') {
                throw new Error('Invalid arguments: expected an object.')
            }
            const obj = raw as Record<string, unknown>
            const name = typeof obj.name === 'string' ? obj.name.trim() : ''
            if (!name) {
                throw new Error('name must be a non-empty string.')
            }

            let path: string | undefined
            if (obj.path !== undefined) {
                if (typeof obj.path !== 'string' || !obj.path.trim() || !isAbsolutePath(obj.path.trim())) {
                    throw new Error('path must be an absolute directory path.')
                }
                path = obj.path.trim()
            }

            let paths: string[] | undefined
            if (obj.paths !== undefined) {
                if (!Array.isArray(obj.paths)) {
                    throw new Error('paths must be an array of absolute directory paths.')
                }
                paths = obj.paths.map((item) => {
                    if (typeof item !== 'string' || !item.trim() || !isAbsolutePath(item.trim())) {
                        throw new Error(`Invalid path entry in paths: ${String(item)}`)
                    }
                    return item.trim()
                })
            }

            if (!path && (!paths || paths.length === 0)) {
                throw new Error('Either path or a non-empty paths array must be provided.')
            }

            let work_location: 'local' | 'worktree' | undefined
            if (obj.work_location !== undefined) {
                if (obj.work_location !== 'local' && obj.work_location !== 'worktree') {
                    throw new Error('work_location must be "local" or "worktree".')
                }
                work_location = obj.work_location
            }

            return {
                name,
                ...(path ? { path } : {}),
                ...(paths ? { paths } : {}),
                ...(work_location ? { work_location } : {}),
            }
        },
        async execute(
            _toolCallId: string,
            args: BotCreateProjectInput,
            toolContext: ToolExecutionContext,
        ): Promise<ToolResult> {
            const caller = assertBotCaller(options, toolContext, BOT_CREATE_PROJECT_TOOL_NAME)
            if ('isError' in caller) return caller

            if (!options.services?.projects?.save) {
                return errorResult('Project service is unavailable.')
            }

            const rawInputs: string[] = [
                ...(args.path ? [args.path] : []),
                ...(args.paths ?? []),
            ]
            if (rawInputs.length === 0) {
                return errorResult('Either path or a non-empty paths array must be provided.')
            }

            const canonicalPaths: string[] = []
            for (const rawInput of rawInputs) {
                const check = await assertExistingDirectory(rawInput, options, { strictRealPath: true })
                if (!check.ok) {
                    return errorResult(check.error)
                }
                if (!canonicalPaths.includes(check.canonicalPath)) {
                    canonicalPaths.push(check.canonicalPath)
                }
            }

            const requestedSetKey = buildCanonicalPathSetKey(canonicalPaths)

            return await withProjectCreateLock(async () => {
                const existingProjects = await listProjects(options.services)
                for (const project of existingProjects) {
                    const existingCanonical = await getProjectCanonicalPaths(project, options.capabilityClient)
                    if (buildCanonicalPathSetKey(existingCanonical) === requestedSetKey) {
                        return jsonResult({
                            created: false,
                            existed: true,
                            project: {
                                id: project.id,
                                name: project.name,
                                path: project.path ?? project.paths?.[0],
                                paths: getProjectRawPaths(project),
                                workLocation: project.workLocation ?? 'local',
                            },
                        })
                    }
                }

                const ts = now()
                const id = options.generateId?.() ?? `proj_${ts}_${Math.random().toString(36).slice(2, 8)}`
                const primaryPath = canonicalPaths[0]!
                const newProject: Project = {
                    id,
                    name: args.name,
                    path: primaryPath,
                    paths: canonicalPaths,
                    pinned: false,
                    createdAt: ts,
                    updatedAt: ts,
                    ...(args.work_location ? { workLocation: args.work_location } : {}),
                }

                await options.services!.projects!.save(newProject)
                if (args.work_location && options.services!.projects!.update) {
                    await options.services!.projects!.update(newProject.id, { workLocation: args.work_location })
                }
                if (options.services?.persistence?.flush) {
                    await options.services.persistence.flush()
                } else {
                    options.services?.chatMessages?.schedulePersist?.(true)
                }

                return jsonResult({
                    created: true,
                    existed: false,
                    project: {
                        id: newProject.id,
                        name: newProject.name,
                        path: newProject.path,
                        paths: newProject.paths,
                        workLocation: newProject.workLocation ?? 'local',
                    },
                })
            })
        },
    }
}

export function createBotSearchProjectSessionsTool(
    options: BotProjectSessionToolOptions,
): AgentTool<BotSearchProjectSessionsInput> {
    const now = options.now ?? (() => Date.now())
    return {
        name: BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
        label: BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME,
        description: BOT_SEARCH_PROJECT_SESSIONS_DESCRIPTION,
        parameters: BOT_SEARCH_PROJECT_SESSIONS_PARAMETERS,
        targetAgent: 'main',
        exposure: 'both',
        validate(raw: unknown): BotSearchProjectSessionsInput {
            if (raw === undefined || raw === null) {
                return {}
            }
            if (typeof raw !== 'object') {
                throw new Error('Invalid arguments: expected an object.')
            }
            const obj = raw as Record<string, unknown>
            const status = obj.status === undefined ? 'all' : obj.status
            if (status !== 'all' && status !== 'running' && status !== 'idle' && status !== 'error') {
                throw new Error('status must be "all", "running", "idle", or "error".')
            }
            let limit: number | undefined
            if (obj.limit !== undefined) {
                const parsed = Number(obj.limit)
                if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
                    throw new Error('limit must be an integer between 1 and 100.')
                }
                limit = parsed
            }
            return {
                ...(typeof obj.project_id === 'string' && obj.project_id.trim()
                    ? { project_id: obj.project_id.trim() }
                    : {}),
                ...(typeof obj.project_name === 'string' && obj.project_name.trim()
                    ? { project_name: obj.project_name.trim() }
                    : {}),
                ...(typeof obj.project_path === 'string' && obj.project_path.trim()
                    ? { project_path: obj.project_path.trim() }
                    : {}),
                ...(typeof obj.query === 'string' && obj.query.trim()
                    ? { query: obj.query.trim() }
                    : {}),
                status,
                include_archived: obj.include_archived === true,
                limit: limit ?? 20,
            }
        },
        async execute(
            _toolCallId: string,
            args: BotSearchProjectSessionsInput,
            toolContext: ToolExecutionContext,
        ): Promise<ToolResult> {
            const caller = assertBotCaller(options, toolContext, BOT_SEARCH_PROJECT_SESSIONS_TOOL_NAME)
            if ('isError' in caller) return caller

            const allProjects = await listProjects(options.services)
            const hasProjectFilter = Boolean(args.project_id || args.project_name || args.project_path)
            const canonicalFilterPath = args.project_path
                ? await canonicalizePath(args.project_path, options.capabilityClient)
                : undefined
            const nameNeedle = args.project_name?.toLowerCase()

            const matchedProjects: Project[] = []
            for (const project of allProjects) {
                if (args.project_id && project.id !== args.project_id) {
                    continue
                }
                if (nameNeedle && !project.name.toLowerCase().includes(nameNeedle)) {
                    continue
                }
                if (canonicalFilterPath) {
                    const canonicalPaths = await getProjectCanonicalPaths(project, options.capabilityClient)
                    if (!canonicalPaths.includes(canonicalFilterPath)) {
                        continue
                    }
                }
                matchedProjects.push(project)
            }

            if (hasProjectFilter && matchedProjects.length === 0) {
                return jsonResult({
                    completedSessionMaxAgeHours: BOT_SEARCH_COMPLETED_SESSION_MAX_AGE_MS / (60 * 60 * 1000),
                    totalMatchedProjects: 0,
                    totalMatchedSessions: 0,
                    returnedCount: 0,
                    unfinishedScanDegraded: false,
                    matchedProjects: [],
                    sessions: [],
                })
            }

            const matchedProjectMap = new Map(matchedProjects.map((p) => [p.id, p]))
            const allSessions = await listSessions(options.services)
            const subAgentSessionIds = collectSubAgentSessionIds(options.services)
            const confirmedUnfinishedIds = new Set<string>()
            const fallbackSessionIds = new Set<string>()
            let fastScanFailed = false
            let unfinishedScanDegraded = false

            if (options.capabilityClient && typeof options.capabilityClient.invoke === 'function') {
                try {
                    const scan = (await options.capabilityClient.invoke('session:findUnfinished', [])) as {
                        unfinishedSessionIds?: string[]
                        fallbackSessionIds?: string[]
                        activeSubAgents?: Array<{ parentSessionId?: string; sessionId?: string }>
                    } | null
                    if (scan && typeof scan === 'object') {
                        for (const sid of scan.unfinishedSessionIds ?? []) {
                            if (typeof sid === 'string' && sid.trim()) confirmedUnfinishedIds.add(sid.trim())
                        }
                        for (const sid of scan.fallbackSessionIds ?? []) {
                            if (typeof sid === 'string' && sid.trim()) fallbackSessionIds.add(sid.trim())
                        }
                        for (const sub of scan.activeSubAgents ?? []) {
                            if (typeof sub?.parentSessionId === 'string' && sub.parentSessionId.trim()) {
                                confirmedUnfinishedIds.add(sub.parentSessionId.trim())
                            }
                            if (typeof sub?.sessionId === 'string' && sub.sessionId.trim()) {
                                subAgentSessionIds.add(sub.sessionId.trim())
                            }
                        }
                    }
                } catch {
                    fastScanFailed = true
                    unfinishedScanDegraded = true
                }
            }

            const currentTime = now()
            const queryNeedle = args.query?.toLowerCase()
            const statusFilter = args.status ?? 'all'
            const includeArchived = args.include_archived === true
            const limit = args.limit ?? 20

            const sessionCountByProject = new Map<string, number>()
            interface MatchedSessionEntry {
                id: string
                title: string
                projectId: string
                projectName: string
                branch?: string
                workLocation?: 'local' | 'worktree'
                worktreePath?: string
                modelId?: string
                reasoningEffort?: string
                archived: boolean
                isArchived: boolean
                isRunning: boolean
                isUnfinished: boolean
                unfinishedState: 'unfinished' | 'completed' | 'unknown'
                runStatus: AgentRunStatus
                createdAt: number
                updatedAt: number
            }

            const matchedSessions: MatchedSessionEntry[] = []
            let fallbackChecksPerformed = 0

            for (const session of allSessions) {
                if (!session.projectId) continue
                const project = matchedProjectMap.get(session.projectId)
                if (!project) continue
                if (typeof session.botId === 'string' && session.botId.trim().length > 0) continue
                if (subAgentSessionIds.has(session.id)) continue
                if (!includeArchived && session.archivedAt) continue

                const { isRunning, runStatus } = resolveSessionRunStatus(session.id, options.services)
                const isResumable = Boolean(options.services?.chatMessages?.isSessionResumable?.(session.id))
                const inMemoryEntries = readSessionEntries(options.services?.chatMessages, session.id)
                const inMemoryUnfinished = inMemoryEntries.length > 0 && isEntriesUnfinished(inMemoryEntries)

                let isUnfinished =
                    isRunning ||
                    isResumable ||
                    confirmedUnfinishedIds.has(session.id) ||
                    inMemoryUnfinished
                let unfinishedState: 'unfinished' | 'completed' | 'unknown' = isUnfinished
                    ? 'unfinished'
                    : 'completed'

                const lastActivityAt = Number(session.updatedAt ?? session.createdAt ?? 0)
                const isOlderThanWindow = currentTime - lastActivityAt > BOT_SEARCH_COMPLETED_SESSION_MAX_AGE_MS

                // Bounded verification ONLY for ambiguous fallbackSessionIds or when the global fast scan itself failed
                const needsBoundedVerification =
                    !isUnfinished &&
                    isOlderThanWindow &&
                    (fallbackSessionIds.has(session.id) || fastScanFailed)
                if (needsBoundedVerification) {
                    if (inMemoryEntries.length > 0) {
                        unfinishedState = 'completed'
                    } else if (fallbackChecksPerformed < MAX_FALLBACK_VERIFICATIONS) {
                        fallbackChecksPerformed += 1
                        let verifiedEntries: readonly ConversationEntry[] | null = null
                        try {
                            if (options.capabilityClient && typeof options.capabilityClient.invoke === 'function') {
                                const raw = (await options.capabilityClient.invoke('session:get', [session.id])) as
                                    | { entries?: unknown }
                                    | null
                                    | undefined
                                if (raw === null || raw === undefined) {
                                    verifiedEntries = []
                                } else if (typeof raw === 'object' && Array.isArray(raw.entries)) {
                                    verifiedEntries = raw.entries as ConversationEntry[]
                                } else {
                                    // Malformed session:get response cannot prove completion
                                    verifiedEntries = null
                                }
                            } else if (options.services?.chatMessages?.ensureSessionLoaded) {
                                await options.services.chatMessages.ensureSessionLoaded(session.id)
                                verifiedEntries = readSessionEntries(options.services.chatMessages, session.id)
                            }
                        } catch {
                            verifiedEntries = null
                        }
                        if (verifiedEntries === null) {
                            unfinishedState = 'unknown'
                            unfinishedScanDegraded = true
                        } else if (isEntriesUnfinished(verifiedEntries)) {
                            isUnfinished = true
                            unfinishedState = 'unfinished'
                        } else {
                            unfinishedState = 'completed'
                        }
                    } else {
                        unfinishedState = 'unknown'
                        unfinishedScanDegraded = true
                    }
                }

                if (unfinishedState === 'completed' && isOlderThanWindow) {
                    continue
                }

                if (statusFilter === 'running' && !isRunning) continue
                if (statusFilter === 'idle' && (isRunning || runStatus !== 'idle')) continue
                if (statusFilter === 'error' && runStatus !== 'error') continue

                if (queryNeedle) {
                    const haystack = [
                        session.title ?? '',
                        session.branch ?? '',
                        session.id,
                        project.name,
                    ]
                        .join(' ')
                        .toLowerCase()
                    if (!haystack.includes(queryNeedle)) {
                        continue
                    }
                }

                sessionCountByProject.set(project.id, (sessionCountByProject.get(project.id) ?? 0) + 1)
                matchedSessions.push({
                    id: session.id,
                    title: session.title,
                    projectId: project.id,
                    projectName: project.name,
                    ...(session.branch ? { branch: session.branch } : {}),
                    ...(session.workLocation ? { workLocation: session.workLocation } : {}),
                    ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
                    ...(session.modelId ? { modelId: session.modelId } : {}),
                    ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
                    archived: Boolean(session.archivedAt),
                    isArchived: Boolean(session.archivedAt),
                    isRunning,
                    isUnfinished,
                    unfinishedState,
                    runStatus,
                    createdAt: session.createdAt,
                    updatedAt: session.updatedAt,
                })
            }

            matchedSessions.sort((a, b) => {
                if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
                if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
                return a.id.localeCompare(b.id)
            })

            const slicedSessions = matchedSessions.slice(0, limit)

            return jsonResult({
                completedSessionMaxAgeHours: BOT_SEARCH_COMPLETED_SESSION_MAX_AGE_MS / (60 * 60 * 1000),
                totalMatchedProjects: matchedProjects.length,
                totalMatchedSessions: matchedSessions.length,
                returnedCount: slicedSessions.length,
                unfinishedScanDegraded,
                matchedProjects: matchedProjects.map((project) => ({
                    id: project.id,
                    name: project.name,
                    path: project.path ?? project.paths?.[0],
                    paths: getProjectRawPaths(project),
                    workLocation: project.workLocation ?? 'local',
                    sessionCount: sessionCountByProject.get(project.id) ?? 0,
                })),
                sessions: slicedSessions,
            })
        },
    }
}

export function createBotCreateSessionTool(
    options: BotProjectSessionToolOptions,
): AgentTool<BotCreateSessionInput> {
    const now = options.now ?? (() => Date.now())
    return {
        name: BOT_CREATE_SESSION_TOOL_NAME,
        label: BOT_CREATE_SESSION_TOOL_NAME,
        description: BOT_CREATE_SESSION_DESCRIPTION,
        parameters: BOT_CREATE_SESSION_PARAMETERS,
        targetAgent: 'main',
        exposure: 'both',
        validate(raw: unknown): BotCreateSessionInput {
            if (!raw || typeof raw !== 'object') {
                throw new Error('Invalid arguments: expected an object.')
            }
            const obj = raw as Record<string, unknown>
            const project_id =
                typeof obj.project_id === 'string' && obj.project_id.trim()
                    ? obj.project_id.trim()
                    : undefined
            const project_path =
                typeof obj.project_path === 'string' && obj.project_path.trim()
                    ? obj.project_path.trim()
                    : undefined
            if (!project_id && !project_path) {
                throw new Error('Either project_id or project_path is required.')
            }
            const title = typeof obj.title === 'string' ? obj.title.trim() : ''
            if (!title) {
                throw new Error('title must be a non-empty string.')
            }
            let work_location: 'local' | 'worktree' | undefined
            if (obj.work_location !== undefined) {
                if (obj.work_location !== 'local' && obj.work_location !== 'worktree') {
                    throw new Error('work_location must be "local" or "worktree".')
                }
                work_location = obj.work_location
            }
            const branch =
                typeof obj.branch === 'string' && obj.branch.trim()
                    ? obj.branch.trim()
                    : undefined
            const model_id =
                typeof obj.model_id === 'string' && obj.model_id.trim()
                    ? obj.model_id.trim()
                    : undefined
            const reasoning_effort =
                typeof obj.reasoning_effort === 'string' && obj.reasoning_effort.trim()
                    ? obj.reasoning_effort.trim()
                    : undefined
            return {
                ...(project_id ? { project_id } : {}),
                ...(project_path ? { project_path } : {}),
                title,
                ...(work_location ? { work_location } : {}),
                ...(branch ? { branch } : {}),
                ...(model_id ? { model_id } : {}),
                ...(reasoning_effort ? { reasoning_effort } : {}),
            }
        },
        async execute(
            _toolCallId: string,
            args: BotCreateSessionInput,
            toolContext: ToolExecutionContext,
        ): Promise<ToolResult> {
            const caller = assertBotCaller(options, toolContext, BOT_CREATE_SESSION_TOOL_NAME)
            if ('isError' in caller) return caller

            if (!options.services?.sessions?.create) {
                return errorResult('Session service is unavailable.')
            }

            const projectLookup = await resolveTargetProject(options, args.project_id, args.project_path)
            if (!projectLookup.ok) {
                return errorResult(projectLookup.error)
            }
            const project = projectLookup.project

            const projectPaths = getProjectRawPaths(project)
            if (projectPaths.length === 0) {
                return errorResult(`Project "${project.id}" has no valid local directory configured.`)
            }
            let anyValidDir = false
            let lastDirError = ''
            for (const candidateDir of projectPaths) {
                const check = await assertExistingDirectory(candidateDir, options)
                if (check.ok) {
                    anyValidDir = true
                    break
                }
                lastDirError = check.error
            }
            if (!anyValidDir) {
                return errorResult(
                    `Project "${project.id}" does not have a verified accessible local directory on disk: ${lastDirError}`,
                )
            }

            const settings =
                options.services.settings?.getSnapshot?.() ??
                (await options.services.settings?.get?.().catch(() => undefined))
            const modelValidation = validateModelAndReasoning(
                options,
                args.model_id,
                args.reasoning_effort,
                settings?.modelId,
                settings?.reasoningLevel,
            )
            if (!modelValidation.ok) {
                return errorResult(modelValidation.error)
            }

            const workLocation = args.work_location ?? project.workLocation ?? 'local'
            const environmentId = workLocation === 'worktree' ? (project.environmentId ?? project.id) : null

            const sessionId = await options.services.sessions.create({
                title: args.title,
                projectId: project.id,
                workLocation,
                environmentId,
                ...(args.branch ? { branch: args.branch } : {}),
                ...(modelValidation.modelId ? { modelId: modelValidation.modelId } : {}),
                ...(modelValidation.reasoningEffort
                    ? { reasoningEffort: modelValidation.reasoningEffort }
                    : {}),
                activate: false,
                updateProjectDefaults: false,
            })

            rememberTrustedFreshSession(sessionId)

            if (options.services?.persistence?.flush) {
                await options.services.persistence.flush()
            } else {
                options.services?.chatMessages?.schedulePersist?.(true)
            }

            return jsonResult({
                sessionId,
                title: args.title,
                projectId: project.id,
                projectName: project.name,
                projectPath: project.path ?? project.paths?.[0] ?? null,
                workLocation,
                environmentId,
                branch: args.branch ?? null,
                modelId: modelValidation.modelId ?? null,
                reasoningEffort: modelValidation.reasoningEffort ?? null,
                createdAt: now(),
            })
        },
    }
}

export function createBotReadSessionOutputTool(
    options: BotProjectSessionToolOptions,
): AgentTool<BotReadSessionOutputInput> {
    return {
        name: BOT_READ_SESSION_OUTPUT_TOOL_NAME,
        label: BOT_READ_SESSION_OUTPUT_TOOL_NAME,
        description: BOT_READ_SESSION_OUTPUT_DESCRIPTION,
        parameters: BOT_READ_SESSION_OUTPUT_PARAMETERS,
        targetAgent: 'main',
        exposure: 'both',
        validate(raw: unknown): BotReadSessionOutputInput {
            if (!raw || typeof raw !== 'object') {
                throw new Error('Invalid arguments: expected an object.')
            }
            const obj = raw as Record<string, unknown>
            const session_id = typeof obj.session_id === 'string' ? obj.session_id.trim() : ''
            if (!session_id) {
                throw new Error('session_id must be a non-empty string.')
            }
            const from = obj.from === undefined ? 'latest' : obj.from
            if (from !== 'latest' && from !== 'oldest') {
                throw new Error('from must be "latest" or "oldest".')
            }
            const parseOptionalInt = (val: unknown, name: string, min: number, max: number): number | undefined => {
                if (val === undefined) return undefined
                const num = Number(val)
                if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
                    throw new Error(`${name} must be an integer between ${min} and ${max}.`)
                }
                return num
            }
            return {
                session_id,
                from,
                offset: parseOptionalInt(obj.offset, 'offset', 0, 10_000) ?? 0,
                limit: parseOptionalInt(obj.limit, 'limit', 1, 50) ?? 5,
                include_intermediate_text: obj.include_intermediate_text !== false,
                max_chars_per_turn: parseOptionalInt(obj.max_chars_per_turn, 'max_chars_per_turn', 200, 20_000) ?? 4_000,
                max_total_chars: parseOptionalInt(obj.max_total_chars, 'max_total_chars', 500, 40_000) ?? 16_000,
            }
        },
        async execute(
            _toolCallId: string,
            args: BotReadSessionOutputInput,
            toolContext: ToolExecutionContext,
        ): Promise<ToolResult> {
            const caller = assertBotCaller(options, toolContext, BOT_READ_SESSION_OUTPUT_TOOL_NAME)
            if ('isError' in caller) return caller

            const targetSession = await findSessionById(args.session_id, options.services)
            const subAgentSessionIds = collectSubAgentSessionIds(options.services)
            const guard = await assertTargetSessionAllowed(
                targetSession,
                args.session_id,
                subAgentSessionIds,
                options.services,
                { allowArchived: true },
            )
            if (!guard.ok) {
                return errorResult(guard.error)
            }

            let entries: readonly ConversationEntry[] = []
            if (options.services?.chatMessages) {
                await options.services.chatMessages.ensureSessionLoaded?.(args.session_id)
                entries = readSessionEntries(options.services.chatMessages, args.session_id)
            } else if (options.capabilityClient && typeof options.capabilityClient.invoke === 'function') {
                const rawSession = (await options.capabilityClient.invoke('session:get', [args.session_id])) as {
                    entries?: ConversationEntry[]
                } | null
                entries = Array.isArray(rawSession?.entries) ? rawSession.entries : []
            }

            const extracted = extractSessionModelOutputs(entries, {
                from: args.from,
                offset: args.offset,
                limit: args.limit,
                includeIntermediateText: args.include_intermediate_text,
                maxCharsPerTurn: args.max_chars_per_turn,
                maxTotalChars: args.max_total_chars,
            })

            const { isRunning, runStatus } = resolveSessionRunStatus(args.session_id, options.services)
            const isResumable = Boolean(options.services?.chatMessages?.isSessionResumable?.(args.session_id))

            return jsonResult({
                sessionId: guard.session.id,
                title: guard.session.title,
                projectId: guard.project.id,
                projectName: guard.project.name,
                ...(guard.session.branch ? { branch: guard.session.branch } : {}),
                ...(guard.session.workLocation ? { workLocation: guard.session.workLocation } : {}),
                isRunning,
                runStatus,
                isResumable,
                totalTurns: extracted.totalTurns,
                returnedTurns: extracted.returnedTurns,
                hasMore: extracted.hasMore,
                truncated: extracted.truncated,
                outputs: extracted.outputs,
            })
        },
    }
}

export function createBotSendSessionMessageTool(
    options: BotProjectSessionToolOptions,
): AgentTool<BotSendSessionMessageInput> {
    return {
        name: BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
        label: BOT_SEND_SESSION_MESSAGE_TOOL_NAME,
        description: BOT_SEND_SESSION_MESSAGE_DESCRIPTION,
        parameters: BOT_SEND_SESSION_MESSAGE_PARAMETERS,
        targetAgent: 'main',
        exposure: 'both',
        validate(raw: unknown): BotSendSessionMessageInput {
            if (!raw || typeof raw !== 'object') {
                throw new Error('Invalid arguments: expected an object.')
            }
            const obj = raw as Record<string, unknown>
            const session_id = typeof obj.session_id === 'string' ? obj.session_id.trim() : ''
            if (!session_id) {
                throw new Error('session_id must be a non-empty string.')
            }
            const message = typeof obj.message === 'string' ? obj.message.trim() : ''
            if (!message) {
                throw new Error('message must be a non-empty string.')
            }
            const follow_up_mode = obj.follow_up_mode === undefined ? 'queue' : obj.follow_up_mode
            if (follow_up_mode !== 'queue' && follow_up_mode !== 'steer') {
                throw new Error('follow_up_mode must be "queue" or "steer".')
            }
            const model_id =
                typeof obj.model_id === 'string' && obj.model_id.trim()
                    ? obj.model_id.trim()
                    : undefined
            const reasoning_effort =
                typeof obj.reasoning_effort === 'string' && obj.reasoning_effort.trim()
                    ? obj.reasoning_effort.trim()
                    : undefined
            return {
                session_id,
                message,
                follow_up_mode,
                ...(model_id ? { model_id } : {}),
                ...(reasoning_effort ? { reasoning_effort } : {}),
            }
        },
        async execute(
            _toolCallId: string,
            args: BotSendSessionMessageInput,
            toolContext: ToolExecutionContext,
        ): Promise<ToolResult> {
            const caller = assertBotCaller(options, toolContext, BOT_SEND_SESSION_MESSAGE_TOOL_NAME)
            if ('isError' in caller) return caller

            if (!options.services?.agentRun?.send) {
                return errorResult('Agent run service is unavailable.')
            }
            if (!options.services?.chatMessages?.ensureSessionLoaded) {
                return errorResult('Chat message service is unavailable to hydrate target session history.')
            }

            const initialSession = await findSessionById(args.session_id, options.services)
            const initialGuard = await assertTargetSessionAllowed(
                initialSession,
                args.session_id,
                collectSubAgentSessionIds(options.services),
                options.services,
                { allowArchived: false },
            )
            if (!initialGuard.ok) {
                return errorResult(initialGuard.error)
            }

            const modelValidation = validateModelAndReasoning(
                options,
                args.model_id,
                args.reasoning_effort,
                initialGuard.session.modelId,
                initialGuard.session.reasoningEffort,
            )
            if (!modelValidation.ok) {
                return errorResult(modelValidation.error)
            }

            // Ensure target session history is hydrated into memory before dispatching a new turn.
            try {
                await options.services.chatMessages.ensureSessionLoaded(args.session_id)
            } catch (err) {
                const detail = err instanceof Error ? err.message : String(err)
                return errorResult(`Failed to hydrate target session ${args.session_id}: ${detail}`)
            }

            // Re-validate session eligibility after hydration and inspect latest metadata before verifying empty memory.
            const postHydrateSession = await findSessionById(args.session_id, options.services)
            const postHydrateGuard = await assertTargetSessionAllowed(
                postHydrateSession,
                args.session_id,
                collectSubAgentSessionIds(options.services),
                options.services,
                { allowArchived: false },
            )
            if (!postHydrateGuard.ok) {
                return errorResult(postHydrateGuard.error)
            }

            const hydratedEntries = readSessionEntries(options.services.chatMessages, args.session_id)
            const hasFirstPromptMeta = Boolean(
                initialGuard.session.firstPromptAt || postHydrateGuard.session.firstPromptAt,
            )
            if (hydratedEntries.length > 0 || hasFirstPromptMeta) {
                trustedFreshSessionIds.delete(args.session_id)
            }

            // Verify cold-session hydration actually succeeded when memory still appears empty.
            if (hydratedEntries.length === 0) {
                const isTrustedFreshEmpty =
                    trustedFreshSessionIds.has(args.session_id) && !hasFirstPromptMeta
                let reliedOnTrustedFreshEmpty = false
                if (options.capabilityClient && typeof options.capabilityClient.invoke === 'function') {
                    let diskRecord: unknown
                    try {
                        diskRecord = await options.capabilityClient.invoke('session:get', [args.session_id])
                    } catch (err) {
                        const detail = err instanceof Error ? err.message : String(err)
                        return errorResult(
                            `Failed to verify persisted history for session ${args.session_id}: ${detail}`,
                        )
                    }
                    if (diskRecord === null || diskRecord === undefined) {
                        if (!isTrustedFreshEmpty) {
                            return errorResult(
                                `Failed to verify persisted history for session ${args.session_id}: persisted session record is missing.`,
                            )
                        }
                        reliedOnTrustedFreshEmpty = true
                    } else {
                        if (
                            typeof diskRecord !== 'object' ||
                            !Array.isArray((diskRecord as { entries?: unknown }).entries)
                        ) {
                            return errorResult(
                                `Failed to verify persisted history for session ${args.session_id}: malformed persisted session record.`,
                            )
                        }
                        if ((diskRecord as { entries: unknown[] }).entries.length > 0) {
                            trustedFreshSessionIds.delete(args.session_id)
                            return errorResult(
                                `Target session ${args.session_id} has persisted history on disk that failed to hydrate into memory.`,
                            )
                        }
                    }
                } else {
                    if (!isTrustedFreshEmpty) {
                        return errorResult(
                            `Failed to verify persisted history for session ${args.session_id}: session storage capability is unavailable.`,
                        )
                    }
                    reliedOnTrustedFreshEmpty = true
                }

                // Re-validate session eligibility after async storage verification (prevents TOCTOU archival/deletion races).
                const refreshedSession = await findSessionById(args.session_id, options.services)
                const finalGuard = await assertTargetSessionAllowed(
                    refreshedSession,
                    args.session_id,
                    collectSubAgentSessionIds(options.services),
                    options.services,
                    { allowArchived: false },
                )
                if (!finalGuard.ok) {
                    return errorResult(finalGuard.error)
                }
                if (
                    reliedOnTrustedFreshEmpty &&
                    (!trustedFreshSessionIds.has(args.session_id) || Boolean(finalGuard.session.firstPromptAt))
                ) {
                    trustedFreshSessionIds.delete(args.session_id)
                    return errorResult(
                        `Target session ${args.session_id} is no longer an unmodified fresh session after persisted history verification.`,
                    )
                }
            }

            const { isRunning: wasRunning } = resolveSessionRunStatus(args.session_id, options.services)
            const requestedFollowUpMode = args.follow_up_mode ?? 'queue'
            const isCompacting = Boolean(options.services.chatMessages.isCompacting?.(args.session_id))
            const downgradedFromSteer = wasRunning && requestedFollowUpMode === 'steer' && isCompacting
            const effectiveFollowUpMode: 'queue' | 'steer' = downgradedFromSteer
                ? 'queue'
                : requestedFollowUpMode

            let acceptedSessionId: string | null | undefined
            try {
                acceptedSessionId = await options.services.agentRun.send({
                    sessionId: args.session_id,
                    text: args.message,
                    followUpMode: effectiveFollowUpMode,
                    ...(args.model_id ? { modelId: modelValidation.modelId } : {}),
                    ...(args.reasoning_effort ? { reasoningEffort: modelValidation.reasoningEffort } : {}),
                    preserveTitle: true,
                    updateProjectDefaults: false,
                })
            } catch (err) {
                const detail = err instanceof Error ? err.message : String(err)
                return errorResult(`Failed to dispatch message to session ${args.session_id}: ${detail}`)
            }

            if (!acceptedSessionId) {
                return errorResult(`Failed to dispatch message to session ${args.session_id}: request was not accepted.`)
            }

            trustedFreshSessionIds.delete(args.session_id)

            const deliveryMode = !wasRunning
                ? 'started'
                : effectiveFollowUpMode === 'steer'
                  ? 'steered'
                  : 'queued'

            return jsonResult({
                ok: true,
                accepted: true,
                sessionId: acceptedSessionId,
                deliveryMode,
                deliveryModeEstimated: true,
                followUpMode: effectiveFollowUpMode,
                requestedFollowUpMode,
                ...(downgradedFromSteer ? { downgradedFromSteer: true } : {}),
                wasRunning,
                observedWasRunningBeforeSend: wasRunning,
                observedCompactingBeforeSend: isCompacting,
                isRunning: true,
                ...(modelValidation.modelId ? { modelId: modelValidation.modelId } : {}),
                ...(modelValidation.reasoningEffort ? { reasoningEffort: modelValidation.reasoningEffort } : {}),
            })
        },
    }
}
