import Database, { type Database as DatabaseType, type Statement } from 'better-sqlite3'
import * as fsSync from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import * as crypto from 'node:crypto'
import type {
  QueryMetricsOptions,
  QueryMetricsResult,
  AggregateMetrics,
  GranularBucketMetrics,
  GroupedMetricsItem,
  MetricTimeGranularity,
  SessionItem,
  SessionEntriesDelta,
  SessionRightSidebarState,
  SessionSearchResultItem,
  SessionSetSystemPromptOptions,
  SessionUnreadState,
  SubAgentItem,
  UnfinishedSessionScanResult,
  WorktreeSessionSetup,
} from '../../../../src/shared/types.js'
import {
  type SessionRow,
  applySessionSchemaAndMigrations,
  encodeUnread,
  mapSessionRow,
  parseRightSidebar,
  parseWorktreeSetup,
} from './sessionSqliteSchema.js'
import { summarizeTurn, type TurnPrefix } from './sessionTurnMetrics.js'
import { hashHistory, SessionHistoryCheckpoints } from './sessionHistoryCheckpoint.js'
import { getAppConfigDirName } from '@cpa/plugin-api'

export { parseRightSidebar, parseWorktreeSetup }

export interface SessionDatabaseOptions {
  dbPath?: string
  customDir?: string
  getHomeDir?: () => string
  configDirName?: string
  isDev?: boolean
}

const SKILL_DIR_REGEX = /(?:^|\/)([a-zA-Z0-9_-]+)\/(?:SKILL|skill)\.md$/i
const SKILLS_FILE_REGEX = /(?:^|\/)skills\/([a-zA-Z0-9_-]+)\.md$/i
const NON_ASCII_CASED_RE = /(?:(?=[^\x00-\x7f])\p{Cased}|\u0307)/u

// Reserve space for the RPC envelope and tunnel metadata below the 64 MiB limit.
const MAX_HISTORY_BYTES = 60 * 1024 * 1024

// Mirror the two client watermarks. Unknown kinds affect the entry clock only.
function recordActivity(clocks: { latestEntryTimestamp: number; latestActivityTimestamp: number }, entry: any): boolean {
  if (typeof entry?.id !== 'string') return false
  const { kind, createdAt, completedAt } = entry
  const timestamp = Math.max(typeof createdAt === 'number' ? createdAt : 0, typeof completedAt === 'number' ? completedAt : 0)
  clocks.latestEntryTimestamp = Math.max(clocks.latestEntryTimestamp, timestamp)
  if (kind !== 'assistant' && kind !== 'user' && kind !== 'toolResult' && kind !== 'compaction') return false
  if (kind !== 'compaction') clocks.latestActivityTimestamp = Math.max(clocks.latestActivityTimestamp, timestamp)
  return true
}

export interface SessionFilePayload {
  id: string
  version?: number
  entries: any[]
  expectedEntriesRevision?: string
  removedEntryIds?: string[]
  subAgents?: any[]
  projectId?: string | null
  scheduleId?: string | null
  botId?: string | null
  parentSessionId?: string | null
  isSubagent?: boolean | number
  title?: string
  branch?: string | null
  pinned?: boolean | number
  unread?: SessionUnreadState | number
  archivedAt?: number | null
  rightSidebar?: SessionRightSidebarState | null
  firstPromptAt?: number | null
  workLocation?: 'local' | 'worktree'
  worktreePath?: string
  environmentId?: string | null
  worktreeSetup?: WorktreeSessionSetup | null
  pinnedSummaryVisible?: boolean | number | null
  systemPrompt?: string
  createdAt?: number
  updatedAt?: number
  speed?: string
  reasoningEffort?: string
  modelId?: string
  model?: string
}

// Read-only presentation data. Keep turn boundaries and tool identities, never the
// model's replay payload, thinking signatures or the bodies of tool results.
function botChatEntry(entry: any) {
    const { id, kind, createdAt, visibility, pausedMs } = entry
    const base = { id, kind, createdAt, visibility, pausedMs }
    if (kind === 'user') {
        const { content, pendingStatus, skillReferences } = entry
        if (visibility === 'internal') {
            // A preparation notice is not a new wakeup boundary in the Bot projection.
            const block = Array.isArray(content) && content.length === 1 ? content[0] : undefined
            const notice = block?.type === 'text' && typeof block.text === 'string' && block.text.trimStart().startsWith('[System notice] ')
            return { ...base, pendingStatus, content: notice ? [{ type: 'text', text: '[System notice] ' }] : [] }
        }
        return { ...base, content, pendingStatus, skillReferences }
    }
    if (kind === 'toolResult') {
        const { toolCallId, toolName, isError } = entry
        // Legacy results can omit toolName; only their matching assistant has it.
        const displayMetadata = !toolName || toolName === 'bot_notify_user' || toolName === 'ask'
            ? botDisplayFields(entry.displayMetadata) : undefined
        return { ...base, toolCallId, toolName, isError, displayMetadata }
    }
    if (kind !== 'assistant') return base
    const { status, stopReason, errorMessage, interrupted, completedAt } = entry
    const content = (Array.isArray(entry.content) ? entry.content : []).map((block: any) => {
        const type = block?.type
        if (type === 'text' && visibility !== 'internal') return { type, text: block.text }
        if (type === 'toolCall') {
            const { id, name } = block
            const args = name === 'bot_notify_user' || name === 'ask' ? botDisplayFields(block.arguments) : undefined
            return { type, id, name, arguments: args }
        }
        // Non-text blocks still delimit paragraphs in the chat projection.
        return { type }
    })
    const usage = entry.usage && { totalTokens: entry.usage.totalTokens }
    return { ...base, content, status, stopReason, errorMessage, interrupted, completedAt, usage }
}

function botDisplayFields(value: any) {
    if (!value || typeof value !== 'object') return undefined
    const { message, question, prompt, query, text } = value
    return { message, question, prompt, query, text }
}

function isPendingPrompt(entry: any): boolean {
    return entry?.kind === 'user' && (entry.pendingStatus === 'queue' || entry.pendingStatus === 'steer')
}

interface StoredEntry {
  id: string
  kind: string
  entry_index: number
  payload_json: string
}

type MetricTable = 'conversation_turns' | 'skill_invocations' | 'isolated_model_invocations'
type MetricRow = Record<string, string | number | null>

function entriesRevision(payloads: string[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(payloads)).digest('hex')
}

function hasNonAsciiCasedChars(text: string): number {
  return /[^\x00-\x7f]/.test(text) && NON_ASCII_CASED_RE.test(text) ? 1 : 0
}

function foldSearchText(text: string): string {
    return text.toLowerCase().replace(/ς/g, 'σ').replace(/ß/g, 'ss')
}

function caseInsensitiveIndexOf(
    haystack: string,
    needle: string,
): { index: number; matchLength: number } | null {
    if (!needle) return null
    const lowerText = haystack.toLowerCase()
    const lowerQuery = needle.toLowerCase()

    // Lowercasing and sigma folding preserve offsets unless a character expands or loses its dot.
    if (lowerText.length === haystack.length && lowerQuery.length === needle.length &&
        !/[ß\u0307]/.test(lowerText) && !/[ß\u0307]/.test(lowerQuery)) {
        const index = lowerText.replace(/ς/g, 'σ').indexOf(lowerQuery.replace(/ς/g, 'σ'))
        return index === -1 ? null : { index, matchLength: needle.length }
    }

    const foldedQuery = foldSearchText(needle)
    // Preserve explicit dotted queries while also accepting dotless queries for dotted I.
    const preserveDots = foldedQuery.includes('\u0307')
    let foldedText = ''
    const starts: number[] = []
    const ends: number[] = []
    let offset = 0
    for (const ch of haystack) {
        const folded = preserveDots
            ? foldSearchText(ch)
            : foldSearchText(ch).replace(/\u0307/g, '')
        foldedText += folded
        for (let i = 0; i < folded.length; i++) {
            starts.push(offset)
            ends.push(offset + ch.length)
        }
        offset += ch.length
    }

    const matchIndex = foldedText.indexOf(foldedQuery)
    if (matchIndex === -1) return null
    const index = starts[matchIndex]!
    return { index, matchLength: ends[matchIndex + foldedQuery.length - 1]! - index }
}

export class SessionDatabaseService {
  private db: DatabaseType | null = null
  private dbPath: string
  private readonly customDir?: string
  private readonly getHomeDir: () => string
  private statementCache = new Map<string, Statement>()
  private historyCheckpoints!: SessionHistoryCheckpoints
  private searchIndexBackfillTimer: ReturnType<typeof setTimeout> | null = null

  private getStatement(sql: string): Statement {
    let stmt = this.statementCache.get(sql)
    if (!stmt) {
      stmt = this.getDb().prepare(sql)
      this.statementCache.set(sql, stmt)
    }
    return stmt
  }

  constructor(optionsOrDir?: string | SessionDatabaseOptions) {
    const options: SessionDatabaseOptions =
      typeof optionsOrDir === 'string'
        ? (optionsOrDir === ':memory:' || optionsOrDir.endsWith('.db')
            ? { dbPath: optionsOrDir }
            : { customDir: optionsOrDir })
        : optionsOrDir ?? {}

    this.getHomeDir = options.getHomeDir ?? (() => os.homedir())
    this.customDir = options.customDir

    if (options.dbPath) {
      this.dbPath = options.dbPath
    } else if (options.customDir) {
      this.dbPath = path.join(options.customDir, 'data.db')
    } else {
      const homeDir = this.getHomeDir()
      const configDirName = options.configDirName || getAppConfigDirName(options.isDev)
      this.dbPath = path.join(homeDir, configDirName, 'sessions', 'data.db')
    }

    this.initDatabase()
  }

  getDbPath(): string {
    return this.dbPath
  }

  getDb(): DatabaseType {
    if (!this.db || !this.db.open) {
      this.initDatabase()
    }
    return this.db!
  }

  getRawDatabase(): DatabaseType {
    return this.getDb()
  }

  private initDatabase(): void {
    if (this.db && this.db.open) {
      return
    }

    this.statementCache.clear()

    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath)
      fsSync.mkdirSync(dir, { recursive: true })
    }

    this.db = new Database(this.dbPath)
    this.db.function('cpa_icontains', (haystack: unknown, needle: unknown) => {
      if (typeof haystack !== 'string' || typeof needle !== 'string') return 0
      return caseInsensitiveIndexOf(haystack, needle) ? 1 : 0
    })
    this.db.function('cpa_has_non_ascii_cased', (text: unknown) => {
      return typeof text === 'string' ? hasNonAsciiCasedChars(text) : 0
    })

    // SQLite Configurations
    try {
      this.db.pragma('journal_mode = WAL')
    } catch {
      // Memory or special filesystems may ignore WAL
    }
    this.db.pragma('busy_timeout = 5000')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('synchronous = NORMAL')

    // Create Tables and Indexes
    this.createTables()
    this.historyCheckpoints = new SessionHistoryCheckpoints(this.db)
    this.scheduleSearchIndexBackfill()
  }

  private createTables(): void {
    if (!this.db) return
    applySessionSchemaAndMigrations(this.db)
  }

  async get(
    sessionId: string,
  ): Promise<{
    id: string
    version: number
    entriesRevision: string
    entries: any[]
    subAgents?: any[]
    botId?: string
    modelId?: string
    reasoningEffort?: string
    speed?: 'standard' | 'fast' | 'max'
    workLocation?: 'local' | 'worktree'
    worktreePath?: string
    environmentId?: string | null
    worktreeSetup?: WorktreeSessionSetup
    systemPrompt?: string
  } | null> {
    if (!sessionId || typeof sessionId !== 'string') return null
    const db = this.getDb()

    const sessionRow = this.getStatement(
        'SELECT id, schedule_id, bot_id, model_id, reasoning_effort, speed, work_location, worktree_path, environment_id, worktree_setup_json, system_prompt, pending_system_prompt_from FROM sessions WHERE id = ?',
      ).get(sessionId) as
      | {
          id: string
          schedule_id?: string | null
          bot_id?: string | null
          model_id?: string | null
          reasoning_effort?: string | null
          speed?: string | null
          work_location?: string | null
          worktree_path?: string | null
          environment_id?: string | null
          worktree_setup_json?: string | null
          system_prompt?: string | null
          pending_system_prompt_from?: string | null
        }
      | undefined

    if (!sessionRow) {
      return null
    }

    const entryRows = this.getStatement(
        'SELECT payload_json FROM session_entries WHERE session_id = ? ORDER BY entry_index ASC',
      ).all(sessionId) as Array<{ payload_json: string }>

    const entries: any[] = []
    for (const row of entryRows) {
      try {
        entries.push(JSON.parse(row.payload_json))
      } catch {
        // Ignore corrupt JSON payload
      }
    }

    const subAgents = this.getSubAgents(sessionId)

    const workLocation =
      sessionRow.work_location === 'worktree'
        ? 'worktree'
        : sessionRow.work_location === 'local'
          ? 'local'
          : undefined
    const worktreeSetup = parseWorktreeSetup(sessionRow.worktree_setup_json)

    return {
      id: sessionId,
      version: 2,
      entriesRevision: entriesRevision(entryRows.map((row) => row.payload_json)),
      entries,
      ...(subAgents.length > 0 ? { subAgents } : {}),
      ...(sessionRow.schedule_id ? { scheduleId: sessionRow.schedule_id } : {}),
      ...(sessionRow.bot_id ? { botId: sessionRow.bot_id } : {}),
      ...(sessionRow.model_id ? { modelId: sessionRow.model_id } : {}),
      ...(sessionRow.reasoning_effort
        ? { reasoningEffort: sessionRow.reasoning_effort }
        : {}),
      ...(sessionRow.speed === 'standard' ||
      sessionRow.speed === 'fast' ||
      sessionRow.speed === 'max'
        ? { speed: sessionRow.speed }
        : {}),
      ...(workLocation ? { workLocation } : {}),
      ...(sessionRow.worktree_path ? { worktreePath: sessionRow.worktree_path } : {}),
      ...(sessionRow.environment_id !== undefined && sessionRow.environment_id !== null
        ? { environmentId: sessionRow.environment_id }
        : {}),
      ...(worktreeSetup ? { worktreeSetup } : {}),
      ...(sessionRow.pending_system_prompt_from ? { pendingSystemPromptFrom: sessionRow.pending_system_prompt_from } : {}),
      ...(typeof sessionRow.system_prompt === 'string' && sessionRow.system_prompt.length > 0
        ? { systemPrompt: sessionRow.system_prompt }
        : {}),
    }
  }

  // Keep the full history out of background unread/run reconciliation. Timestamps
  // can be out of order, and a trailing compaction must not expose an older reply.
  getActivity(sessionId: string) {
    return this.getDb().transaction(() => this.readActivity(sessionId))()
  }

  private readActivity(sessionId: string) {
    const checkpoint = this.historyCheckpoints.get(sessionId)
    const clocks = { latestEntryTimestamp: 0, latestActivityTimestamp: 0, ...checkpoint?.activityBeforeTail }
    const rows = this.getStatement(
      'SELECT entry_index, payload_json FROM session_entries WHERE session_id = ? ORDER BY entry_index DESC',
    ).iterate(sessionId) as IterableIterator<StoredEntry>
    let last
    for (const { entry_index, payload_json } of rows) {
      let entry
      try {
        entry = JSON.parse(payload_json)
      } catch {
        continue
      }
      if (recordActivity(clocks, entry) && !last) {
        const { id, kind, createdAt, completedAt, status, stopReason, interrupted, errorMessage } = entry
        // Preserve short interruption messages; other errors only need a nonempty marker.
        const message = typeof errorMessage === 'string' ? errorMessage : undefined
        last = { id, kind, createdAt, completedAt, status, stopReason, interrupted,
          errorMessage: message && message.length > 256 ? 'error' : message }
      }
      if (last && checkpoint && entry_index <= checkpoint.tailStart) break
    }
    if (last && Buffer.byteLength(JSON.stringify(last)) > MAX_HISTORY_BYTES) throw new Error('SESSION_HISTORY_TOO_LARGE')
    return { id: sessionId, entries: last ? [last] : [], ...clocks }
  }

  // Read one indexed page, newest first. Only Bot presentation is lossy; raw
  // history (including forks) and ordinary chats retain every entry field.
  getHistoryPage(sessionId: string, mode: 'bot' | 'chat' | 'raw', beforeIndex?: number) {
    // Capture rows and their prefix token from one SQLite snapshot, even with other connections.
    return this.getDb().transaction(() => this.readHistoryPage(sessionId, mode, beforeIndex))()
  }

  private readHistoryPage(sessionId: string, mode: 'bot' | 'chat' | 'raw', beforeIndex?: number) {
    const budget = mode === 'bot' ? 1024 * 1024 : 2 * 1024 * 1024
    const rows = this.getStatement(
      'SELECT entry_index, payload_json FROM session_entries WHERE session_id = ? AND entry_index < ? ORDER BY entry_index DESC',
    ).iterate(sessionId, beforeIndex ?? Number.MAX_SAFE_INTEGER) as IterableIterator<StoredEntry>
    const entries = []
    let bytes = 0
    let scanned = 0
    let nextBeforeIndex: number | undefined
    for (const row of rows) {
      const storedBytes = Buffer.byteLength(row.payload_json)
      let entry
      let size = storedBytes + 1
      if (mode === 'bot') {
        try {
          entry = botChatEntry(JSON.parse(row.payload_json))
        } catch {
          continue // Preserve the legacy projection's corrupt-row behavior.
        }
        size = Buffer.byteLength(JSON.stringify(entry)) + 1
      }
      if (entries.length && (entries.length >= 1000 || bytes + size > budget || scanned >= 16 * 1024 * 1024)) {
        nextBeforeIndex = row.entry_index + 1
        break
      }
      // A photo may exceed the soft page budget. Never put a single unsendable
      // item on the wire or let the cursor silently skip it.
      if (size > MAX_HISTORY_BYTES) throw new Error('SESSION_HISTORY_TOO_LARGE')
      if (mode !== 'bot') {
        try {
          entry = JSON.parse(row.payload_json)
        } catch {
          throw new Error('SESSION_HISTORY_INVALID')
        }
      }
      entries.push(entry)
      bytes += size
      scanned += storedBytes
    }
    const historyVersion = this.historyCheckpoints.pageVersion(sessionId, nextBeforeIndex !== undefined)
    return {
      id: sessionId,
      historyVersion: historyVersion ?? '0',
      entries: entries.reverse(),
      nextBeforeIndex,
      ...(beforeIndex === undefined && mode !== 'raw' ? { subAgents: this.getSubAgents(sessionId, true, bytes) } : {}),
    }
  }

  getSubAgents(sessionId: string, compact = false, pageBytes = 0) {
    const subAgentRows = this.getStatement(
        `SELECT id, session_id, parent_session_id, parent_tool_call_id, name, model_id, reasoning_effort, speed, status, color, icon,
                ${compact ? '' : 'last_message, role_prompt,'}
                error_message, role_id, role_name, depth, parent_agent_id, execution_mode, trigger_origin, start_hook_state,
                completed_at, paused_ms, cleared_at, created_at, updated_at
           FROM subagents WHERE parent_session_id = ? ORDER BY created_at ASC`,
      ).all(sessionId) as Array<{
        id: string
        session_id: string
        parent_session_id: string
        parent_tool_call_id: string | null
        name: string
        model_id: string | null
        reasoning_effort: string | null
        speed: string | null
        status: string
        color: string | null
        icon: string | null
        last_message?: string | null
        error_message: string | null
        role_id: string | null
        role_name: string | null
        role_prompt?: string | null
        depth: number | null
        parent_agent_id: string | null
        execution_mode: string | null
        trigger_origin: string | null
        start_hook_state: string | null
        completed_at: number | null
        paused_ms: number | null
        cleared_at: number | null
        created_at: number
        updated_at: number
      }>

    const agents = subAgentRows.map((row) => ({
      id: row.id,
      name: row.name,
      color: row.color ?? undefined,
      icon: row.icon ?? undefined,
      parentSessionId: row.parent_session_id,
      sessionId: row.session_id,
      modelId: row.model_id ?? undefined,
      ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
      ...(row.speed ? { speed: row.speed } : {}),
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(typeof row.completed_at === 'number' ? { completedAt: row.completed_at } : {}),
      ...(typeof row.paused_ms === 'number' && row.paused_ms > 0 ? { pausedMs: row.paused_ms } : {}),
      ...(typeof row.cleared_at === 'number' &&
      row.status !== 'running' &&
      row.status !== 'queued'
        ? { clearedAt: row.cleared_at }
        : {}),
      ...(row.parent_tool_call_id ? { parentToolCallId: row.parent_tool_call_id } : {}),
      ...(row.last_message ? { lastMessage: row.last_message } : {}),
      ...(row.error_message ? { errorMessage: row.error_message } : {}),
      ...(row.role_id ? { roleId: row.role_id } : {}),
      ...(row.role_name ? { roleName: row.role_name } : {}),
      ...(row.role_prompt ? { rolePrompt: row.role_prompt } : {}),
      ...(typeof row.depth === 'number' ? { depth: row.depth } : {}),
      ...(row.parent_agent_id ? { parentAgentId: row.parent_agent_id } : {}),
      ...(row.execution_mode === 'async' || row.execution_mode === 'sync'
        ? { executionMode: row.execution_mode }
        : {}),
      ...(row.trigger_origin === 'user' || row.trigger_origin === 'internal'
        ? { triggerOrigin: row.trigger_origin }
        : {}),
      ...(row.start_hook_state === 'pending' ||
      row.start_hook_state === 'accepted' ||
      row.start_hook_state === 'rejected'
        ? { startHookState: row.start_hook_state }
        : {}),
    }))
    if (compact && agents.length && pageBytes + Buffer.byteLength(JSON.stringify(agents)) > MAX_HISTORY_BYTES) {
      throw new Error('SESSION_HISTORY_TOO_LARGE')
    }
    return agents
  }

  async set(sessionId: string, data: unknown): Promise<string> {
    return this.save(sessionId, data)
  }

  async setDelta(sessionId: string, data: unknown): Promise<string> {
    return this.save(sessionId, data, true)
  }

  private validateDelta(sessionId: string, data: unknown, existing: StoredEntry[], start: number) {
    const delta = data as SessionEntriesDelta & { id?: string; removedEntryIds?: unknown }
    if (!delta || (delta.id !== undefined && delta.id !== sessionId) || !Array.isArray(delta.entries) ||
        typeof delta.expectedEntriesRevision !== 'string' || delta.baseLength !== start + existing.length ||
        !Number.isSafeInteger(delta.entryOffset) || delta.entryOffset <= 0 || delta.entryOffset > delta.baseLength ||
        delta.entries.length + delta.entryOffset < delta.baseLength ||
        (delta.removedEntryIds !== undefined && (!Array.isArray(delta.removedEntryIds) || delta.removedEntryIds.length))) {
        throw new Error('SESSION_HISTORY_CONFLICT: Invalid history delta')
    }
    // Only the persisted suffix can authorize edits before the last position.
    let firstPending = existing.length
    while (firstPending > 0) {
        const row = existing[firstPending - 1]
        if (row.kind !== 'user' || !isPendingPrompt(JSON.parse(row.payload_json))) break
        firstPending--
    }
    const tailStart = Math.max(0, firstPending - 1)
    const offset = delta.entryOffset - start
    if (offset < tailStart) throw new Error('SESSION_HISTORY_CONFLICT: Invalid history delta range')
    const ids = new Set<string>()
    let priorIndex = offset
    for (const entry of delta.entries) {
        const id = entry?.id
        if (typeof id !== 'string' || !id || ids.has(id) || entry.sessionId !== sessionId || 'type' in entry ||
            !['user', 'assistant', 'toolResult', 'compaction'].includes(entry.kind)) {
            throw new Error('SESSION_HISTORY_CONFLICT: Invalid history delta identity')
        }
        const previous = existing[priorIndex]
        if (previous?.id === id) {
            if (previous.kind !== entry.kind || (priorIndex < firstPending && isPendingPrompt(entry))) {
                throw new Error('SESSION_HISTORY_CONFLICT: Invalid history delta replacement')
            }
            if (priorIndex < firstPending && firstPending < existing.length &&
                (previous.kind !== 'assistant' || JSON.parse(previous.payload_json).status !== 'streaming')) {
                throw new Error('SESSION_HISTORY_CONFLICT: Not a streaming answer')
            }
            priorIndex++
        } else if (priorIndex < firstPending || this.getStatement('SELECT 1 FROM session_entries WHERE id = ?').get(id)) {
            throw new Error('SESSION_HISTORY_CONFLICT: Invalid history delta insertion')
        }
        ids.add(id)
    }
    if (priorIndex !== existing.length) throw new Error('SESSION_HISTORY_CONFLICT: Missing history delta entries')
    return { offset, tailStart }
  }

  private save(sessionId: string, data: unknown, delta = false): string {
    if (!sessionId || typeof sessionId !== 'string') throw new Error('Invalid session ID')
    const db = this.getDb()

    let entries: any[] = []
    let subAgents: any[] | undefined = undefined
    let projectId: string | null = null
    let scheduleId: string | null = null
    let botId: string | null = null
    let parentSessionId: string | null = null
    let isSubagent: number | null = null
    let explicitTitle: string | null = null
    let branch: string | null = null
    let pinned: number | null = null
    let unread: number | null = null
    let archivedAt: number | null = null
    let rightSidebarJson: string | null = null
    let firstPromptAt: number | null = null
    const now = Date.now()
    let createdAt: number | null = null
    let updatedAt: number | null = null
    let speed: string | null = null
    let reasoningEffort: string | null = null
    let modelId: string | null = null
    let workLocation: string | null = null
    let worktreePath: string | null = null
    let environmentId: string | null = null
    let worktreeSetupJson: string | null = null
    let pinnedSummaryVisible: number | null = null
    let systemPrompt: string | null = null
    let pendingSystemPromptFrom: string | null = null

    if (Array.isArray(data)) {
      entries = data
    } else if (data && typeof data === 'object') {
      const record = data as Record<string, any>
      if (Array.isArray(record.entries)) {
        entries = record.entries
      }
      if (Array.isArray(record.subAgents)) {
        subAgents = record.subAgents
      }
      if (typeof record.projectId === 'string') {
        projectId = record.projectId
      }
      if (typeof record.scheduleId === 'string') {
        scheduleId = record.scheduleId
      } else if (typeof record.schedule_id === 'string') {
        scheduleId = record.schedule_id
      }
      if (typeof record.botId === 'string') {
        botId = record.botId
      } else if (typeof record.bot_id === 'string') {
        botId = record.bot_id
      }
      if (typeof record.parentSessionId === 'string') {
        parentSessionId = record.parentSessionId
      }
      if (typeof record.isSubagent === 'boolean') {
        isSubagent = record.isSubagent ? 1 : 0
      } else if (typeof record.isSubagent === 'number') {
        isSubagent = record.isSubagent ? 1 : 0
      }
      if (typeof record.title === 'string' && record.title.trim()) {
        explicitTitle = record.title.trim()
      }
      if (typeof record.branch === 'string') {
        branch = record.branch
      }
      if (typeof record.pinned === 'boolean') {
        pinned = record.pinned ? 1 : 0
      } else if (typeof record.pinned === 'number') {
        pinned = record.pinned ? 1 : 0
      }
      if (record.unread !== undefined) {
        unread = encodeUnread(record.unread)
      }
      if (typeof record.archivedAt === 'number') {
        archivedAt = record.archivedAt
      }
      if (record.rightSidebar && typeof record.rightSidebar === 'object') {
        rightSidebarJson = JSON.stringify(record.rightSidebar)
      } else if (typeof record.right_sidebar_json === 'string') {
        rightSidebarJson = record.right_sidebar_json
      }
      if (typeof record.firstPromptAt === 'number' && record.firstPromptAt > 0) {
        firstPromptAt = record.firstPromptAt
      }
      if (typeof record.workLocation === 'string') {
        workLocation = record.workLocation
      } else if (typeof record.work_location === 'string') {
        workLocation = record.work_location
      }
      if (typeof record.worktreePath === 'string') {
        worktreePath = record.worktreePath
      } else if (typeof record.worktree_path === 'string') {
        worktreePath = record.worktree_path
      }
      if (typeof record.environmentId === 'string') {
        environmentId = record.environmentId
      } else if (typeof record.environment_id === 'string') {
        environmentId = record.environment_id
      }
      if (record.worktreeSetup && typeof record.worktreeSetup === 'object') {
        worktreeSetupJson = JSON.stringify(record.worktreeSetup)
      } else if (typeof record.worktree_setup_json === 'string') {
        worktreeSetupJson = record.worktree_setup_json
      }
      let pinnedSummaryVisible: number | null = null
      if (typeof record.pinnedSummaryVisible === 'boolean') {
        pinnedSummaryVisible = record.pinnedSummaryVisible ? 1 : 0
      } else if (typeof record.pinnedSummaryVisible === 'number') {
        pinnedSummaryVisible = record.pinnedSummaryVisible ? 1 : 0
      } else if (typeof record.pinned_summary_visible === 'number') {
        pinnedSummaryVisible = record.pinned_summary_visible ? 1 : 0
      }
      if (typeof record.createdAt === 'number') {
        createdAt = record.createdAt
      }
      if (typeof record.updatedAt === 'number') {
        updatedAt = record.updatedAt
      }
      if (typeof record.speed === 'string') {
        speed = record.speed
      }
      if (typeof record.reasoningEffort === 'string') {
        reasoningEffort = record.reasoningEffort
      }
      if (typeof record.modelId === 'string') {
        modelId = record.modelId
      } else if (typeof record.model === 'string') {
        modelId = record.model
      }
      if (typeof record.pendingSystemPromptFrom === 'string' && record.pendingSystemPromptFrom) {
        pendingSystemPromptFrom = record.pendingSystemPromptFrom
      }
      if (typeof record.systemPrompt === 'string' && record.systemPrompt.length > 0) {
        systemPrompt = record.systemPrompt
      }
    }

    const initialTitle =
      explicitTitle ||
      this.extractTitleFromEntries(entries) ||
      (isSubagent === 1 ? 'Subagent' : 'New Session')

    const upsertSessionStmt = this.getStatement(`
      INSERT INTO sessions (
        id, project_id, schedule_id, bot_id, parent_session_id, is_subagent, title, branch, pinned, unread, archived_at, right_sidebar_json, first_prompt_at, model_id, reasoning_effort, speed, work_location, worktree_path, environment_id, worktree_setup_json, pinned_summary_visible, system_prompt, pending_system_prompt_from, created_at, updated_at
      ) VALUES (
        @id,
        @project_id,
        @schedule_id,
        @bot_id,
        @parent_session_id,
        COALESCE(@is_subagent, 0),
        COALESCE(@initial_title, CASE WHEN @is_subagent = 1 THEN 'Subagent' ELSE 'New Session' END),
        @branch,
        COALESCE(@pinned, 0),
        COALESCE(@unread, 0),
        @archived_at,
        @right_sidebar_json,
        @first_prompt_at,
        @model_id,
        @reasoning_effort,
        @speed,
        @work_location,
        @worktree_path,
        @environment_id,
        @worktree_setup_json,
        @pinned_summary_visible,
        @system_prompt,
        @pending_system_prompt_from,
        COALESCE(@created_at, @now),
        COALESCE(@updated_at, @now)
      ) ON CONFLICT(id) DO UPDATE SET
        project_id = CASE WHEN @project_id IS NOT NULL THEN @project_id ELSE sessions.project_id END,
        schedule_id = CASE WHEN @schedule_id IS NOT NULL THEN @schedule_id ELSE sessions.schedule_id END,
        bot_id = CASE WHEN @bot_id IS NOT NULL THEN @bot_id ELSE sessions.bot_id END,
        parent_session_id = CASE WHEN @parent_session_id IS NOT NULL THEN @parent_session_id ELSE sessions.parent_session_id END,
        is_subagent = CASE WHEN @is_subagent IS NOT NULL THEN @is_subagent ELSE sessions.is_subagent END,
        title = CASE WHEN @explicit_title IS NOT NULL AND @explicit_title != '' THEN @explicit_title ELSE sessions.title END,
        branch = CASE WHEN @branch IS NOT NULL THEN @branch ELSE sessions.branch END,
        pinned = CASE WHEN @pinned IS NOT NULL THEN @pinned ELSE sessions.pinned END,
        -- Content saves must not overwrite read state managed by setMeta.
        unread = sessions.unread,
        archived_at = CASE WHEN @archived_at IS NOT NULL THEN @archived_at ELSE sessions.archived_at END,
        right_sidebar_json = CASE WHEN @right_sidebar_json IS NOT NULL THEN @right_sidebar_json ELSE sessions.right_sidebar_json END,
        first_prompt_at = CASE WHEN @first_prompt_at IS NOT NULL THEN @first_prompt_at ELSE sessions.first_prompt_at END,
        model_id = CASE WHEN @model_id IS NOT NULL THEN @model_id ELSE sessions.model_id END,
        reasoning_effort = CASE WHEN @reasoning_effort IS NOT NULL THEN @reasoning_effort ELSE sessions.reasoning_effort END,
        speed = CASE WHEN @speed IS NOT NULL THEN @speed ELSE sessions.speed END,
        work_location = CASE WHEN @work_location IS NOT NULL THEN @work_location ELSE sessions.work_location END,
        worktree_path = CASE WHEN @worktree_path IS NOT NULL THEN @worktree_path ELSE sessions.worktree_path END,
        environment_id = CASE WHEN @environment_id IS NOT NULL THEN @environment_id ELSE sessions.environment_id END,
        worktree_setup_json = CASE WHEN @worktree_setup_json IS NOT NULL THEN @worktree_setup_json ELSE sessions.worktree_setup_json END,
        pinned_summary_visible = CASE WHEN @pinned_summary_visible IS NOT NULL THEN @pinned_summary_visible ELSE sessions.pinned_summary_visible END,
        system_prompt = COALESCE(NULLIF(sessions.system_prompt, ''), @system_prompt),
        updated_at = COALESCE(@updated_at, @now)
    `)

    const getSessionMetaStmt = this.getStatement(`
      SELECT project_id, parent_session_id, is_subagent FROM sessions WHERE id = ?
    `)

    const deleteEntryStmt = this.getStatement('DELETE FROM session_entries WHERE session_id = ? AND id = ?')
    const moveEntryStmt = this.getStatement('UPDATE session_entries SET entry_index = ? WHERE id = ?')

    const insertEntryStmt = this.getStatement(`
      INSERT INTO session_entries (
        id, session_id, kind, version, created_at, entry_index, payload_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?
      ) ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        kind = excluded.kind,
        version = excluded.version,
        created_at = excluded.created_at,
        entry_index = excluded.entry_index,
        payload_json = excluded.payload_json
    `)

    const upsertSubAgentStmt = this.getStatement(`
      INSERT INTO subagents (
        id, session_id, parent_session_id, parent_tool_call_id, name, model_id, reasoning_effort, speed, status, color, icon, last_message, error_message, role_id, role_name, role_prompt, depth, parent_agent_id, execution_mode, trigger_origin, start_hook_state, completed_at, paused_ms, cleared_at, created_at, updated_at
      ) VALUES (
        @id, @session_id, @parent_session_id, @parent_tool_call_id, @name, @model_id, @reasoning_effort, @speed, @status, @color, @icon, @last_message, @error_message, @role_id, @role_name, @role_prompt, @depth, @parent_agent_id, @execution_mode, @trigger_origin, @start_hook_state, @completed_at, @paused_ms, @cleared_at, @created_at, @updated_at
      ) ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        parent_session_id = excluded.parent_session_id,
        parent_tool_call_id = excluded.parent_tool_call_id,
        name = excluded.name,
        model_id = excluded.model_id,
        reasoning_effort = excluded.reasoning_effort,
        speed = COALESCE(excluded.speed, subagents.speed),
        status = excluded.status,
        color = excluded.color,
        icon = excluded.icon,
        last_message = excluded.last_message,
        error_message = excluded.error_message,
        role_id = excluded.role_id,
        role_name = excluded.role_name,
        role_prompt = excluded.role_prompt,
        depth = excluded.depth,
        parent_agent_id = excluded.parent_agent_id,
        execution_mode = COALESCE(excluded.execution_mode, subagents.execution_mode),
        trigger_origin = COALESCE(excluded.trigger_origin, subagents.trigger_origin),
        start_hook_state = COALESCE(excluded.start_hook_state, subagents.start_hook_state),
        completed_at = excluded.completed_at,
        paused_ms = excluded.paused_ms,
        cleared_at = CASE
          WHEN excluded.status IN ('running', 'queued') THEN NULL
          ELSE COALESCE(excluded.cleared_at, subagents.cleared_at)
        END,
        updated_at = excluded.updated_at
    `)

    const upsertChildSessionStmt = this.getStatement(`
      INSERT INTO sessions (
        id, project_id, parent_session_id, is_subagent, title, created_at, updated_at
      ) VALUES (
        @id, @project_id, @parent_session_id, 1, COALESCE(@title, 'Subagent'), @created_at, @updated_at
      ) ON CONFLICT(id) DO UPDATE SET
        project_id = COALESCE(@project_id, sessions.project_id),
        parent_session_id = excluded.parent_session_id,
        is_subagent = 1,
        updated_at = excluded.updated_at
    `)

    const updateChildTurnsStmt = this.getStatement(`
      UPDATE conversation_turns
      SET is_subagent = 1, parent_session_id = @parentId, project_id = COALESCE(@projectId, project_id)
      WHERE session_id = @childSessionId
        AND (is_subagent IS NOT 1 OR parent_session_id IS NOT @parentId
          OR project_id IS NOT COALESCE(@projectId, project_id))
    `)

    const updateChildSkillsStmt = this.getStatement(`
      UPDATE skill_invocations
      SET project_id = COALESCE(@projectId, project_id)
      WHERE session_id = @childSessionId AND project_id IS NOT COALESCE(@projectId, project_id)
    `)

    const updateChildIsolatedUsageStmt = this.getStatement(`
      UPDATE isolated_model_invocations
      SET parent_session_id = @parentId, is_subagent = 1,
          project_id = COALESCE(@projectId, project_id)
      WHERE session_id = @childSessionId
        AND (is_subagent IS NOT 1 OR parent_session_id IS NOT @parentId
          OR project_id IS NOT COALESCE(@projectId, project_id))
    `)

    const suffixPayloads = entries.map((entry) => JSON.stringify(entry))
    const guard = data && !Array.isArray(data) && typeof data === 'object'
      ? data as { expectedEntriesRevision?: string; removedEntryIds?: string[] }
      : {}
    const saveTransaction = db.transaction(() => {
      this.assertSessionWritable(sessionId, parentSessionId)
      const historyVersion = this.historyCheckpoints.pageVersion(sessionId)
      let invalidatesPages = false
      const dimensions = JSON.stringify([projectId, parentSessionId, isSubagent, modelId, reasoningEffort, speed])
      const checkpoint = delta ? this.historyCheckpoints.get(sessionId, dimensions) : undefined
      const start = checkpoint?.tailStart ?? 0
      const existing = (checkpoint
        ? this.getStatement('SELECT id, kind, entry_index, payload_json FROM session_entries WHERE session_id = ? AND entry_index >= ? ORDER BY entry_index ASC').all(sessionId, start)
        : this.getStatement('SELECT id, kind, entry_index, payload_json FROM session_entries WHERE session_id = ? ORDER BY entry_index ASC').all(sessionId)
      ) as StoredEntry[]
      const range = delta ? this.validateDelta(sessionId, data, existing, start) : undefined
      const entryOffset = range?.offset ?? 0
      const digestStart = checkpoint ? 0 : range?.tailStart ?? 0
      const baseDigest = delta ? checkpoint ?? hashHistory(existing.map((row) => row.payload_json), digestStart) : undefined
      const prefix = existing.slice(0, entryOffset)
      if (entryOffset) {
        entries = [...prefix.map((row) => {
            const entry = JSON.parse(row.payload_json)
            if (entry?.id !== row.id) throw new Error('SESSION_HISTORY_CONFLICT: Invalid stored prefix')
            return entry
        }), ...entries]
      }
      const incomingPayloads = entryOffset ? [...prefix.map((row) => row.payload_json), ...suffixPayloads] : suffixPayloads
      const entryIds = entries.map((entry, index): string => {
        const id = entry?.id
        if (id != null && typeof id !== 'string') {
          throw new Error('Invalid session entry ID: expected a string')
        }
        return id || `${sessionId}-entry-${index}-${now}-${Math.random().toString(36).slice(2, 6)}`
      })
      const lastIndexById = new Map(entryIds.map((id, index) => [id, index]))
      const hasDuplicateEntryIds = lastIndexById.size < entryIds.length
      const isLastOccurrence = (index: number) => lastIndexById.get(entryIds[index]) === index
      const historyUnchanged = existing.length === incomingPayloads.length &&
        existing.every((row, index) => row.payload_json === incomingPayloads[index])
      const currentRevision = guard.expectedEntriesRevision !== undefined
        ? baseDigest?.revision ?? entriesRevision(existing.map((row) => row.payload_json))
        : undefined
      if (guard.expectedEntriesRevision !== undefined) {
        if (guard.expectedEntriesRevision !== currentRevision) {
          throw new Error('SESSION_HISTORY_CONFLICT: Session history changed; reload before saving')
        }
      } else if (existing.length > 0 && !historyUnchanged) {
        // Legacy writers may repeat an identical snapshot, but cannot replace unread history.
        throw new Error('SESSION_HISTORY_CONFLICT: A complete history baseline is required')
      }
      const removedIds = new Set(guard.expectedEntriesRevision !== undefined ? guard.removedEntryIds : [])
      if (existing.some((row) => !lastIndexById.has(row.id) && !removedIds.has(row.id))) {
        throw new Error('SESSION_HISTORY_CONFLICT: Session history removal was not explicit')
      }

      // Resolve pending fork prompt inheritance before any explicit system_prompt write
      let effectiveSystemPrompt = systemPrompt
      let effectivePendingSystemPromptFrom = pendingSystemPromptFrom
      if (effectiveSystemPrompt !== null) {
        const pendingRow = this.getStatement(
          'SELECT system_prompt, pending_system_prompt_from FROM sessions WHERE id = ?',
        ).get(sessionId) as
          | { system_prompt: string | null; pending_system_prompt_from: string | null }
          | undefined
        if (!pendingRow?.system_prompt) {
          const inheritFrom =
            pendingRow?.pending_system_prompt_from || effectivePendingSystemPromptFrom
          if (inheritFrom) {
            const inherited = this.resolveSystemPromptChain(inheritFrom, true, new Set([sessionId]))
            if (inherited) {
              effectiveSystemPrompt = inherited
            }
            effectivePendingSystemPromptFrom = null
            if (pendingRow?.pending_system_prompt_from) {
              this.getStatement(
                'UPDATE sessions SET pending_system_prompt_from = NULL WHERE id = ?',
              ).run(sessionId)
            }
          }
        }
      }

      const firstUserIndex = entries.findIndex((e: any) => e && (e.kind === 'user' || e.role === 'user'))
      const firstUser = entries[firstUserIndex]
      const priorPrompt = checkpoint?.firstPromptBeforeTail
      const initialPrompt = priorPrompt !== undefined ? priorPrompt :
        typeof firstUser?.createdAt === 'number' && firstUser.createdAt > 0 ? firstUser.createdAt : null
      if (!firstPromptAt) firstPromptAt = initialPrompt

      // 1. Upsert session row
      upsertSessionStmt.run({
        id: sessionId,
        project_id: projectId,
        schedule_id: scheduleId,
        bot_id: botId,
        parent_session_id: parentSessionId,
        is_subagent: isSubagent,
        initial_title: initialTitle,
        explicit_title: explicitTitle,
        branch,
        pinned,
        unread,
        archived_at: archivedAt,
        right_sidebar_json: rightSidebarJson,
        first_prompt_at: firstPromptAt,
        model_id: modelId,
        reasoning_effort: reasoningEffort,
        speed,
        work_location: workLocation,
        worktree_path: worktreePath,
        environment_id: environmentId,
        worktree_setup_json: worktreeSetupJson,
        pinned_summary_visible: pinnedSummaryVisible,
        system_prompt: effectiveSystemPrompt,
        pending_system_prompt_from: effectivePendingSystemPromptFrom,
        created_at: createdAt,
        updated_at: updatedAt,
        now,
      })

      // Query actual persisted session metadata
      const sessionMeta = getSessionMetaStmt.get(sessionId) as
        | {
            project_id: string | null
            parent_session_id: string | null
            is_subagent: number
          }
        | undefined

      const effectiveProjectId = sessionMeta?.project_id ?? projectId ?? null
      const effectiveParentSessionId = sessionMeta?.parent_session_id ?? parentSessionId ?? null
      const effectiveIsSubagent = sessionMeta?.is_subagent ?? isSubagent ?? 0

      if (effectiveIsSubagent === 0 && effectiveParentSessionId === null && delta) {
        // Cold deltas may also have an outdated prefix document from a different writer.
        const searchChanged = !checkpoint || (!historyUnchanged &&
          extractSearchableSessionText(existing.slice(entryOffset).map((row) => JSON.parse(row.payload_json))) !==
          extractSearchableSessionText(entries.slice(entryOffset)))
        if (searchChanged) {
            // A trigram update retokenizes the entire session. Mark the document stale atomically;
            // the existing search/backfill path repairs it before querying, even after a restart.
            this.getStatement(`
                UPDATE session_search_docs SET updated_at = -1, has_unicode_case = -1
                WHERE session_id = ? AND has_unicode_case >= 0
            `).run(sessionId)
        } else {
            this.getStatement(`
                UPDATE session_search_docs SET updated_at = (SELECT updated_at FROM sessions WHERE id = @id)
                WHERE session_id = @id AND has_unicode_case >= 0
                  AND updated_at IS NOT (SELECT updated_at FROM sessions WHERE id = @id)
            `).run({ id: sessionId })
        }
      } else if (effectiveIsSubagent === 0 && effectiveParentSessionId === null) {
        const searchableEntries = hasDuplicateEntryIds ? entries.filter((_, index) => isLastOccurrence(index)) : entries
        const searchText = extractSearchableSessionText(searchableEntries)
        const change = this.getStatement(`
          INSERT INTO session_search_docs (session_id, updated_at, content_text, has_unicode_case)
          VALUES (?, COALESCE((SELECT updated_at FROM sessions WHERE id = ?), ?), ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            updated_at = excluded.updated_at,
            content_text = excluded.content_text,
            has_unicode_case = excluded.has_unicode_case
          WHERE session_search_docs.content_text IS NOT excluded.content_text
             OR session_search_docs.has_unicode_case IS NOT excluded.has_unicode_case
        `).run(sessionId, sessionId, updatedAt ?? now, searchText, hasNonAsciiCasedChars(searchText))
        if (change.changes === 0) {
          // Keep recency current without touching the indexed columns when the document is unchanged.
          this.getStatement(`
            UPDATE session_search_docs SET updated_at = (SELECT updated_at FROM sessions WHERE id = @id)
            WHERE session_id = @id AND updated_at IS NOT (SELECT updated_at FROM sessions WHERE id = @id)
          `).run({ id: sessionId })
        }
      } else {
        this.getStatement('DELETE FROM session_search_docs WHERE session_id = ?').run(sessionId)
      }

      // 2. Apply only validated removals and changed entries.
      const existingById = new Map(existing.map((row) => [row.id, row]))
      const previousTail = existing.at(-1)
      let tailStart = Math.max(0, entries.length - 1)
      while (tailStart > 0 && isPendingPrompt(entries[tailStart])) tailStart--
      for (const row of existing) {
        if (historyVersion !== undefined && lastIndexById.get(row.id) !== row.entry_index - start) {
          invalidatesPages = true
        }
        if (!lastIndexById.has(row.id)) deleteEntryStmt.run(sessionId, row.id)
      }
      for (let i = 0; i < entries.length; i++) {
        if (hasDuplicateEntryIds && !isLastOccurrence(i)) continue
        const entry = entries[i]
        const entryId = entryIds[i]
        const payload = incomingPayloads[i]
        const previous = existingById.get(entryId)
        if (previous && previous.payload_json === payload) {
          if (previous.entry_index !== start + i) moveEntryStmt.run(start + i, entryId)
        } else {
          const kind = entry?.kind || entry?.type || 'unknown'
          if (historyVersion && previousTail && start + i <= previousTail.entry_index) {
            // The live answer can precede queued prompts, even across a page boundary.
            // Delta validation already checked its persisted streaming status. Moves,
            // removals and changes to queued prompts still invalidate the prefix.
            const atEnd = previous === previousTail && previous.kind === kind && kind !== 'user'
            const beforeQueue = i === tailStart && i < entries.length - 1 && kind === 'assistant' &&
              previous?.kind === 'assistant' && (range !== undefined || JSON.parse(previous.payload_json).status === 'streaming')
            if (!atEnd && !beforeQueue) invalidatesPages = true
          }
          const version = typeof entry?.version === 'number' ? entry.version : 1
          const entryCreatedAt = entry?.createdAt || entry?.timestamp || now
          insertEntryStmt.run(entryId, sessionId, kind, version, entryCreatedAt, start + i, payload)
        }
      }

      // 3. Upsert subagents if provided
      if (subAgents !== undefined) {
        const validSubAgents = (subAgents as any[]).map((sa) => {
          const saId = sa?.id || crypto.randomUUID()
          return {
            id: saId,
            sessionId: sa?.sessionId || sa?.session_id || saId,
            parentSessionId: sa?.parentSessionId || sa?.parent_session_id || sessionId,
            parentToolCallId: sa?.parentToolCallId || sa?.parent_tool_call_id || null,
            name: sa?.name || 'Subagent',
            modelId: sa?.modelId || sa?.model_id || null,
            reasoningEffort: sa?.reasoningEffort || sa?.reasoning_effort || null,
            speed: typeof sa?.speed === 'string' ? sa.speed : null,
            status: sa?.status || 'completed',
            color: sa?.color || null,
            icon: sa?.icon || null,
            lastMessage: sa?.lastMessage || sa?.last_message || null,
            errorMessage: sa?.errorMessage || sa?.error_message || null,
            roleId: sa?.roleId || sa?.role_id || null,
            roleName: sa?.roleName || sa?.role_name || null,
            rolePrompt: sa?.rolePrompt || sa?.role_prompt || null,
            depth: typeof sa?.depth === 'number' ? sa.depth : 1,
            parentAgentId: sa?.parentAgentId || sa?.parent_agent_id || null,
            executionMode:
              sa?.executionMode === 'async' || sa?.executionMode === 'sync'
                ? sa.executionMode
                : sa?.execution_mode === 'async' || sa?.execution_mode === 'sync'
                  ? sa.execution_mode
                  : null,
            triggerOrigin:
              sa?.triggerOrigin === 'user' || sa?.triggerOrigin === 'internal'
                ? sa.triggerOrigin
                : sa?.trigger_origin === 'user' || sa?.trigger_origin === 'internal'
                  ? sa.trigger_origin
                  : null,
            startHookState:
              sa?.startHookState === 'pending' ||
              sa?.startHookState === 'accepted' ||
              sa?.startHookState === 'rejected'
                ? sa.startHookState
                : sa?.start_hook_state === 'pending' ||
                    sa?.start_hook_state === 'accepted' ||
                    sa?.start_hook_state === 'rejected'
                  ? sa.start_hook_state
                  : null,
            completedAt:
              typeof sa?.completedAt === 'number' && Number.isFinite(sa.completedAt)
                ? sa.completedAt
                : typeof sa?.completed_at === 'number' && Number.isFinite(sa.completed_at)
                  ? sa.completed_at
                  : null,
            pausedMs:
              typeof sa?.pausedMs === 'number' && Number.isFinite(sa.pausedMs) && sa.pausedMs > 0
                ? sa.pausedMs
                : typeof sa?.paused_ms === 'number' && Number.isFinite(sa.paused_ms) && sa.paused_ms > 0
                  ? sa.paused_ms
                  : null,
            clearedAt:
              sa?.status === 'running' || sa?.status === 'queued'
                ? null
                : typeof sa?.clearedAt === 'number' && Number.isFinite(sa.clearedAt)
                  ? sa.clearedAt
                  : typeof sa?.cleared_at === 'number' && Number.isFinite(sa.cleared_at)
                    ? sa.cleared_at
                    : null,
            createdAt:
              typeof sa?.createdAt === 'number'
                ? sa.createdAt
                : typeof sa?.created_at === 'number'
                  ? sa.created_at
                  : now,
            updatedAt:
              typeof sa?.updatedAt === 'number'
                ? sa.updatedAt
                : typeof sa?.updated_at === 'number'
                  ? sa.updated_at
                  : now,
          }
        })

        const saIds = validSubAgents.map((sa) => sa.id)
        if (saIds.length === 0) {
          this.getStatement('DELETE FROM subagents WHERE parent_session_id = ?').run(sessionId)
        } else {
          const existingSaRows = this.getStatement(
            'SELECT id FROM subagents WHERE parent_session_id = ?',
          ).all(sessionId) as Array<{ id: string }>
          const saIdSet = new Set(saIds)
          const deleteSaStmt = this.getStatement('DELETE FROM subagents WHERE id = ?')
          for (const row of existingSaRows) {
            if (!saIdSet.has(row.id)) {
              deleteSaStmt.run(row.id)
            }
          }
        }

        for (const sa of validSubAgents) {
          if (this.getStatement('SELECT id FROM session_tombstones WHERE id = ? OR id = ?')
            .get(sa.sessionId, sa.parentSessionId)) continue
          upsertSubAgentStmt.run({
            id: sa.id,
            session_id: sa.sessionId,
            parent_session_id: sa.parentSessionId,
            parent_tool_call_id: sa.parentToolCallId,
            name: sa.name,
            model_id: sa.modelId,
            reasoning_effort: sa.reasoningEffort,
            speed: sa.speed,
            status: sa.status,
            color: sa.color,
            icon: sa.icon,
            last_message: sa.lastMessage,
            error_message: sa.errorMessage,
            role_id: sa.roleId,
            role_name: sa.roleName,
            role_prompt: sa.rolePrompt,
            depth: sa.depth,
            parent_agent_id: sa.parentAgentId,
            execution_mode: sa.executionMode,
            trigger_origin: sa.triggerOrigin,
            start_hook_state: sa.startHookState,
            completed_at: sa.completedAt,
            paused_ms: sa.pausedMs,
            cleared_at: sa.clearedAt,
            created_at: sa.createdAt,
            updated_at: sa.updatedAt,
          })

          // Ensure corresponding child session row exists
          if (sa.sessionId && sa.sessionId !== sessionId) {
            upsertChildSessionStmt.run({
              id: sa.sessionId,
              project_id: effectiveProjectId,
              parent_session_id: sa.parentSessionId,
              title: sa.name,
              created_at: sa.createdAt,
              updated_at: sa.updatedAt,
            })
            this.getStatement('DELETE FROM session_search_docs WHERE session_id = ?').run(sa.sessionId)

            // Backfill child conversation_turns and skill_invocations
            updateChildTurnsStmt.run({
              parentId: sa.parentSessionId,
              projectId: effectiveProjectId,
              childSessionId: sa.sessionId,
            })

            updateChildSkillsStmt.run({
              projectId: effectiveProjectId,
              childSessionId: sa.sessionId,
            })

            updateChildIsolatedUsageStmt.run({
              parentId: sa.parentSessionId,
              projectId: effectiveProjectId,
              childSessionId: sa.sessionId,
            })
          }
        }
      }

      // 4. Reconcile derived rows without rewriting unchanged historical metrics.
      const turnRows = this.reconcileMetricRows('conversation_turns', sessionId, checkpoint?.turnIds)
      const skillRows = this.reconcileMetricRows('skill_invocations', sessionId, checkpoint?.turnIds)
      const isolatedRows = this.reconcileMetricRows('isolated_model_invocations', sessionId, checkpoint?.turnIds)
      const seenInvocationIds = new Set(checkpoint?.turnPrefix?.invocationIds)
      for (const id of seenInvocationIds) isolatedRows.retain(id)

      const turnIds: string[] = []
      let turnPrefix: TurnPrefix | undefined
      const turns = this.extractTurnsFromEntries(entries, Boolean(checkpoint?.turnPrefix))
      for (let tIdx = 0; tIdx < turns.length; tIdx++) {
        const turn = turns[tIdx]
        const prior = tIdx === 0 ? checkpoint?.turnPrefix : undefined
        const userEntry = turn.userEntry
        const turnId = prior?.id || userEntry?.id || `${sessionId}-turn-${tIdx}`
        const existingTurn = turnRows.previous(turnId)
        const startedAt = prior?.startedAt ?? (
          typeof userEntry?.createdAt === 'number' ? userEntry.createdAt :
          typeof userEntry?.timestamp === 'number' ? userEntry.timestamp :
          typeof existingTurn?.started_at === 'number' ? existingTurn.started_at : now
        )

        // The checkpoint cuts immediately before the last non-pending entry. Fold
        // only its immutable predecessors into a reusable, content-free rollup.
        const last = turn.entries.at(-1)
        const inTail = (lastIndexById.get(last?.id) ?? -1) >= tailStart
        if (inTail) turnIds.push(turnId)
        const split = last === entries[tailStart] && (prior || turn.entries.length > 1)
        const stable = split ? turn.entries.slice(0, -1) : turn.entries
        let metrics = summarizeTurn(stable, startedAt, prior?.metrics)
        let turnSkills = this.extractSkillsFromTurn(userEntry, stable, prior?.skills)
        if (split) {
            turnPrefix = { id: turnId, startedAt, metrics, skills: turnSkills, invocationIds: prior?.invocationIds.slice() ?? [] }
            metrics = summarizeTurn([last], startedAt, metrics)
            turnSkills = this.extractSkillsFromTurn(undefined, [last], turnSkills)
        }
        const turnModelId = metrics.modelId || modelId || null
        const turnSpeed = existingTurn?.speed || speed || 'standard'
        const turnReasoningEffort = existingTurn?.reasoning_effort ?? (metrics.reasoningEffort || reasoningEffort || null)

        turnRows.save({
          id: turnId,
          session_id: sessionId,
          project_id: effectiveProjectId,
          parent_session_id: effectiveParentSessionId,
          is_subagent: effectiveIsSubagent,
          model_id: turnModelId,
          speed: turnSpeed,
          reasoning_effort: turnReasoningEffort,
          started_at: startedAt,
          completed_at: metrics.completedAt,
          duration_ms: Math.max(0, metrics.completedAt - startedAt),
          tokens_input: metrics.tokensInput,
          tokens_output: metrics.tokensOutput,
          tokens_cache_read: metrics.tokensCacheRead,
          tokens_cache_write: metrics.tokensCacheWrite,
          tokens_reasoning: metrics.tokensReasoning,
          tokens_total: metrics.tokensTotal,
          cost_input: metrics.costInput,
          cost_output: metrics.costOutput,
          cost_cache_read: metrics.costCacheRead,
          cost_cache_write: metrics.costCacheWrite,
          cost_total: metrics.costTotal,
          status: metrics.status,
        })

        // Persist isolated calls as accounting records, not synthetic chat turns.
        // Runtime IDs are globally unique; first valid occurrence wins per save.
        for (const entry of turn.entries) {
          const isCanonicalToolResult =
            entry &&
            entry.kind === 'toolResult' &&
            typeof entry.toolCallId === 'string' &&
            entry.toolCallId.trim().length > 0
          if (!isCanonicalToolResult || !Array.isArray(entry.isolatedModelInvocations)) continue

          for (const invocation of entry.isolatedModelInvocations) {
            const parsed = parseIsolatedModelInvocation(invocation, entry.toolCallId)
            if (!parsed || seenInvocationIds.has(parsed.id)) continue
            seenInvocationIds.add(parsed.id)
            if (split && entry !== last) turnPrefix!.invocationIds.push(parsed.id)
            isolatedRows.save({
              invocation_id: parsed.id,
              turn_id: turnId,
              session_id: sessionId,
              project_id: effectiveProjectId,
              parent_session_id: effectiveParentSessionId,
              is_subagent: effectiveIsSubagent,
              parent_tool_call_id: parsed.parentToolCallId,
              model_id: parsed.model,
              invoked_at:
                typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
                  ? entry.createdAt
                  : startedAt,
              ...parsed.usage,
            })
          }
        }

        // Extract skills for this turn
        for (let sIdx = 0; sIdx < turnSkills.length; sIdx++) {
          const skillName = turnSkills[sIdx]
          skillRows.save({
            id: `${turnId}-skill-${sIdx}`,
            turn_id: turnId,
            session_id: sessionId,
            project_id: effectiveProjectId,
            model_id: turnModelId,
            skill_name: skillName,
            invoked_at: startedAt,
          })
        }
      }
      turnRows.prune()
      skillRows.prune()
      isolatedRows.prune()
      if (hasDuplicateEntryIds) {
        return entriesRevision(incomingPayloads.filter((_, index) => isLastOccurrence(index)))
      }
      if (!entries.length || !entries.every((entry) => entry?.id && entry.kind && !entry.type)) {
        return historyUnchanged && currentRevision !== undefined ? currentRevision : entriesRevision(incomingPayloads)
      }
      const digest = hashHistory(incomingPayloads.slice(digestStart), tailStart - digestStart, baseDigest?.beforeTail)
      const firstPromptBeforeTail = firstUserIndex >= 0 && firstUserIndex < tailStart ? initialPrompt : priorPrompt
      const activityBeforeTail = { latestEntryTimestamp: 0, latestActivityTimestamp: 0, ...checkpoint?.activityBeforeTail }
      for (let i = 0; i < tailStart; i++) recordActivity(activityBeforeTail, entries[i])
      this.historyCheckpoints.save(sessionId, {
          ...digest, dimensions, firstPromptBeforeTail, turnIds, turnPrefix, tailStart: start + tailStart, activityBeforeTail,
      }, historyVersion && invalidatesPages ? crypto.randomUUID() : historyVersion)
      return digest.revision
    })

    return saveTransaction()
  }

  private reconcileMetricRows(table: MetricTable, sessionId: string, turnIds?: string[]) {
    const key = table === 'isolated_model_invocations' ? 'invocation_id' : 'id'
    const turnKey = table === 'conversation_turns' ? 'id' : 'turn_id'
    const rows = (turnIds
        ? turnIds.flatMap((id) => this.getStatement(`SELECT * FROM ${table} WHERE session_id = ? AND ${turnKey} = ?`).all(sessionId, id))
        : this.getStatement(`SELECT * FROM ${table} WHERE session_id = ?`).all(sessionId)
    ) as MetricRow[]
    const pending = new Map(rows.map((row) => [String(row[key]), row]))
    let insert: Statement | undefined
    let update: Statement | undefined
    return {
      previous: (id: string) => pending.get(id),
      retain: (id: string) => pending.delete(id),
      save: (row: MetricRow) => {
        const id = String(row[key])
        const previous = pending.get(id)
        pending.delete(id)
        if (previous) {
          if (Object.keys(row).every((column) => previous[column] === row[column])) return
          if (!update) {
            const assignments = Object.keys(row).filter((column) => column !== key && column !== 'session_id')
              .map((column) => `${column} = @${column}`)
            update = this.getStatement(`UPDATE ${table} SET ${assignments.join(', ')} WHERE ${key} = @${key}`)
          }
          update.run(row)
        } else {
          if (!insert) {
            const columns = Object.keys(row)
            const insertMode = table === 'isolated_model_invocations' ? 'INSERT OR IGNORE' : 'INSERT'
            insert = this.getStatement(`${insertMode} INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((column) => `@${column}`).join(', ')})`)
          }
          insert.run(row)
        }
      },
      prune: () => {
        if (pending.size === 0) return
        const remove = this.getStatement(`DELETE FROM ${table} WHERE session_id = ? AND ${key} = ?`)
        for (const id of pending.keys()) remove.run(sessionId, id)
      },
    }
  }

  private assertSessionWritable(sessionId: string, parentSessionId?: string | null): void {
    const tombstone = this.getStatement(
      'SELECT id FROM session_tombstones WHERE id = ? OR id = ? LIMIT 1',
    ).get(sessionId, parentSessionId ?? sessionId)
    if (tombstone) throw new Error('SESSION_DELETED: Deleted session IDs cannot be reused')
  }

  private resolveSystemPromptChain(
    startId: string,
    required: boolean,
    initialVisited?: ReadonlySet<string>,
  ): string | null {
    const visited = new Set<string>(initialVisited)
    const resolve = (id: string, isRequired: boolean): string | null => {
      if (visited.has(id)) throw new Error('Cyclic fork system prompt inheritance')
      visited.add(id)
      const row = this.getStatement('SELECT system_prompt, pending_system_prompt_from FROM sessions WHERE id = ?').get(id) as
        | { system_prompt: string | null; pending_system_prompt_from: string | null }
        | undefined
      if (!row) {
        if (isRequired) throw new Error('Fork system prompt source is unavailable')
        return null
      }
      if (row.system_prompt) return row.system_prompt
      if (!row.pending_system_prompt_from) return null
      const inherited = resolve(row.pending_system_prompt_from, true)
      this.getStatement('UPDATE sessions SET system_prompt = ?, pending_system_prompt_from = NULL WHERE id = ?').run(inherited, id)
      return inherited
    }
    return resolve(startId, required)
  }

  getSystemPrompt(sessionId: string): string | null {
    if (!sessionId || typeof sessionId !== 'string') return null
    const db = this.getDb()
    return db.transaction(() => this.resolveSystemPromptChain(sessionId, false))()
  }

  setSystemPrompt(
    sessionId: string,
    systemPrompt: string,
    options?: SessionSetSystemPromptOptions,
  ): boolean {
    if (!sessionId || typeof sessionId !== 'string') return false
    if (typeof systemPrompt !== 'string' || systemPrompt.length === 0) return false
    const isSubagent = options?.isSubagent === true
    const parentSessionId =
      typeof options?.parentSessionId === 'string' && options.parentSessionId.trim().length > 0
        ? options.parentSessionId.trim()
        : null
    if (isSubagent && (!parentSessionId || parentSessionId === sessionId)) {
      return false
    }
    const db = this.getDb()
    const now = Date.now()
    const writeTx = db.transaction(() => {
      const tombstoneStmt = this.getStatement(
        'SELECT 1 FROM session_tombstones WHERE id = ? LIMIT 1',
      )
      if (tombstoneStmt.get(sessionId)) {
        return false
      }
      if (isSubagent && parentSessionId && tombstoneStmt.get(parentSessionId)) {
        return false
      }
      if (typeof options?.expectedPromptRevision === 'number') {
        const revRow = this.getStatement(
          'SELECT COALESCE(system_prompt_revision, 0) AS rev FROM sessions WHERE id = ?',
        ).get(sessionId) as { rev: number } | undefined
        if (!revRow || Number(revRow.rev ?? 0) !== options.expectedPromptRevision) {
          return false
        }
      }
      this.getSystemPrompt(sessionId)
      if (isSubagent) {
        this.getStatement(`
          INSERT INTO sessions (
            id, parent_session_id, is_subagent, title, pinned, unread, created_at, updated_at, system_prompt
          ) VALUES (
            @id, @parent_session_id, 1, 'Subagent', 0, 0, @now, @now, @system_prompt
          ) ON CONFLICT(id) DO UPDATE SET
            system_prompt = COALESCE(NULLIF(sessions.system_prompt, ''), excluded.system_prompt),
            is_subagent = 1,
            parent_session_id = COALESCE(sessions.parent_session_id, excluded.parent_session_id)
        `).run({
          id: sessionId,
          parent_session_id: parentSessionId,
          now,
          system_prompt: systemPrompt,
        })
        return true
      }
      this.getStatement(`
        INSERT INTO sessions (
          id, title, pinned, unread, created_at, updated_at, system_prompt
        ) VALUES (
          @id, 'New Session', 0, 0, @now, @now, @system_prompt
        ) ON CONFLICT(id) DO UPDATE SET
          system_prompt = COALESCE(NULLIF(sessions.system_prompt, ''), excluded.system_prompt)
      `).run({
        id: sessionId,
        now,
        system_prompt: systemPrompt,
      })
      return true
    })
    return writeTx()
  }

  async delete(sessionId: string): Promise<void> {
    if (!sessionId || typeof sessionId !== 'string') return
    const db = this.getDb()

    const selectChildStmt = this.getStatement(`
      WITH RECURSIVE descendants(id) AS (
        SELECT id FROM sessions WHERE parent_session_id = ?
        UNION SELECT sessions.id FROM sessions JOIN descendants ON sessions.parent_session_id = descendants.id
      ) SELECT id FROM descendants
    `)
    const tombstoneStmt = this.getStatement(
      'INSERT OR IGNORE INTO session_tombstones (id, deleted_at) VALUES (?, ?)',
    )
    const deleteSessionStmt = this.getStatement('DELETE FROM sessions WHERE id = ?')
    const deleteAgentStmt = this.getStatement('DELETE FROM subagents WHERE session_id = ?')

    const deleteTx = db.transaction(() => {
      // Find all child sessions where parent_session_id = sessionId and delete them first
      const childSessions = selectChildStmt.all(sessionId) as Array<{ id: string }>
      for (const child of childSessions) {
        tombstoneStmt.run(child.id, Date.now())
        deleteAgentStmt.run(child.id)
        this.getStatement('DELETE FROM session_search_docs WHERE session_id = ?').run(child.id)
        deleteSessionStmt.run(child.id)
      }
      tombstoneStmt.run(sessionId, Date.now())
      deleteAgentStmt.run(sessionId)
      this.getStatement('DELETE FROM session_search_docs WHERE session_id = ?').run(sessionId)

      // Delete the main session (cascades to session_entries, subagents, turns, skills)
      deleteSessionStmt.run(sessionId)
    })

    deleteTx()
  }

  async list(): Promise<string[]> {
    try {
      const finalRows = this.getStatement('SELECT id FROM sessions ORDER BY updated_at DESC')
        .all() as Array<{ id: string }>
      return finalRows.map((r) => r.id)
    } catch {
      return []
    }
  }

  async listSessions(): Promise<SessionItem[]> {
    try {
      const rows = this.getStatement(`
          SELECT id, project_id, schedule_id, bot_id, parent_session_id, branch, title, pinned, unread, archived_at, right_sidebar_json, first_prompt_at, model_id, reasoning_effort, speed, work_location, worktree_path, environment_id, worktree_setup_json, pinned_summary_visible, pending_system_prompt_from, created_at, updated_at
          FROM sessions
          WHERE is_subagent = 0
          ORDER BY pinned DESC, updated_at DESC
        `)
        .all() as SessionRow[]

      return rows.map(mapSessionRow)
    } catch {
      return []
    }
  }

  async getMeta(sessionId: string): Promise<SessionItem | null> {
    if (!sessionId || typeof sessionId !== 'string') return null
    const db = this.getDb()
    const row = this.getStatement(`
        SELECT id, project_id, schedule_id, bot_id, parent_session_id, branch, title, pinned, unread, archived_at, right_sidebar_json, first_prompt_at, model_id, reasoning_effort, speed, work_location, worktree_path, environment_id, worktree_setup_json, pinned_summary_visible, pending_system_prompt_from, created_at, updated_at
        FROM sessions
        WHERE id = ?
      `)
      .get(sessionId) as SessionRow | undefined

    if (!row) return null
    return mapSessionRow(row)
  }

  async listSessionsByScheduleId(scheduleId: string): Promise<SessionItem[]> {
    if (!scheduleId || typeof scheduleId !== 'string') return []
    try {
      const rows = this.getStatement(`
          SELECT id, project_id, schedule_id, bot_id, parent_session_id, branch, title, pinned, unread, archived_at, right_sidebar_json, first_prompt_at, model_id, reasoning_effort, speed, work_location, worktree_path, environment_id, worktree_setup_json, pinned_summary_visible, pending_system_prompt_from, created_at, updated_at
          FROM sessions
          WHERE schedule_id = ? AND is_subagent = 0
          ORDER BY created_at DESC
        `)
        .all(scheduleId) as SessionRow[]

      return rows.map(mapSessionRow)
    } catch {
      return []
    }
  }

  async setMeta(meta: Partial<SessionItem> & { id: string }): Promise<void> {
    if (!meta || !meta.id || typeof meta.id !== 'string') return
    const db = this.getDb()
    const now = Date.now()

    const existing = this.getStatement(
        'SELECT id, project_id, schedule_id, bot_id, parent_session_id, branch, title, pinned, unread, archived_at, right_sidebar_json, first_prompt_at, model_id, reasoning_effort, speed, work_location, worktree_path, environment_id, worktree_setup_json, pinned_summary_visible, pending_system_prompt_from, created_at, updated_at FROM sessions WHERE id = ?',
      )
      .get(meta.id) as SessionRow | undefined

    const setMetaTx = db.transaction(() => {
      this.assertSessionWritable(meta.id, meta.parentSessionId)
      if (existing) {
        const newTitle =
          'title' in meta && meta.title !== undefined && meta.title !== ''
            ? meta.title
            : existing.title
        const newProjectId =
          'projectId' in meta
            ? meta.projectId || null
            : existing.project_id
        const newScheduleId =
          'scheduleId' in meta
            ? meta.scheduleId || null
            : existing.schedule_id ?? null
        const newBotId =
          'botId' in meta
            ? meta.botId || null
            : existing.bot_id ?? null
        const newParentSessionId =
          'parentSessionId' in meta
            ? meta.parentSessionId || null
            : existing.parent_session_id ?? null
        const newBranch =
          'branch' in meta
            ? meta.branch || null
            : existing.branch
        const newPinned =
          'pinned' in meta
            ? (meta.pinned ? 1 : 0)
            : existing.pinned
        const newUnread =
          'unread' in meta
            ? encodeUnread(meta.unread)
            : (existing.unread ?? 0)
        const newArchivedAt =
          'archivedAt' in meta
            ? (typeof meta.archivedAt === 'number' && meta.archivedAt > 0 ? meta.archivedAt : null)
            : existing.archived_at
        let newRightSidebarJson: string | null = existing.right_sidebar_json
        if (meta.rightSidebar === null) {
          newRightSidebarJson = null
        } else if (meta.rightSidebar !== undefined && typeof meta.rightSidebar === 'object') {
          newRightSidebarJson = JSON.stringify(meta.rightSidebar)
        }
        const newFirstPromptAt =
          'firstPromptAt' in meta
            ? (typeof meta.firstPromptAt === 'number' && meta.firstPromptAt > 0 ? meta.firstPromptAt : null)
            : existing.first_prompt_at
        const newModelId =
          'modelId' in meta ? meta.modelId || null : existing.model_id ?? null
        const newReasoningEffort =
          'reasoningEffort' in meta
            ? meta.reasoningEffort || null
            : existing.reasoning_effort ?? null
        const newSpeed =
          'speed' in meta ? meta.speed || null : existing.speed ?? null
        const newWorkLocation =
          'workLocation' in meta
            ? meta.workLocation || null
            : existing.work_location ?? null
        const newWorktreePath =
          'worktreePath' in meta
            ? meta.worktreePath || null
            : existing.worktree_path ?? null
        const newEnvironmentId =
          'environmentId' in meta
            ? meta.environmentId || null
            : existing.environment_id ?? null
        let newWorktreeSetupJson: string | null = existing.worktree_setup_json ?? null
        if (meta.worktreeSetup === null) {
          newWorktreeSetupJson = null
        } else if (meta.worktreeSetup !== undefined && typeof meta.worktreeSetup === 'object') {
          newWorktreeSetupJson = JSON.stringify(meta.worktreeSetup)
        }
        const newPinnedSummaryVisible =
          'pinnedSummaryVisible' in meta
            ? (meta.pinnedSummaryVisible !== undefined && meta.pinnedSummaryVisible !== null ? (meta.pinnedSummaryVisible ? 1 : 0) : null)
            : existing.pinned_summary_visible
        const newUpdatedAt =
          typeof meta.updatedAt === 'number' ? meta.updatedAt : now

        this.getStatement(`
          UPDATE sessions
          SET title = ?, project_id = ?, schedule_id = ?, bot_id = ?, parent_session_id = ?, is_subagent = CASE WHEN ? IS NOT NULL THEN 1 ELSE is_subagent END, branch = ?, pinned = ?, unread = ?, archived_at = ?, right_sidebar_json = ?, first_prompt_at = ?, model_id = ?, reasoning_effort = ?, speed = ?, work_location = ?, worktree_path = ?, environment_id = ?, worktree_setup_json = ?, pinned_summary_visible = ?, updated_at = ?
          WHERE id = ?
        `).run(newTitle, newProjectId, newScheduleId, newBotId, newParentSessionId, 'parentSessionId' in meta ? newParentSessionId : null, newBranch, newPinned, newUnread, newArchivedAt, newRightSidebarJson, newFirstPromptAt, newModelId, newReasoningEffort, newSpeed, newWorkLocation, newWorktreePath, newEnvironmentId, newWorktreeSetupJson, newPinnedSummaryVisible, newUpdatedAt, meta.id)

        if (newParentSessionId) {
          this.getStatement('DELETE FROM session_search_docs WHERE session_id = ?').run(meta.id)
        } else {
          this.getStatement(`
            UPDATE session_search_docs
            SET updated_at = ?, has_unicode_case = cpa_has_non_ascii_cased(content_text)
            WHERE session_id = ? AND has_unicode_case >= 0
          `).run(newUpdatedAt, meta.id)
        }

        if ('projectId' in meta) {
          const effectiveProj = meta.projectId || null
          this.getStatement('UPDATE sessions SET project_id = ? WHERE parent_session_id = ?').run(
            effectiveProj,
            meta.id,
          )
          this.getStatement(
            'UPDATE conversation_turns SET project_id = ? WHERE session_id = ? OR parent_session_id = ?',
          ).run(effectiveProj, meta.id, meta.id)
          this.getStatement(
            'UPDATE skill_invocations SET project_id = ? WHERE session_id = ? OR session_id IN (SELECT id FROM sessions WHERE parent_session_id = ?)',
          ).run(effectiveProj, meta.id, meta.id)
          this.getStatement(
            'UPDATE isolated_model_invocations SET project_id = ? WHERE session_id = ? OR parent_session_id = ?',
          ).run(effectiveProj, meta.id, meta.id)
        }
      } else {
        const title = meta.title || 'New Session'
        const projectId = meta.projectId || null
        const scheduleId = meta.scheduleId || null
        const botId = meta.botId || null
        const parentSessionId = meta.parentSessionId || null
        const isSubagent = parentSessionId ? 1 : 0
        const branch = meta.branch || null
        const pinned = meta.pinned ? 1 : 0
        const unread = encodeUnread(meta.unread)
        const archivedAt =
          typeof meta.archivedAt === 'number' && meta.archivedAt > 0 ? meta.archivedAt : null
        let rightSidebarJson: string | null = null
        if (meta.rightSidebar && typeof meta.rightSidebar === 'object') {
          rightSidebarJson = JSON.stringify(meta.rightSidebar)
        }
        const firstPromptAt =
          typeof meta.firstPromptAt === 'number' && meta.firstPromptAt > 0 ? meta.firstPromptAt : null
        const modelId = meta.modelId || null
        const reasoningEffort = meta.reasoningEffort || null
        const speed = meta.speed || null
        const workLocation = meta.workLocation || null
        const worktreePath = meta.worktreePath || null
        const environmentId = meta.environmentId || null
        let worktreeSetupJson: string | null = null
        if (meta.worktreeSetup && typeof meta.worktreeSetup === 'object') {
          worktreeSetupJson = JSON.stringify(meta.worktreeSetup)
        }
        const pinnedSummaryVisible =
          meta.pinnedSummaryVisible !== undefined && meta.pinnedSummaryVisible !== null
            ? (meta.pinnedSummaryVisible ? 1 : 0)
            : null
        const createdAt = typeof meta.createdAt === 'number' ? meta.createdAt : now
        const updatedAt = typeof meta.updatedAt === 'number' ? meta.updatedAt : now

        this.getStatement(`
          INSERT INTO sessions (
            id, project_id, schedule_id, bot_id, parent_session_id, is_subagent, title, branch, pinned, unread, archived_at, right_sidebar_json, first_prompt_at, model_id, reasoning_effort, speed, work_location, worktree_path, environment_id, worktree_setup_json, pinned_summary_visible, pending_system_prompt_from, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          )
        `).run(meta.id, projectId, scheduleId, botId, parentSessionId, isSubagent, title, branch, pinned, unread, archivedAt, rightSidebarJson, firstPromptAt, modelId, reasoningEffort, speed, workLocation, worktreePath, environmentId, worktreeSetupJson, pinnedSummaryVisible, meta.pendingSystemPromptFrom ?? null, createdAt, updatedAt)
        if (isSubagent === 0) {
          this.getStatement(`
            INSERT OR IGNORE INTO session_search_docs (session_id, updated_at, content_text, has_unicode_case)
            VALUES (?, ?, '', ?)
          `).run(meta.id, updatedAt, hasNonAsciiCasedChars(''))
        }
      }
    })

    setMetaTx()
  }

  async updateSubAgent(subAgent: SubAgentItem): Promise<void> {
    if (!subAgent || !subAgent.id || typeof subAgent.id !== 'string') return
    const db = this.getDb()
    const now = Date.now()
    this.assertSessionWritable(subAgent.sessionId ?? subAgent.id, subAgent.parentSessionId)

    const stmt = this.getStatement(`
      INSERT INTO subagents (
        id, session_id, parent_session_id, parent_tool_call_id, name, model_id, reasoning_effort, speed, status, color, icon, last_message, error_message, execution_mode, trigger_origin, start_hook_state, completed_at, paused_ms, cleared_at, created_at, updated_at
      ) VALUES (
        @id,
        COALESCE(@session_id, @id),
        COALESCE(@parent_session_id, ''),
        @parent_tool_call_id,
        COALESCE(@name, 'Subagent'),
        @model_id,
        @reasoning_effort,
        @speed,
        COALESCE(@status, 'completed'),
        @color,
        @icon,
        @last_message,
        @error_message,
        @execution_mode,
        @trigger_origin,
        @start_hook_state,
        @completed_at,
        @paused_ms,
        @cleared_at,
        COALESCE(@created_at, @now),
        COALESCE(@updated_at, @now)
      ) ON CONFLICT(id) DO UPDATE SET
        session_id = COALESCE(excluded.session_id, subagents.session_id),
        parent_session_id = CASE WHEN excluded.parent_session_id != '' THEN excluded.parent_session_id ELSE subagents.parent_session_id END,
        parent_tool_call_id = CASE WHEN excluded.parent_tool_call_id IS NOT NULL THEN excluded.parent_tool_call_id ELSE subagents.parent_tool_call_id END,
        name = CASE WHEN excluded.name != 'Subagent' THEN excluded.name ELSE subagents.name END,
        model_id = CASE WHEN excluded.model_id IS NOT NULL THEN excluded.model_id ELSE subagents.model_id END,
        reasoning_effort = CASE WHEN excluded.reasoning_effort IS NOT NULL THEN excluded.reasoning_effort ELSE subagents.reasoning_effort END,
        speed = COALESCE(excluded.speed, subagents.speed),
        status = excluded.status,
        color = CASE WHEN excluded.color IS NOT NULL THEN excluded.color ELSE subagents.color END,
        icon = CASE WHEN excluded.icon IS NOT NULL THEN excluded.icon ELSE subagents.icon END,
        last_message = CASE WHEN excluded.last_message IS NOT NULL THEN excluded.last_message ELSE subagents.last_message END,
        error_message = CASE WHEN excluded.error_message IS NOT NULL THEN excluded.error_message ELSE subagents.error_message END,
        execution_mode = COALESCE(excluded.execution_mode, subagents.execution_mode),
        trigger_origin = COALESCE(excluded.trigger_origin, subagents.trigger_origin),
        start_hook_state = COALESCE(excluded.start_hook_state, subagents.start_hook_state),
        completed_at = CASE WHEN excluded.completed_at IS NOT NULL THEN excluded.completed_at ELSE subagents.completed_at END,
        paused_ms = CASE WHEN excluded.paused_ms IS NOT NULL THEN excluded.paused_ms ELSE subagents.paused_ms END,
        cleared_at = CASE
          WHEN excluded.status IN ('running', 'queued') THEN NULL
          ELSE COALESCE(excluded.cleared_at, subagents.cleared_at)
        END,
        updated_at = excluded.updated_at
    `)

    stmt.run({
      id: subAgent.id,
      session_id: subAgent.sessionId ?? null,
      parent_session_id: subAgent.parentSessionId ?? null,
      parent_tool_call_id: subAgent.parentToolCallId ?? null,
      name: subAgent.name ?? null,
      model_id: subAgent.modelId ?? null,
      reasoning_effort: subAgent.reasoningEffort ?? null,
      speed: subAgent.speed ?? null,
      status: subAgent.status ?? null,
      color: subAgent.color ?? null,
      icon: subAgent.icon ?? null,
      last_message: subAgent.lastMessage ?? null,
      error_message: subAgent.errorMessage ?? null,
      execution_mode:
        subAgent.executionMode === 'async' || subAgent.executionMode === 'sync'
          ? subAgent.executionMode
          : null,
      trigger_origin:
        subAgent.triggerOrigin === 'user' || subAgent.triggerOrigin === 'internal'
          ? subAgent.triggerOrigin
          : null,
      start_hook_state:
        subAgent.startHookState === 'pending' ||
        subAgent.startHookState === 'accepted' ||
        subAgent.startHookState === 'rejected'
          ? subAgent.startHookState
          : null,
      completed_at:
        typeof subAgent.completedAt === 'number' && Number.isFinite(subAgent.completedAt)
          ? subAgent.completedAt
          : null,
      paused_ms:
        typeof subAgent.pausedMs === 'number' && Number.isFinite(subAgent.pausedMs) && subAgent.pausedMs > 0
          ? subAgent.pausedMs
          : null,
      cleared_at:
        subAgent.status === 'running' || subAgent.status === 'queued'
          ? null
          : typeof subAgent.clearedAt === 'number' && Number.isFinite(subAgent.clearedAt)
            ? subAgent.clearedAt
            : null,
      created_at: typeof subAgent.createdAt === 'number' ? subAgent.createdAt : null,
      updated_at: typeof subAgent.updatedAt === 'number' ? subAgent.updatedAt : now,
      now,
    })
  }

  async clearSubAgents(
    parentSessionId: string,
    subAgentIds: readonly string[],
    clearedAt?: number,
  ): Promise<SubAgentItem[]> {
    if (!parentSessionId || typeof parentSessionId !== 'string') return []
    const uniqueIds = Array.from(
      new Set(
        (Array.isArray(subAgentIds) ? subAgentIds : []).filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
      ),
    )
    if (uniqueIds.length === 0) return []

    const db = this.getDb()
    this.assertSessionWritable(parentSessionId)
    const timestamp =
      typeof clearedAt === 'number' && Number.isFinite(clearedAt) ? clearedAt : Date.now()

    const updateStmt = this.getStatement(`
      UPDATE subagents
      SET cleared_at = COALESCE(cleared_at, @cleared_at)
      WHERE parent_session_id = @parent_session_id
        AND id = @id
        AND status NOT IN ('running', 'queued')
    `)
    const selectStmt = this.getStatement(`
      SELECT id, session_id, parent_session_id, parent_tool_call_id, name, model_id, reasoning_effort, speed, status, color, icon, last_message, error_message, role_id, role_name, role_prompt, depth, parent_agent_id, execution_mode, trigger_origin, start_hook_state, completed_at, paused_ms, cleared_at, created_at, updated_at
      FROM subagents
      WHERE parent_session_id = ? AND id = ?
    `)

    const runTx = db.transaction(() => {
      const updated: SubAgentItem[] = []
      for (const id of uniqueIds) {
        updateStmt.run({
          parent_session_id: parentSessionId,
          id,
          cleared_at: timestamp,
        })
        const row = selectStmt.get(parentSessionId, id) as
          | {
              id: string
              session_id: string
              parent_session_id: string
              parent_tool_call_id: string | null
              name: string
              model_id: string | null
              reasoning_effort: string | null
              speed: string | null
              status: string
              color: string | null
              icon: string | null
              last_message: string | null
              error_message: string | null
              role_id: string | null
              role_name: string | null
              role_prompt: string | null
              depth: number | null
              parent_agent_id: string | null
              execution_mode: string | null
              trigger_origin: string | null
              start_hook_state: string | null
              completed_at: number | null
              paused_ms: number | null
              cleared_at: number | null
              created_at: number
              updated_at: number
            }
          | undefined
        if (!row) continue
        updated.push({
          id: row.id,
          name: row.name,
          color: row.color ?? undefined,
          icon: row.icon ?? undefined,
          parentSessionId: row.parent_session_id,
          sessionId: row.session_id,
          modelId: row.model_id ?? undefined,
          ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
          ...(row.speed ? { speed: row.speed } : {}),
          status: row.status,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          ...(typeof row.completed_at === 'number' ? { completedAt: row.completed_at } : {}),
          ...(typeof row.paused_ms === 'number' && row.paused_ms > 0 ? { pausedMs: row.paused_ms } : {}),
          ...(typeof row.cleared_at === 'number' &&
          row.status !== 'running' &&
          row.status !== 'queued'
            ? { clearedAt: row.cleared_at }
            : {}),
          ...(row.parent_tool_call_id ? { parentToolCallId: row.parent_tool_call_id } : {}),
          ...(row.last_message ? { lastMessage: row.last_message } : {}),
          ...(row.error_message ? { errorMessage: row.error_message } : {}),
          ...(row.role_id ? { roleId: row.role_id } : {}),
          ...(row.role_name ? { roleName: row.role_name } : {}),
          ...(row.role_prompt ? { rolePrompt: row.role_prompt } : {}),
          ...(typeof row.depth === 'number' ? { depth: row.depth } : {}),
          ...(row.parent_agent_id ? { parentAgentId: row.parent_agent_id } : {}),
          ...(row.execution_mode === 'async' || row.execution_mode === 'sync'
            ? { executionMode: row.execution_mode }
            : {}),
          ...(row.trigger_origin === 'user' || row.trigger_origin === 'internal'
            ? { triggerOrigin: row.trigger_origin }
            : {}),
          ...(row.start_hook_state === 'pending' ||
          row.start_hook_state === 'accepted' ||
          row.start_hook_state === 'rejected'
            ? { startHookState: row.start_hook_state }
            : {}),
        })
      }
      return updated
    })

    return runTx()
  }

  async queryMetrics(options: QueryMetricsOptions = {}): Promise<QueryMetricsResult> {
    const db = this.getDb()
    const topSkillsLimit =
      typeof options.topSkillsLimit === 'number' && options.topSkillsLimit > 0
        ? options.topSkillsLimit
        : 10
    const topModelsLimit =
      typeof options.topModelsLimit === 'number' && options.topModelsLimit > 0
        ? options.topModelsLimit
        : 10

    const { whereSql: turnWhereSql, params: turnParams } = this.buildTurnFilter(options)
    const { whereSql: skillWhereSql, params: skillParams } = this.buildSkillFilter(options)

    // Summary calculation
    const summary = this.calculateAggregateMetrics(
      db,
      turnWhereSql,
      turnParams,
      skillWhereSql,
      skillParams,
      topSkillsLimit,
      topModelsLimit,
    )

    let buckets: GranularBucketMetrics[] | undefined = undefined
    if (options.timeGranularity && options.timeGranularity !== 'all') {
      buckets = this.calculateGranularBuckets(
        db,
        options.timeGranularity,
        turnWhereSql,
        turnParams,
        skillWhereSql,
        skillParams,
        topSkillsLimit,
        topModelsLimit,
      )
    }

    let groups: GroupedMetricsItem[] | undefined = undefined
    if (options.groupByProject) {
      groups = this.calculateGroups(
        db,
        'project',
        options,
        turnWhereSql,
        turnParams,
        skillWhereSql,
        skillParams,
        topSkillsLimit,
        topModelsLimit,
      )
    } else if (options.groupByModel) {
      groups = this.calculateGroups(
        db,
        'model',
        options,
        turnWhereSql,
        turnParams,
        skillWhereSql,
        skillParams,
        topSkillsLimit,
        topModelsLimit,
      )
    }

    return {
      summary,
      ...(buckets !== undefined ? { buckets } : {}),
      ...(groups !== undefined ? { groups } : {}),
    }
  }

  private calculateGroups(
    db: DatabaseType,
    groupType: 'project' | 'model',
    options: QueryMetricsOptions,
    turnWhereSql: string,
    turnParams: any[],
    skillWhereSql: string,
    skillParams: any[],
    topSkillsLimit: number,
    topModelsLimit: number = 10,
  ): GroupedMetricsItem[] {
    const column = groupType === 'project' ? 'project_id' : 'model_id'
    const defaultVal = groupType === 'project' ? 'unassigned' : 'unknown'

    const distinctQuery = `
      SELECT DISTINCT COALESCE(NULLIF(${column}, ''), '${defaultVal}') as group_key
      FROM usage_metrics
      ${turnWhereSql}
      UNION
      SELECT DISTINCT COALESCE(NULLIF(${column}, ''), '${defaultVal}') as group_key
      FROM skill_invocations
      ${skillWhereSql}
      ORDER BY group_key ASC
    `

    const distinctRows = this.getStatement(distinctQuery)
      .all(...turnParams, ...skillParams) as Array<{ group_key: string }>

    const groups: GroupedMetricsItem[] = []

    for (const row of distinctRows) {
      const groupKey = row.group_key
      if (!groupKey) continue

      const { whereSql: groupTurnWhereSql, params: groupTurnParams } = this.buildTurnFilter(
        options,
        { groupType, groupKey },
      )
      const { whereSql: groupSkillWhereSql, params: groupSkillParams } = this.buildSkillFilter(
        options,
        { groupType, groupKey },
      )

      const groupSummary = this.calculateAggregateMetrics(
        db,
        groupTurnWhereSql,
        groupTurnParams,
        groupSkillWhereSql,
        groupSkillParams,
        topSkillsLimit,
        topModelsLimit,
      )

      let groupBuckets: GranularBucketMetrics[] | undefined = undefined
      if (options.timeGranularity && options.timeGranularity !== 'all') {
        groupBuckets = this.calculateGranularBuckets(
          db,
          options.timeGranularity,
          groupTurnWhereSql,
          groupTurnParams,
          groupSkillWhereSql,
          groupSkillParams,
          topSkillsLimit,
          topModelsLimit,
        )
      }

      groups.push({
        groupKey,
        summary: groupSummary,
        ...(groupBuckets !== undefined ? { buckets: groupBuckets } : {}),
      })
    }

    return groups
  }

  private calculateAggregateMetrics(
    db: DatabaseType,
    turnWhereSql: string,
    turnParams: any[],
    skillWhereSql: string,
    skillParams: any[],
    topSkillsLimit: number,
    topModelsLimit: number = 10,
  ): AggregateMetrics {
    // 1. Turn stats
    const turnStatsRow = this.getStatement(`
        SELECT
          COALESCE(SUM(is_chat), 0) as total_chats,
          COUNT(*) as total_usage_records,
          COALESCE(SUM(tokens_input), 0) as total_tokens_input,
          COALESCE(SUM(tokens_output), 0) as total_tokens_output,
          COALESCE(SUM(tokens_cache_read), 0) as total_tokens_cache_read,
          COALESCE(SUM(tokens_cache_write), 0) as total_tokens_cache_write,
          COALESCE(SUM(tokens_reasoning), 0) as total_tokens_reasoning,
          COALESCE(SUM(tokens_total), 0) as total_tokens,
          COALESCE(SUM(cost_total), 0.0) as total_cost,
          COALESCE(MAX(duration_ms), 0) as max_task_duration_ms,
          COALESCE(SUM(CASE WHEN speed = 'fast' THEN 1 ELSE 0 END), 0) as fast_mode_count
        FROM usage_metrics
        ${turnWhereSql}
      `)
      .get(...turnParams) as
      | {
          total_chats: number
          total_usage_records: number
          total_tokens_input: number
          total_tokens_output: number
          total_tokens_cache_read: number
          total_tokens_cache_write: number
          total_tokens_reasoning: number
          total_tokens: number
          total_cost: number
          max_task_duration_ms: number
          fast_mode_count: number
        }
      | undefined

    const totalChats = Number(turnStatsRow?.total_chats) || 0
    const totalUsageRecords = Number(turnStatsRow?.total_usage_records) || 0
    const totalTokens = Number(turnStatsRow?.total_tokens) || 0
    const tokensInput = Number(turnStatsRow?.total_tokens_input) || 0
    const tokensOutput = Number(turnStatsRow?.total_tokens_output) || 0
    const tokensCacheRead = Number(turnStatsRow?.total_tokens_cache_read) || 0
    const tokensCacheWrite = Number(turnStatsRow?.total_tokens_cache_write) || 0
    const tokensReasoning = Number(turnStatsRow?.total_tokens_reasoning) || 0
    const totalCost = Number(Number(turnStatsRow?.total_cost || 0).toFixed(6))
    const maxTaskDurationMs = Number(turnStatsRow?.max_task_duration_ms) || 0
    const fastCount = Number(turnStatsRow?.fast_mode_count) || 0
    const fastPercentage =
      totalChats > 0 ? Number(((fastCount / totalChats) * 100).toFixed(2)) : 0

    // 2. Top reasoning effort
    let topReasoningEffort: { level: string; count: number; percentage: number } | null = null
    if (totalChats > 0) {
      const reasoningWhere = turnWhereSql
        ? `${turnWhereSql} AND is_chat = 1 AND reasoning_effort IS NOT NULL AND TRIM(reasoning_effort) != ''`
        : `WHERE is_chat = 1 AND reasoning_effort IS NOT NULL AND TRIM(reasoning_effort) != ''`

      const topReasoningRow = this.getStatement(`
          SELECT
            reasoning_effort as level,
            COUNT(*) as count
          FROM usage_metrics
          ${reasoningWhere}
          GROUP BY reasoning_effort
          ORDER BY count DESC, level ASC
          LIMIT 1
        `)
        .get(...turnParams) as { level: string; count: number } | undefined

      if (topReasoningRow) {
        const rCount = Number(topReasoningRow.count)
        topReasoningEffort = {
          level: topReasoningRow.level,
          count: rCount,
          percentage: Number(((rCount / totalChats) * 100).toFixed(2)),
        }
      }
    }

    // 3. Streak calculation
    const dateRows = this.getStatement(`
        SELECT DISTINCT
          strftime('%Y-%m-%d', started_at / 1000, 'unixepoch', 'localtime') as active_date
        FROM usage_metrics
        ${turnWhereSql ? `${turnWhereSql} AND is_chat = 1` : 'WHERE is_chat = 1'}
        ORDER BY active_date ASC
      `)
      .all(...turnParams) as Array<{ active_date: string }>

    const activeDates = dateRows.map((r) => r.active_date).filter(Boolean)
    const streaks = computeStreaks(activeDates)

    // 4. Skills summary
    const skillStatsRow = this.getStatement(`
        SELECT
          COUNT(DISTINCT skill_name) as unique_skills_count,
          COUNT(*) as total_skill_invocations
        FROM skill_invocations
        ${skillWhereSql}
      `)
      .get(...skillParams) as
      | { unique_skills_count: number; total_skill_invocations: number }
      | undefined

    const uniqueSkillsCount = Number(skillStatsRow?.unique_skills_count) || 0
    const totalSkillInvocations = Number(skillStatsRow?.total_skill_invocations) || 0

    // 5. Top skills
    const topSkillsRows = this.getStatement(`
        SELECT
          skill_name as name,
          COUNT(*) as count
        FROM skill_invocations
        ${skillWhereSql}
        GROUP BY skill_name
        ORDER BY count DESC, name ASC
        LIMIT ?
      `)
      .all(...skillParams, topSkillsLimit) as Array<{ name: string; count: number }>

    const topSkills = topSkillsRows.map((r) => ({
      name: r.name,
      count: Number(r.count),
    }))

    // 6. Top models
    const topModelsRows = this.getStatement(`
        SELECT
          COALESCE(NULLIF(TRIM(model_id), ''), 'unknown') as model_id,
          COUNT(*) as count,
          COALESCE(SUM(tokens_total), 0) as total_tokens
        FROM usage_metrics
        ${turnWhereSql}
        GROUP BY COALESCE(NULLIF(TRIM(model_id), ''), 'unknown')
        ORDER BY count DESC, total_tokens DESC, model_id ASC
        LIMIT ?
      `)
      .all(...turnParams, topModelsLimit) as Array<{
        model_id: string
        count: number
        total_tokens: number
      }>

    const topModels = topModelsRows.map((r) => {
      const count = Number(r.count)
      return {
        modelId: r.model_id,
        count,
        totalTokens: Number(r.total_tokens),
        percentage:
          totalUsageRecords > 0
            ? Number(((count / totalUsageRecords) * 100).toFixed(1))
            : 0,
      }
    })

    return {
      totalTokens,
      totalTokensBreakdown: {
        input: tokensInput,
        output: tokensOutput,
        cacheRead: tokensCacheRead,
        cacheWrite: tokensCacheWrite,
        reasoning: tokensReasoning,
      },
      totalCost,
      maxTaskDurationMs,
      currentStreakDays: streaks.currentStreakDays,
      longestStreakDays: streaks.longestStreakDays,
      fastMode: {
        count: fastCount,
        percentage: fastPercentage,
      },
      topReasoningEffort,
      uniqueSkillsCount,
      totalSkillInvocations,
      totalChats,
      topSkills,
      topModels,
    }
  }

  private calculateGranularBuckets(
    db: DatabaseType,
    granularity: MetricTimeGranularity,
    turnWhereSql: string,
    turnParams: any[],
    skillWhereSql: string,
    skillParams: any[],
    topSkillsLimit: number,
    topModelsLimit: number = 10,
  ): GranularBucketMetrics[] {
    const strftimePattern = GRANULARITY_FORMATS[granularity]
    if (!strftimePattern) {
      return []
    }

    // 1. Group turns by bucketKey
    const bucketTurnRows = this.getStatement(`
        SELECT
          strftime('${strftimePattern}', started_at / 1000, 'unixepoch', 'localtime') as bucket_key,
          COALESCE(SUM(is_chat), 0) as total_chats,
          COUNT(*) as total_usage_records,
          COALESCE(SUM(tokens_input), 0) as total_tokens_input,
          COALESCE(SUM(tokens_output), 0) as total_tokens_output,
          COALESCE(SUM(tokens_cache_read), 0) as total_tokens_cache_read,
          COALESCE(SUM(tokens_cache_write), 0) as total_tokens_cache_write,
          COALESCE(SUM(tokens_reasoning), 0) as total_tokens_reasoning,
          COALESCE(SUM(tokens_total), 0) as total_tokens,
          COALESCE(SUM(cost_total), 0.0) as total_cost,
          COALESCE(MAX(duration_ms), 0) as max_task_duration_ms,
          COALESCE(SUM(CASE WHEN speed = 'fast' THEN 1 ELSE 0 END), 0) as fast_mode_count,
          MIN(started_at) as min_started_at,
          MAX(completed_at) as max_completed_at
        FROM usage_metrics
        ${turnWhereSql}
        GROUP BY bucket_key
        ORDER BY bucket_key ASC
      `)
      .all(...turnParams) as Array<{
        bucket_key: string
        total_chats: number
        total_usage_records: number
        total_tokens_input: number
        total_tokens_output: number
        total_tokens_cache_read: number
        total_tokens_cache_write: number
        total_tokens_reasoning: number
        total_tokens: number
        total_cost: number
        max_task_duration_ms: number
        fast_mode_count: number
        min_started_at: number
        max_completed_at: number
      }>

    // 2. Reasoning effort per bucket
    const reasoningWhere = turnWhereSql
      ? `${turnWhereSql} AND is_chat = 1 AND reasoning_effort IS NOT NULL AND TRIM(reasoning_effort) != ''`
      : `WHERE is_chat = 1 AND reasoning_effort IS NOT NULL AND TRIM(reasoning_effort) != ''`

    const bucketReasoningRows = this.getStatement(`
        SELECT
          strftime('${strftimePattern}', started_at / 1000, 'unixepoch', 'localtime') as bucket_key,
          reasoning_effort as level,
          COUNT(*) as count
        FROM usage_metrics
        ${reasoningWhere}
        GROUP BY bucket_key, reasoning_effort
        ORDER BY bucket_key ASC, count DESC, level ASC
      `)
      .all(...turnParams) as Array<{
        bucket_key: string
        level: string
        count: number
      }>

    const bucketTopReasoningMap = new Map<string, { level: string; count: number }>()
    for (const row of bucketReasoningRows) {
      if (row.bucket_key && !bucketTopReasoningMap.has(row.bucket_key)) {
        bucketTopReasoningMap.set(row.bucket_key, {
          level: row.level,
          count: Number(row.count),
        })
      }
    }

    // 3. Active dates per bucket
    const bucketDateRows = this.getStatement(`
        SELECT DISTINCT
          strftime('${strftimePattern}', started_at / 1000, 'unixepoch', 'localtime') as bucket_key,
          strftime('%Y-%m-%d', started_at / 1000, 'unixepoch', 'localtime') as active_date
        FROM usage_metrics
        ${turnWhereSql ? `${turnWhereSql} AND is_chat = 1` : 'WHERE is_chat = 1'}
        ORDER BY bucket_key ASC, active_date ASC
      `)
      .all(...turnParams) as Array<{
        bucket_key: string
        active_date: string
      }>

    const bucketDatesMap = new Map<string, string[]>()
    for (const row of bucketDateRows) {
      if (!row.bucket_key) continue
      if (!bucketDatesMap.has(row.bucket_key)) {
        bucketDatesMap.set(row.bucket_key, [])
      }
      bucketDatesMap.get(row.bucket_key)!.push(row.active_date)
    }

    // 4. Skills summary per bucket
    const bucketSkillStatsRows = this.getStatement(`
        SELECT
          strftime('${strftimePattern}', invoked_at / 1000, 'unixepoch', 'localtime') as bucket_key,
          COUNT(DISTINCT skill_name) as unique_skills_count,
          COUNT(*) as total_skill_invocations,
          MIN(invoked_at) as min_invoked_at,
          MAX(invoked_at) as max_invoked_at
        FROM skill_invocations
        ${skillWhereSql}
        GROUP BY bucket_key
        ORDER BY bucket_key ASC
      `)
      .all(...skillParams) as Array<{
        bucket_key: string
        unique_skills_count: number
        total_skill_invocations: number
        min_invoked_at: number
        max_invoked_at: number
      }>

    const bucketSkillStatsMap = new Map<
      string,
      {
        uniqueSkillsCount: number
        totalSkillInvocations: number
        minInvokedAt: number
        maxInvokedAt: number
      }
    >()

    for (const row of bucketSkillStatsRows) {
      if (!row.bucket_key) continue
      bucketSkillStatsMap.set(row.bucket_key, {
        uniqueSkillsCount: Number(row.unique_skills_count) || 0,
        totalSkillInvocations: Number(row.total_skill_invocations) || 0,
        minInvokedAt: Number(row.min_invoked_at) || 0,
        maxInvokedAt: Number(row.max_invoked_at) || 0,
      })
    }

    // 5. Top skills per bucket
    const bucketTopSkillRows = this.getStatement(`
        SELECT
          strftime('${strftimePattern}', invoked_at / 1000, 'unixepoch', 'localtime') as bucket_key,
          skill_name as name,
          COUNT(*) as count
        FROM skill_invocations
        ${skillWhereSql}
        GROUP BY bucket_key, skill_name
        ORDER BY bucket_key ASC, count DESC, name ASC
      `)
      .all(...skillParams) as Array<{
        bucket_key: string
        name: string
        count: number
      }>

    const bucketTopSkillsMap = new Map<string, Array<{ name: string; count: number }>>()
    for (const row of bucketTopSkillRows) {
      if (!row.bucket_key) continue
      if (!bucketTopSkillsMap.has(row.bucket_key)) {
        bucketTopSkillsMap.set(row.bucket_key, [])
      }
      const list = bucketTopSkillsMap.get(row.bucket_key)!
      if (list.length < topSkillsLimit) {
        list.push({ name: row.name, count: Number(row.count) })
      }
    }

    const turnMap = new Map(bucketTurnRows.map((r) => [r.bucket_key, r]))

    // 6. Top models per bucket
    const bucketTopModelRows = this.getStatement(`
        SELECT
          strftime('${strftimePattern}', started_at / 1000, 'unixepoch', 'localtime') as bucket_key,
          COALESCE(NULLIF(TRIM(model_id), ''), 'unknown') as model_id,
          COUNT(*) as count,
          COALESCE(SUM(tokens_total), 0) as total_tokens
        FROM usage_metrics
        ${turnWhereSql}
        GROUP BY bucket_key, COALESCE(NULLIF(TRIM(model_id), ''), 'unknown')
        ORDER BY bucket_key ASC, count DESC, total_tokens DESC, model_id ASC
      `)
      .all(...turnParams) as Array<{
        bucket_key: string
        model_id: string
        count: number
        total_tokens: number
      }>

    const bucketTopModelsMap = new Map<
      string,
      Array<{ modelId: string; count: number; totalTokens: number; percentage: number }>
    >()
    for (const row of bucketTopModelRows) {
      if (!row.bucket_key) continue
      if (!bucketTopModelsMap.has(row.bucket_key)) {
        bucketTopModelsMap.set(row.bucket_key, [])
      }
      const list = bucketTopModelsMap.get(row.bucket_key)!
      if (list.length < topModelsLimit) {
        const turnData = turnMap.get(row.bucket_key)
        const bUsageRecords = Number(turnData?.total_usage_records) || 0
        const count = Number(row.count)
        list.push({
          modelId: row.model_id,
          count,
          totalTokens: Number(row.total_tokens),
          percentage:
            bUsageRecords > 0
              ? Number(((count / bUsageRecords) * 100).toFixed(1))
              : 0,
        })
      }
    }

    // 7. Merge all bucket keys
    const allBucketKeysSet = new Set<string>()
    for (const t of bucketTurnRows) {
      if (t.bucket_key) allBucketKeysSet.add(t.bucket_key)
    }
    for (const s of bucketSkillStatsRows) {
      if (s.bucket_key) allBucketKeysSet.add(s.bucket_key)
    }

    const sortedBucketKeys = Array.from(allBucketKeysSet).sort()

    const buckets: GranularBucketMetrics[] = []
    for (const bKey of sortedBucketKeys) {
      const turnData = turnMap.get(bKey)
      const skillData = bucketSkillStatsMap.get(bKey)

      const bTotalChats = Number(turnData?.total_chats) || 0
      const bTotalTokens = Number(turnData?.total_tokens) || 0
      const bTokensInput = Number(turnData?.total_tokens_input) || 0
      const bTokensOutput = Number(turnData?.total_tokens_output) || 0
      const bTokensCacheRead = Number(turnData?.total_tokens_cache_read) || 0
      const bTokensCacheWrite = Number(turnData?.total_tokens_cache_write) || 0
      const bTokensReasoning = Number(turnData?.total_tokens_reasoning) || 0
      const bTotalCost = Number(Number(turnData?.total_cost || 0).toFixed(6))
      const bMaxDuration = Number(turnData?.max_task_duration_ms) || 0
      const bFastCount = Number(turnData?.fast_mode_count) || 0
      const bFastPct =
        bTotalChats > 0 ? Number(((bFastCount / bTotalChats) * 100).toFixed(2)) : 0

      let bTopReasoning: { level: string; count: number; percentage: number } | null = null
      const topR = bucketTopReasoningMap.get(bKey)
      if (topR && bTotalChats > 0) {
        bTopReasoning = {
          level: topR.level,
          count: topR.count,
          percentage: Number(((topR.count / bTotalChats) * 100).toFixed(2)),
        }
      }

      const bDates = bucketDatesMap.get(bKey) || []
      const bStreaks = computeStreaks(bDates)

      const bUniqueSkills = skillData?.uniqueSkillsCount ?? 0
      const bTotalSkillInvocations = skillData?.totalSkillInvocations ?? 0
      const bTopSkills = bucketTopSkillsMap.get(bKey) || []

      let startTimeMs = 0
      let endTimeMs = 0

      const hasTurnTime = turnData && typeof turnData.min_started_at === 'number'
      const hasSkillTime =
        skillData && typeof skillData.minInvokedAt === 'number' && skillData.minInvokedAt > 0

      if (hasTurnTime && hasSkillTime) {
        startTimeMs = Math.min(turnData!.min_started_at, skillData!.minInvokedAt)
        endTimeMs = Math.max(turnData!.max_completed_at, skillData!.maxInvokedAt)
      } else if (hasTurnTime) {
        startTimeMs = turnData!.min_started_at
        endTimeMs = turnData!.max_completed_at
      } else if (hasSkillTime) {
        startTimeMs = skillData!.minInvokedAt
        endTimeMs = skillData!.maxInvokedAt
      }

      buckets.push({
        bucketKey: bKey,
        startTimeMs,
        endTimeMs,
        metrics: {
          totalTokens: bTotalTokens,
          totalTokensBreakdown: {
            input: bTokensInput,
            output: bTokensOutput,
            cacheRead: bTokensCacheRead,
            cacheWrite: bTokensCacheWrite,
            reasoning: bTokensReasoning,
          },
          totalCost: bTotalCost,
          maxTaskDurationMs: bMaxDuration,
          currentStreakDays: bStreaks.currentStreakDays,
          longestStreakDays: bStreaks.longestStreakDays,
          fastMode: {
            count: bFastCount,
            percentage: bFastPct,
          },
          topReasoningEffort: bTopReasoning,
          uniqueSkillsCount: bUniqueSkills,
          totalSkillInvocations: bTotalSkillInvocations,
          totalChats: bTotalChats,
          topSkills: bTopSkills,
          topModels: bucketTopModelsMap.get(bKey) || [],
        },
      })
    }

    return buckets
  }

  private buildTurnFilter(
    options: QueryMetricsOptions,
    ctx?: { groupType?: 'project' | 'model'; groupKey?: string },
  ): { whereSql: string; params: any[] } {
    const conditions: string[] = []
    const params: any[] = []

    if (
      options.timeRange &&
      Array.isArray(options.timeRange) &&
      options.timeRange.length === 2 &&
      typeof options.timeRange[0] === 'number' &&
      typeof options.timeRange[1] === 'number'
    ) {
      conditions.push('started_at >= ? AND started_at <= ?')
      params.push(options.timeRange[0], options.timeRange[1])
    }

    if (options.subAgentMode === 'main_only') {
      conditions.push('is_subagent = 0')
    } else if (options.subAgentMode === 'subagent_only') {
      conditions.push('is_subagent = 1')
    } else if (options.subAgentMode === 'session_id') {
      if (options.sessionId && options.sessionId.trim()) {
        conditions.push('(session_id = ? OR parent_session_id = ?)')
        params.push(options.sessionId.trim(), options.sessionId.trim())
      } else {
        conditions.push('1 = 0')
      }
    } else if (options.sessionId && options.sessionId.trim()) {
      conditions.push('(session_id = ? OR parent_session_id = ?)')
      params.push(options.sessionId.trim(), options.sessionId.trim())
    }

    if (ctx?.groupType === 'project') {
      if (ctx.groupKey === 'unassigned') {
        conditions.push("(project_id IS NULL OR project_id = '' OR project_id = 'unassigned')")
      } else if (ctx.groupKey !== undefined) {
        conditions.push('project_id = ?')
        params.push(ctx.groupKey)
      }
      if (typeof options.modelId === 'string' && options.modelId.trim()) {
        conditions.push('model_id = ?')
        params.push(options.modelId.trim())
      }
    } else if (ctx?.groupType === 'model') {
      if (ctx.groupKey === 'unknown') {
        conditions.push("(model_id IS NULL OR model_id = '' OR model_id = 'unknown')")
      } else if (ctx.groupKey !== undefined) {
        conditions.push('model_id = ?')
        params.push(ctx.groupKey)
      }
      if (typeof options.projectId === 'string' && options.projectId.trim()) {
        conditions.push('project_id = ?')
        params.push(options.projectId.trim())
      }
    } else {
      if (typeof options.projectId === 'string' && options.projectId.trim()) {
        conditions.push('project_id = ?')
        params.push(options.projectId.trim())
      }
      if (typeof options.modelId === 'string' && options.modelId.trim()) {
        conditions.push('model_id = ?')
        params.push(options.modelId.trim())
      }
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    return { whereSql, params }
  }

  private buildSkillFilter(
    options: QueryMetricsOptions,
    ctx?: { groupType?: 'project' | 'model'; groupKey?: string },
  ): { whereSql: string; params: any[] } {
    const conditions: string[] = []
    const params: any[] = []

    if (
      options.timeRange &&
      Array.isArray(options.timeRange) &&
      options.timeRange.length === 2 &&
      typeof options.timeRange[0] === 'number' &&
      typeof options.timeRange[1] === 'number'
    ) {
      conditions.push('invoked_at >= ? AND invoked_at <= ?')
      params.push(options.timeRange[0], options.timeRange[1])
    }

    if (options.subAgentMode === 'main_only') {
      conditions.push('session_id IN (SELECT id FROM sessions WHERE is_subagent = 0)')
    } else if (options.subAgentMode === 'subagent_only') {
      conditions.push('session_id IN (SELECT id FROM sessions WHERE is_subagent = 1)')
    } else if (options.subAgentMode === 'session_id') {
      if (options.sessionId && options.sessionId.trim()) {
        conditions.push(
          'session_id IN (SELECT id FROM sessions WHERE id = ? OR parent_session_id = ?)',
        )
        params.push(options.sessionId.trim(), options.sessionId.trim())
      } else {
        conditions.push('1 = 0')
      }
    } else if (options.sessionId && options.sessionId.trim()) {
      conditions.push(
        'session_id IN (SELECT id FROM sessions WHERE id = ? OR parent_session_id = ?)',
      )
      params.push(options.sessionId.trim(), options.sessionId.trim())
    }

    if (ctx?.groupType === 'project') {
      if (ctx.groupKey === 'unassigned') {
        conditions.push("(project_id IS NULL OR project_id = '' OR project_id = 'unassigned')")
      } else if (ctx.groupKey !== undefined) {
        conditions.push('project_id = ?')
        params.push(ctx.groupKey)
      }
      if (typeof options.modelId === 'string' && options.modelId.trim()) {
        conditions.push('model_id = ?')
        params.push(options.modelId.trim())
      }
    } else if (ctx?.groupType === 'model') {
      if (ctx.groupKey === 'unknown') {
        conditions.push("(model_id IS NULL OR model_id = '' OR model_id = 'unknown')")
      } else if (ctx.groupKey !== undefined) {
        conditions.push('model_id = ?')
        params.push(ctx.groupKey)
      }
      if (typeof options.projectId === 'string' && options.projectId.trim()) {
        conditions.push('project_id = ?')
        params.push(options.projectId.trim())
      }
    } else {
      if (typeof options.projectId === 'string' && options.projectId.trim()) {
        conditions.push('project_id = ?')
        params.push(options.projectId.trim())
      }
      if (typeof options.modelId === 'string' && options.modelId.trim()) {
        conditions.push('model_id = ?')
        params.push(options.modelId.trim())
      }
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    return { whereSql, params }
  }

  private backfillSearchIndexBatch(limit: number, attemptedSessionIds = new Set<string>()): number {
    const db = this.getDb()
    this.getStatement(`
      DELETE FROM session_search_docs WHERE session_id IN (
        SELECT d.session_id FROM session_search_docs d
        JOIN sessions s ON s.id = d.session_id WHERE s.is_subagent != 0 OR s.parent_session_id IS NOT NULL
      )
    `).run()

    const sessions = this.getStatement(`
      SELECT s.id
      FROM sessions s
      LEFT JOIN session_search_docs d ON d.session_id = s.id
      WHERE s.is_subagent = 0 AND s.parent_session_id IS NULL
        AND (d.session_id IS NULL OR d.updated_at < s.updated_at
          OR d.has_unicode_case IS NULL OR d.has_unicode_case < 0)
      ORDER BY s.updated_at DESC
      LIMIT ?
    `).all(limit) as Array<{ id: string }>
    const pendingSessions = sessions.filter((session) => !attemptedSessionIds.has(session.id))
    if (pendingSessions.length === 0) return 0

    const backfillTx = db.transaction(() => {
      for (const session of pendingSessions) {
        attemptedSessionIds.add(session.id)
        const rows = this.getStatement(`
          SELECT payload_json FROM session_entries
          WHERE session_id = ? AND kind != 'toolResult' ORDER BY entry_index ASC
        `).all(session.id) as Array<{ payload_json: string }>
        const parsedEntries: unknown[] = []
        for (const row of rows) {
          try {
            parsedEntries.push(JSON.parse(row.payload_json))
          } catch {
            // Ignore corrupt JSON payloads during backfill.
          }
        }
        const searchText = extractSearchableSessionText(parsedEntries)
        this.getStatement(`
          INSERT INTO session_search_docs (session_id, updated_at, content_text, has_unicode_case)
          VALUES (?, COALESCE((SELECT updated_at FROM sessions WHERE id = ?), 0), ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            updated_at = excluded.updated_at,
            content_text = excluded.content_text,
            has_unicode_case = excluded.has_unicode_case
        `).run(session.id, session.id, searchText, hasNonAsciiCasedChars(searchText))
      }
    })
    backfillTx()
    return pendingSessions.length
  }

  private ensureSearchIndexBackfilled(): void {
    const attemptedSessionIds = new Set<string>()
    try {
      while (this.backfillSearchIndexBatch(100, attemptedSessionIds) > 0) {}
    } catch {
      // Read-only databases may not allow search index backfill.
    }
  }

  private scheduleSearchIndexBackfill(): void {
    if (process.env.VITEST || process.env.NODE_ENV === 'test' || this.dbPath === ':memory:' ||
      !this.db?.open || this.searchIndexBackfillTimer) return

    try {
      const pending = this.getStatement(`
        SELECT s.id FROM sessions s
        LEFT JOIN session_search_docs d ON d.session_id = s.id
        WHERE s.is_subagent = 0 AND s.parent_session_id IS NULL
          AND (d.session_id IS NULL OR d.updated_at < s.updated_at
            OR d.has_unicode_case IS NULL OR d.has_unicode_case < 0)
        LIMIT 1
      `).get()
      if (!pending) return

      this.searchIndexBackfillTimer = setTimeout(() => {
        this.searchIndexBackfillTimer = null
        if (!this.db?.open) return
        try {
          if (this.backfillSearchIndexBatch(25) > 0) {
            this.scheduleSearchIndexBackfill()
          }
        } catch {
          // Stop background backfill if the database cannot be written.
        }
      }, 20)
      this.searchIndexBackfillTimer.unref?.()
    } catch {
      // Search tables may be unavailable in a read-only legacy database.
    }
  }

  async search(
    query: string,
    limit: number = 50,
  ): Promise<SessionSearchResultItem[]> {
    const trimmed = query.trim()
    if (!trimmed) {
      return []
    }

    const results: SessionSearchResultItem[] = []
    const seenSessionIds = new Set<string>()

    // 1. Search in session titles (Title matches first)
    const titleStmt = this.getStatement(`
      SELECT id, project_id, branch, title, updated_at
      FROM sessions
      WHERE archived_at IS NULL AND is_subagent = 0 AND parent_session_id IS NULL
        AND cpa_icontains(title, ?) = 1
      ORDER BY updated_at DESC
      LIMIT ?
    `)
    const titleRows = titleStmt.all(trimmed, limit) as Array<{
      id: string
      project_id: string | null
      branch: string | null
      title: string
      updated_at: number
    }>

    for (const row of titleRows) {
      seenSessionIds.add(row.id)
      results.push({
        sessionId: row.id,
        title: row.title,
        projectId: row.project_id || undefined,
        branch: row.branch || undefined,
        updatedAt: row.updated_at,
        matchType: 'title',
      })
    }

    if (results.length >= limit) {
      return results.slice(0, limit)
    }

    // 2. Search indexed plain text without parsing session entry payloads.
    const searchTables = this.getStatement(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('session_search_docs', 'session_search_fts')
    `).all() as Array<{ name: string }>
    const hasSearchDocs = searchTables.some((table) => table.name === 'session_search_docs')
    const hasSearchFts = searchTables.some((table) => table.name === 'session_search_fts')
    const remainingLimit = limit - results.length
    type ContentSearchRow = {
      session_id: string
      project_id: string | null
      branch: string | null
      title: string
      updated_at: number
    }
    const contentMatches = new Map<string, SessionSearchResultItem>()
    const addContentMatch = (row: ContentSearchRow, text: string): boolean => {
      if (seenSessionIds.has(row.session_id) || contentMatches.has(row.session_id)) return false
      const snippet = extractSnippet(text, trimmed)
      if (!snippet) return false
      contentMatches.set(row.session_id, {
        sessionId: row.session_id,
        title: row.title,
        projectId: row.project_id || undefined,
        branch: row.branch || undefined,
        updatedAt: row.updated_at,
        matchType: 'content',
        snippet,
      })
      return true
    }

    let unindexedJoin = ''
    let unindexedCondition = ''
    let hasUnindexedSessions = true
    if (hasSearchDocs) {
      try {
        this.ensureSearchIndexBackfilled()
        const foldedQuery = foldSearchText(trimmed)
        const useFts = Array.from(foldedQuery).length >= 3 && hasSearchFts
        const unicodeCondition = 'd.has_unicode_case = 1 AND cpa_icontains(d.content_text, ?) = 1'
        const contentStmt = this.getStatement(useFts ? `
          SELECT s.id AS session_id, d.content_text, s.project_id, s.branch, s.title, s.updated_at
          FROM session_search_fts f
          JOIN session_search_docs d ON d.rowid = f.rowid
          JOIN sessions s ON s.id = d.session_id
          WHERE s.archived_at IS NULL AND s.is_subagent = 0 AND s.parent_session_id IS NULL
            AND d.updated_at >= s.updated_at AND f.content_text MATCH ?
          ORDER BY s.updated_at DESC
        ` : `
          SELECT s.id AS session_id, d.content_text, s.project_id, s.branch, s.title, s.updated_at
          FROM session_search_docs d
          JOIN sessions s ON s.id = d.session_id
          WHERE s.archived_at IS NULL AND s.is_subagent = 0 AND s.parent_session_id IS NULL
            AND d.updated_at >= s.updated_at
            AND (instr(lower(d.content_text), lower(?)) > 0 OR (${unicodeCondition}))
          ORDER BY s.updated_at DESC
        `)
        const ftsQuery = '"' + foldedQuery.replace(/"/g, '""') + '"'
        const searchParams = useFts ? [ftsQuery] : [foldedQuery, trimmed]
        const iter = contentStmt.iterate(...searchParams) as IterableIterator<ContentSearchRow & { content_text: string }>
        for (const row of iter) {
          addContentMatch(row, row.content_text)
          if (contentMatches.size >= remainingLimit) break
        }

        // Always merge Unicode matches before limiting, even when FTS already filled the limit.
        if (useFts) {
          const unicodeIter = this.getStatement(`
            SELECT s.id AS session_id, d.content_text, s.project_id, s.branch, s.title, s.updated_at
            FROM session_search_docs d
            JOIN sessions s ON s.id = d.session_id
            WHERE s.archived_at IS NULL AND s.is_subagent = 0 AND s.parent_session_id IS NULL
              AND d.updated_at >= s.updated_at AND ${unicodeCondition}
            ORDER BY s.updated_at DESC
          `).iterate(trimmed) as IterableIterator<ContentSearchRow & { content_text: string }>
          let unicodeMatches = 0
          for (const row of unicodeIter) {
            if (seenSessionIds.has(row.session_id)) continue
            addContentMatch(row, row.content_text)
            if (++unicodeMatches >= remainingLimit) break
          }
        }

        // Read-only legacy databases may have missing, stale, or unmigrated search documents.
        const pendingJoin = 'LEFT JOIN session_search_docs d ON d.session_id = s.id'
        const pendingCondition = `AND (d.session_id IS NULL OR d.updated_at < s.updated_at
          OR d.has_unicode_case IS NULL OR d.has_unicode_case < 0)`
        hasUnindexedSessions = Boolean(this.getStatement(`
          SELECT s.id FROM sessions s ${pendingJoin}
          WHERE s.archived_at IS NULL AND s.is_subagent = 0 AND s.parent_session_id IS NULL
            ${pendingCondition}
          LIMIT 1
        `).get())
        unindexedJoin = pendingJoin
        unindexedCondition = pendingCondition
      } catch {
        // Unsupported read-only search schemas must still search the original session entries.
      }
    }

    if (hasUnindexedSessions) {
      const iter = this.getStatement(`
        SELECT s.id AS session_id, se.payload_json, s.project_id, s.branch, s.title, s.updated_at
        FROM sessions s
        JOIN session_entries se ON se.session_id = s.id
        ${unindexedJoin}
        WHERE s.archived_at IS NULL AND s.is_subagent = 0 AND s.parent_session_id IS NULL
          AND se.kind != 'toolResult' ${unindexedCondition}
        ORDER BY s.updated_at DESC, se.entry_index ASC
      `).iterate() as IterableIterator<ContentSearchRow & { payload_json: string }>
      let fallbackMatches = 0
      for (const row of iter) {
        if (seenSessionIds.has(row.session_id) || contentMatches.has(row.session_id)) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(row.payload_json)
        } catch {
          // Ignore corrupt JSON payloads in legacy session entries.
          continue
        }
        if (addContentMatch(row, extractSearchableSessionText([parsed]))) fallbackMatches++
        if (fallbackMatches >= remainingLimit) break
      }
    }

    results.push(...[...contentMatches.values()].sort((a, b) => b.updatedAt - a.updatedAt))
    return results.slice(0, limit)
  }

  /**
   * Fast unfinished-task scan: inspects only the single trailing non-compaction
   * entry per active main session and any active (running/queued) subagents
   * without reading or deserializing full conversation histories.
   */
  async findUnfinished(): Promise<UnfinishedSessionScanResult> {
    const unfinishedSessionIds: string[] = []
    const fallbackSessionIds: string[] = []
    const activeSubAgents: SubAgentItem[] = []

    const sessionRows = this.getStatement(`
      SELECT
        s.id AS session_id,
        s.worktree_setup_json AS worktree_setup_json,
        e.kind AS last_kind,
        CASE
          WHEN e.kind IN ('user', 'toolResult') AND json_valid(e.payload_json) = 1
            THEN json_extract(e.payload_json, '$.id')
          ELSE NULL
        END AS fast_entry_id,
        CASE
          WHEN e.kind IN ('user', 'toolResult') AND json_valid(e.payload_json) = 1
            THEN json_extract(e.payload_json, '$.sessionId')
          ELSE NULL
        END AS fast_entry_session_id,
        CASE
          WHEN e.kind = 'toolResult' AND json_valid(e.payload_json) = 1
            THEN json_extract(e.payload_json, '$.toolCallId')
          ELSE NULL
        END AS fast_tool_call_id,
        CASE
          WHEN e.kind IS NULL THEN NULL
          WHEN e.kind IN ('user', 'toolResult') THEN NULL
          WHEN e.kind = 'assistant'
            AND json_valid(e.payload_json) = 1
            AND typeof(json_extract(e.payload_json, '$.id')) = 'text'
            AND json_extract(e.payload_json, '$.id') != ''
            AND typeof(json_extract(e.payload_json, '$.sessionId')) = 'text'
            AND json_extract(e.payload_json, '$.sessionId') != ''
            AND json_extract(e.payload_json, '$.status') IN ('done', 'aborted', 'error')
            AND json_extract(e.payload_json, '$.stopReason') IN ('stop', 'length', 'aborted', 'error')
            AND json_extract(e.payload_json, '$.errorMessage') IS NULL
            AND e.payload_json NOT LIKE '%"toolCall"%'
            AND e.payload_json NOT LIKE '%"tool_call"%'
          THEN NULL
          ELSE e.payload_json
        END AS last_payload_json
      FROM sessions s
      LEFT JOIN session_entries e
        ON e.id = (
          SELECT e2.id
          FROM session_entries e2
          WHERE e2.session_id = s.id AND e2.kind != 'compaction'
          ORDER BY e2.entry_index DESC
          LIMIT 1
        )
      WHERE s.is_subagent = 0
        AND s.archived_at IS NULL
    `).all() as Array<{
      session_id: string
      worktree_setup_json: string | null
      last_kind: string | null
      fast_entry_id: unknown
      fast_entry_session_id: unknown
      fast_tool_call_id: unknown
      last_payload_json: string | null
    }>

    for (const row of sessionRows) {
      const worktreeSetup = parseWorktreeSetup(row.worktree_setup_json)
      if (worktreeSetup && worktreeSetup.status === 'error') {
        continue
      }

      if (row.last_kind === null) {
        continue
      }

      if (row.last_kind === 'user') {
        if (
          typeof row.fast_entry_id === 'string' &&
          row.fast_entry_id.length > 0 &&
          typeof row.fast_entry_session_id === 'string' &&
          row.fast_entry_session_id.length > 0
        ) {
          unfinishedSessionIds.push(row.session_id)
        } else {
          fallbackSessionIds.push(row.session_id)
        }
        continue
      }

      if (row.last_kind === 'toolResult') {
        if (
          typeof row.fast_entry_id === 'string' &&
          row.fast_entry_id.length > 0 &&
          typeof row.fast_entry_session_id === 'string' &&
          row.fast_entry_session_id.length > 0 &&
          typeof row.fast_tool_call_id === 'string' &&
          row.fast_tool_call_id.length > 0
        ) {
          unfinishedSessionIds.push(row.session_id)
        } else {
          fallbackSessionIds.push(row.session_id)
        }
        continue
      }

      if (row.last_kind === 'assistant') {
        if (row.last_payload_json === null) {
          continue
        }
        let parsed: any
        try {
          parsed = JSON.parse(row.last_payload_json)
        } catch {
          fallbackSessionIds.push(row.session_id)
          continue
        }
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          parsed.kind !== 'assistant' ||
          typeof parsed.id !== 'string' ||
          parsed.id.length === 0 ||
          typeof parsed.sessionId !== 'string' ||
          parsed.sessionId.length === 0
        ) {
          fallbackSessionIds.push(row.session_id)
          continue
        }

        const rawStatus = parsed.status
        const status =
          rawStatus === 'streaming' ||
          rawStatus === 'done' ||
          rawStatus === 'error' ||
          rawStatus === 'aborted'
            ? rawStatus
            : 'done'
        const rawStopReason = parsed.stopReason
        const stopReason =
          rawStopReason === 'pending' ||
          rawStopReason === 'stop' ||
          rawStopReason === 'length' ||
          rawStopReason === 'toolUse' ||
          rawStopReason === 'error' ||
          rawStopReason === 'aborted'
            ? rawStopReason
            : status === 'aborted'
              ? 'aborted'
              : status === 'error'
                ? 'error'
                : status === 'streaming'
                  ? 'pending'
                  : 'stop'
        const errorMessage =
          typeof parsed.errorMessage === 'string' && parsed.errorMessage.length > 0
            ? parsed.errorMessage
            : undefined

        if (errorMessage === 'Interrupted by session restart') {
          unfinishedSessionIds.push(row.session_id)
          continue
        }
        if (status === 'aborted' || stopReason === 'aborted') {
          continue
        }
        if (status === 'streaming' || stopReason === 'pending') {
          unfinishedSessionIds.push(row.session_id)
          continue
        }
        const content = Array.isArray(parsed.content) ? parsed.content : []
        const hasToolCall = content.some((block: any) => {
          if (!block || typeof block !== 'object' || Array.isArray(block)) return false
          if (block.type !== 'toolCall' && block.type !== 'tool_call') return false
          if (typeof block.id !== 'string' || typeof block.name !== 'string') return false
          const normalizedId = block.id.split('|', 1)[0] ?? block.id
          return normalizedId.length > 0
        })
        if (hasToolCall) {
          unfinishedSessionIds.push(row.session_id)
          continue
        }
        if (status === 'error' || stopReason === 'error') {
          continue
        }
        if (status !== 'done') {
          unfinishedSessionIds.push(row.session_id)
        }
        continue
      }

      fallbackSessionIds.push(row.session_id)
    }

    const subAgentRows = this.getStatement(`
      SELECT
        sa.id, sa.session_id, sa.parent_session_id, sa.parent_tool_call_id,
        sa.name, sa.model_id, sa.reasoning_effort, sa.speed, sa.status,
        sa.color, sa.icon, sa.last_message, sa.error_message,
        sa.role_id, sa.role_name, sa.role_prompt, sa.depth, sa.parent_agent_id,
        sa.execution_mode, sa.trigger_origin, sa.start_hook_state,
        sa.completed_at, sa.paused_ms, sa.created_at, sa.updated_at
      FROM subagents sa
      LEFT JOIN sessions parent ON parent.id = sa.parent_session_id
      WHERE sa.status IN ('running', 'queued')
        AND (
          sa.parent_session_id IS NULL
          OR sa.parent_session_id = ''
          OR (parent.is_subagent = 0 AND parent.archived_at IS NULL)
        )
      ORDER BY sa.created_at ASC
    `).all() as Array<{
      id: string
      session_id: string
      parent_session_id: string
      parent_tool_call_id: string | null
      name: string
      model_id: string | null
      reasoning_effort: string | null
      speed: string | null
      status: string
      color: string | null
      icon: string | null
      last_message: string | null
      error_message: string | null
      role_id: string | null
      role_name: string | null
      role_prompt: string | null
      depth: number | null
      parent_agent_id: string | null
      execution_mode: string | null
      trigger_origin: string | null
      start_hook_state: string | null
      completed_at: number | null
      paused_ms: number | null
      created_at: number
      updated_at: number
    }>

    for (const row of subAgentRows) {
      activeSubAgents.push({
        id: row.id,
        name: row.name,
        color: row.color ?? undefined,
        icon: row.icon ?? undefined,
        parentSessionId: row.parent_session_id,
        sessionId: row.session_id,
        modelId: row.model_id ?? undefined,
        ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
        ...(row.speed ? { speed: row.speed } : {}),
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(typeof row.completed_at === 'number' ? { completedAt: row.completed_at } : {}),
        ...(typeof row.paused_ms === 'number' && row.paused_ms > 0 ? { pausedMs: row.paused_ms } : {}),
        ...(row.parent_tool_call_id ? { parentToolCallId: row.parent_tool_call_id } : {}),
        ...(row.last_message ? { lastMessage: row.last_message } : {}),
        ...(row.error_message ? { errorMessage: row.error_message } : {}),
        ...(row.role_id ? { roleId: row.role_id } : {}),
        ...(row.role_name ? { roleName: row.role_name } : {}),
        ...(row.role_prompt ? { rolePrompt: row.role_prompt } : {}),
        ...(typeof row.depth === 'number' ? { depth: row.depth } : {}),
        ...(row.parent_agent_id ? { parentAgentId: row.parent_agent_id } : {}),
        ...(row.execution_mode === 'async' || row.execution_mode === 'sync'
          ? { executionMode: row.execution_mode }
          : {}),
        ...(row.trigger_origin === 'user' || row.trigger_origin === 'internal'
          ? { triggerOrigin: row.trigger_origin }
          : {}),
        ...(row.start_hook_state === 'pending' ||
        row.start_hook_state === 'accepted' ||
        row.start_hook_state === 'rejected'
          ? { startHookState: row.start_hook_state }
          : {}),
      })
    }

    return {
      unfinishedSessionIds,
      fallbackSessionIds,
      activeSubAgents,
    }
  }

  getPluginStorage<T>(pluginId: string, namespaceVersion: number, key: string): T | undefined {
    if (!pluginId || typeof namespaceVersion !== 'number' || !key) return undefined
    const row = this.getStatement(
      'SELECT value_json FROM plugin_storage WHERE plugin_id = ? AND namespace_version = ? AND key = ?',
    ).get(pluginId, namespaceVersion, key) as { value_json: string } | undefined
    if (!row) return undefined
    try {
      return JSON.parse(row.value_json) as T
    } catch {
      return undefined
    }
  }

  setPluginStorage<T>(pluginId: string, namespaceVersion: number, key: string, value: T): void {
    if (!pluginId || typeof namespaceVersion !== 'number' || !key) return
    const now = Date.now()
    const valueJson = JSON.stringify(value)
    this.getStatement(`
      INSERT INTO plugin_storage (
        plugin_id, namespace_version, key, value_json, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?
      ) ON CONFLICT(plugin_id, namespace_version, key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `).run(pluginId, namespaceVersion, key, valueJson, now)
  }

  deletePluginStorage(pluginId: string, namespaceVersion: number, key: string): void {
    if (!pluginId || typeof namespaceVersion !== 'number' || !key) return
    this.getStatement(
      'DELETE FROM plugin_storage WHERE plugin_id = ? AND namespace_version = ? AND key = ?',
    ).run(pluginId, namespaceVersion, key)
  }

  listPluginStorageKeys(pluginId: string, namespaceVersion: number): string[] {
    if (!pluginId || typeof namespaceVersion !== 'number') return []
    const rows = this.getStatement(
      'SELECT key FROM plugin_storage WHERE plugin_id = ? AND namespace_version = ? ORDER BY key ASC',
    ).all(pluginId, namespaceVersion) as Array<{ key: string }>
    return rows.map((r) => r.key)
  }

  runTransaction<T>(fn: () => T): T {
    const db = this.getDb()
    return db.transaction(fn)()
  }

  close(): void {
    if (this.searchIndexBackfillTimer) {
      clearTimeout(this.searchIndexBackfillTimer)
      this.searchIndexBackfillTimer = null
    }
    if (this.db) {
      try {
        this.statementCache.clear()
        if (this.db.open) {
          if (this.dbPath !== ':memory:') {
            try {
              this.db.pragma('wal_checkpoint(TRUNCATE)')
            } catch {
              // Ignore WAL checkpoint error during close
            }
          }
          this.db.close()
        }
      } catch {
        // Ignore close errors
      } finally {
        this.db = null
        this.statementCache.clear()
      }
    }
  }

  private extractTitleFromEntries(entries: any[]): string | null {
    for (const entry of entries) {
      if (entry && (entry.kind === 'user' || entry.type === 'user')) {
        if (typeof entry.text === 'string' && entry.text.trim()) {
          return entry.text.trim().slice(0, 80)
        }
        if (Array.isArray(entry.content)) {
          for (const item of entry.content) {
            if (item && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
              return item.text.trim().slice(0, 80)
            }
          }
        }
      }
    }
    return null
  }

  private extractTurnsFromEntries(
    entries: any[],
    continuesTurn = false,
  ): Array<{ userEntry: any; entries: any[] }> {
    const turns: Array<{ userEntry: any; entries: any[] }> = []
    let currentTurn: { userEntry: any; entries: any[] } | null = null
    if (continuesTurn) {
        currentTurn = { userEntry: undefined, entries: [] }
        turns.push(currentTurn)
    }

    for (const entry of entries) {
      if (entry && (entry.kind === 'user' || entry.type === 'user')) {
        currentTurn = { userEntry: entry, entries: [entry] }
        turns.push(currentTurn)
      } else if (currentTurn) {
        currentTurn.entries.push(entry)
      } else if (entry && (entry.kind === 'compaction' || entry.type === 'compaction')) {
        currentTurn = { userEntry: entry, entries: [entry] }
        turns.push(currentTurn)
      }
    }

    return turns
  }

  private extractSkillsFromTurn(userEntry: any, turnEntries: any[], prior?: string[]): string[] {
    const skills = new Set<string>(prior)

    // Source A: User Entry text
    const userTexts: string[] = []
    if (typeof userEntry?.text === 'string') {
      userTexts.push(userEntry.text)
    }
    if (Array.isArray(userEntry?.content)) {
      for (const block of userEntry.content) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          userTexts.push(block.text)
        }
      }
    }

    if (Array.isArray(userEntry?.skillReferences)) {
      const text = userTexts[0] ?? ''
      for (const ref of userEntry.skillReferences) {
        if (typeof ref?.start === 'number' && typeof ref.name === 'string' &&
            text.startsWith(`$${ref.name}`, ref.start)) skills.add(ref.name)
      }
    } else {
      for (const text of userTexts) {
        const dollarMatches = Array.from(text.matchAll(/\$([a-zA-Z0-9_-]+)/g))
      for (const match of dollarMatches) {
        const name = match[1]
        if (name && !/^\d+$/.test(name)) {
          skills.add(name)
        }
      }

        const slashMatches = Array.from(text.matchAll(/\/skill:([a-zA-Z0-9_-]+)/g))
        for (const match of slashMatches) {
          const name = match[1]
          if (name) {
            skills.add(name)
          }
        }
      }
    }

    // Source B: Assistant Tool Calls
    for (const entry of turnEntries) {
      if (!entry) continue
      if (Array.isArray(entry.content)) {
        for (const block of entry.content) {
          if (!block) continue
          const isToolCall = block.type === 'toolCall' || block.type === 'tool_call'
          if (isToolCall) {
            const toolName = block.name || block.toolName || block.tool_name
            if (toolName === 'read') {
              let args = block.arguments ?? block.args
              if (typeof args === 'string') {
                if (args.toLowerCase().includes('.md')) {
                  try {
                    args = JSON.parse(args)
                  } catch {
                    args = null
                  }
                } else {
                  args = null
                }
              }
              const filePath = args?.path || args?.filePath || args?.file_path
              if (typeof filePath === 'string') {
                const skillName = this.extractSkillFromPath(filePath)
                if (skillName) {
                  skills.add(skillName)
                }
              }
            }
          }
        }
      }

      const rawToolCalls = Array.isArray(entry.toolCalls)
        ? entry.toolCalls
        : Array.isArray(entry.tool_calls)
          ? entry.tool_calls
          : []

      for (const tc of rawToolCalls) {
        if (!tc) continue
        const toolName = tc.name || tc.toolName || tc.function?.name
        if (toolName === 'read') {
          let args = tc.arguments ?? tc.args ?? tc.function?.arguments
          if (typeof args === 'string') {
            if (args.toLowerCase().includes('.md')) {
              try {
                args = JSON.parse(args)
              } catch {
                args = null
              }
            } else {
              args = null
            }
          }
          const filePath = args?.path || args?.filePath || args?.file_path
          if (typeof filePath === 'string') {
            const skillName = this.extractSkillFromPath(filePath)
            if (skillName) {
              skills.add(skillName)
            }
          }
        }
      }
    }

    return Array.from(skills)
  }

  private extractSkillFromPath(filePath: string): string | null {
    if (typeof filePath !== 'string' || !filePath.trim()) return null
    const normalized = filePath.trim().replace(/\\/g, '/')

    const skillDirMatch = normalized.match(SKILL_DIR_REGEX)
    if (
      skillDirMatch &&
      skillDirMatch[1] &&
      skillDirMatch[1] !== 'skills' &&
      skillDirMatch[1] !== '.cpa'
    ) {
      return skillDirMatch[1]
    }

    const skillsFileMatch = normalized.match(SKILLS_FILE_REGEX)
    if (skillsFileMatch && skillsFileMatch[1]) {
      return skillsFileMatch[1]
    }

    return null
  }
}

interface ParsedIsolatedModelInvocation {
  id: string
  model: string
  parentToolCallId: string
  usage: {
    tokens_input: number
    tokens_output: number
    tokens_cache_read: number
    tokens_cache_write: number
    tokens_reasoning: number
    tokens_total: number
    cost_input: number | null
    cost_output: number | null
    cost_cache_read: number | null
    cost_cache_write: number | null
    cost_total: number | null
  }
}

function parseIsolatedModelInvocation(
  value: unknown,
  owningToolCallId: string,
): ParsedIsolatedModelInvocation | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  const parentToolCallId =
    typeof record.parentToolCallId === 'string' ? record.parentToolCallId.trim() : ''
  if (!id || !model || !parentToolCallId || parentToolCallId !== owningToolCallId) return null

  if (!record.usage || typeof record.usage !== 'object') return null
  const usage = record.usage as Record<string, unknown>
  const tokenKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const
  if (
    tokenKeys.some(
      (key) =>
        typeof usage[key] !== 'number' ||
        !Number.isFinite(usage[key]) ||
        (usage[key] as number) < 0,
    )
  ) {
    return null
  }
  if (
    usage.reasoning !== undefined &&
    (typeof usage.reasoning !== 'number' ||
      !Number.isFinite(usage.reasoning) ||
      usage.reasoning < 0)
  ) {
    return null
  }

  let costs: [number, number, number, number, number] | null = null
  if (usage.cost !== undefined && usage.costKnown !== false) {
    if (!usage.cost || typeof usage.cost !== 'object') return null
    const cost = usage.cost as Record<string, unknown>
    const costKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const
    if (
      costKeys.some(
        (key) =>
          typeof cost[key] !== 'number' ||
          !Number.isFinite(cost[key]) ||
          (cost[key] as number) < 0,
      )
    ) {
      return null
    }
    costs = costKeys.map((key) => cost[key] as number) as [
      number,
      number,
      number,
      number,
      number,
    ]
  }

  return {
    id,
    model,
    parentToolCallId,
    usage: {
      tokens_input: usage.input as number,
      tokens_output: usage.output as number,
      tokens_cache_read: usage.cacheRead as number,
      tokens_cache_write: usage.cacheWrite as number,
      tokens_reasoning: (usage.reasoning as number | undefined) ?? 0,
      tokens_total: usage.totalTokens as number,
      cost_input: costs?.[0] ?? null,
      cost_output: costs?.[1] ?? null,
      cost_cache_read: costs?.[2] ?? null,
      cost_cache_write: costs?.[3] ?? null,
      cost_total: costs?.[4] ?? null,
    },
  }
}

const GRANULARITY_FORMATS: Record<MetricTimeGranularity, string | null> = {
  minute: '%Y-%m-%d %H:%M',
  hour: '%Y-%m-%d %H:00',
  day: '%Y-%m-%d',
  week: '%Y-W%W',
  month: '%Y-%m',
  year: '%Y',
  all: null,
}

export function computeStreaks(
  dates: string[],
): { currentStreakDays: number; longestStreakDays: number } {
  if (!dates || dates.length === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 }
  }

  const toEpochDay = (dStr: string): number => {
    const [y, m, d] = dStr.split('-').map(Number)
    return Math.round(Date.UTC(y, m - 1, d) / 86400000)
  }

  const epochDays = Array.from(new Set(dates.map(toEpochDay))).sort((a, b) => a - b)
  if (epochDays.length === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 }
  }

  // Longest streak
  let longestStreak = 1
  let currentRun = 1
  for (let i = 1; i < epochDays.length; i++) {
    if (epochDays[i] === epochDays[i - 1] + 1) {
      currentRun++
      if (currentRun > longestStreak) {
        longestStreak = currentRun
      }
    } else {
      currentRun = 1
    }
  }

  // Current streak: check if latest date is today or yesterday in local time
  const now = new Date()
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const todayEpochDay = toEpochDay(todayStr)
  const yesterdayEpochDay = todayEpochDay - 1

  const lastEpochDay = epochDays[epochDays.length - 1]
  let currentStreak = 0

  if (lastEpochDay === todayEpochDay || lastEpochDay === yesterdayEpochDay) {
    currentStreak = 1
    for (let i = epochDays.length - 1; i > 0; i--) {
      if (epochDays[i] === epochDays[i - 1] + 1) {
        currentStreak++
      } else {
        break
      }
    }
  }

  return { currentStreakDays: currentStreak, longestStreakDays: longestStreak }
}

export function extractTextFromEntry(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return ''
  const parts: string[] = []
  const obj = entry as Record<string, any>

  if (typeof obj.text === 'string') parts.push(obj.text)
  if (typeof obj.thought === 'string') parts.push(obj.thought)
  if (typeof obj.errorMessage === 'string') parts.push(obj.errorMessage)

  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (typeof block === 'string') {
        parts.push(block)
      } else if (block && typeof block === 'object') {
        if (typeof block.text === 'string') parts.push(block.text)
        if (typeof block.thinking === 'string') parts.push(block.thinking)
        if (block.type === 'toolCall' && block.name) {
          parts.push(String(block.name))
          if (block.arguments) {
            try {
              parts.push(
                typeof block.arguments === 'string'
                  ? block.arguments
                  : JSON.stringify(block.arguments),
              )
            } catch {
              // Ignore serialization error
            }
          }
        }
      }
    }
  } else if (typeof obj.content === 'string') {
    parts.push(obj.content)
  }

  if (Array.isArray(obj.parts)) {
    for (const part of obj.parts) {
      if (typeof part === 'string') {
        parts.push(part)
      } else if (part && typeof part === 'object' && typeof part.text === 'string') {
        parts.push(part.text)
      }
    }
  }

  return parts.join(' ')
}

export function extractSearchableSessionText(entries: unknown[]): string {
  const texts: string[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, any>
    if (obj.kind === 'toolResult' || obj.type === 'toolResult') continue

    const parts: string[] = []
    if (typeof obj.text === 'string') parts.push(obj.text)
    if (typeof obj.thought === 'string') parts.push(obj.thought)
    if (typeof obj.errorMessage === 'string') parts.push(obj.errorMessage)

    if (Array.isArray(obj.content)) {
      for (const block of obj.content) {
        if (typeof block === 'string') {
          parts.push(block)
        } else if (block && typeof block === 'object') {
          if (typeof block.text === 'string') parts.push(block.text)
          if (typeof block.thinking === 'string') parts.push(block.thinking)
          if (block.type === 'toolCall' && block.name) {
            parts.push(String(block.name))
            if (block.arguments) {
              try {
                const args = typeof block.arguments === 'string'
                  ? block.arguments
                  : JSON.stringify(block.arguments, (key, value) =>
                    key === 'signature' || key === 'thinkingSignature' || key === 'encryptedContent'
                      ? undefined
                      : value,
                  )
                if (args) parts.push(args.slice(0, 2000))
              } catch {
                // Ignore serialization errors in tool arguments.
              }
            }
          }
        }
      }
    } else if (typeof obj.content === 'string') {
      parts.push(obj.content)
    }

    if (Array.isArray(obj.parts)) {
      for (const part of obj.parts) {
        if (typeof part === 'string') {
          parts.push(part)
        } else if (part && typeof part === 'object' && typeof part.text === 'string') {
          parts.push(part.text)
        }
      }
    }

    const text = parts.join(' ')
    if (text) texts.push(text)
  }
  return texts.join('\n')
}

export function extractSnippet(
  fullText: string,
  query: string,
  maxContext = 40,
): string | undefined {
  if (!fullText || !query) return undefined
  const normalized = fullText.replace(/\s+/g, ' ').trim()
  const match = caseInsensitiveIndexOf(normalized, query.trim())
  if (!match) return undefined

  const start = Math.max(0, match.index - maxContext)
  const end = Math.min(normalized.length, match.index + match.matchLength + maxContext)

  let snippet = normalized.slice(start, end)
  if (start > 0) snippet = '... ' + snippet
  if (end < normalized.length) snippet = snippet + ' ...'

  return snippet
}

