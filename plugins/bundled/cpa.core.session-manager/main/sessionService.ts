import * as path from 'node:path'
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  SessionDatabaseService,
  type SessionDatabaseOptions,
} from './sessionDatabaseService.js'
import type { QueryMetricsOptions, QueryMetricsResult, SessionItem, SessionSearchResultItem, SessionSetSystemPromptOptions, SubAgentItem, UnfinishedSessionScanResult, WorktreeSessionSetup } from '../../../../src/shared/types.js'

export interface SessionServiceOptions extends SessionDatabaseOptions {}

export interface SessionReadOptions {
  view?: 'bot-chat-v1' | 'subagents-v1' | 'history-v1' | 'activity-v1'
  pageEntries?: boolean
  beforeIndex?: number
}

export class SessionService {
  private readonly dbService: SessionDatabaseService

  constructor(optionsOrDir?: string | SessionServiceOptions) {
    this.dbService = new SessionDatabaseService(optionsOrDir)
  }

  getSessionsDir(): string {
    const dbPath = this.dbService.getDbPath()
    if (dbPath === ':memory:') {
      return ':memory:'
    }
    return path.dirname(dbPath)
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
    workLocation?: 'local' | 'worktree'
    worktreePath?: string
    environmentId?: string | null
    worktreeSetup?: WorktreeSessionSetup
    systemPrompt?: string
  } | null> {
    return this.dbService.get(sessionId)
  }

  // Older clients and all read-modify-write callers require the complete snapshot.
  async getForClient(sessionId: string, options?: SessionReadOptions) {
    if (!sessionId || typeof sessionId !== 'string') return null
    if (options?.view === 'subagents-v1') {
      return { id: sessionId, subAgents: this.dbService.getSubAgents(sessionId, true) }
    }
    if (options?.view !== 'bot-chat-v1' && options?.view !== 'history-v1' && options?.view !== 'activity-v1') {
      return this.get(sessionId)
    }
    const meta = await this.getMeta(sessionId)
    if (!meta) return null
    if (options.view === 'activity-v1') return this.dbService.getActivity(sessionId)
    const raw = options.view === 'history-v1'
    // Preserve the old Bot-capable client's full ordinary snapshot unless it opts into paging.
    if (!raw && !meta.botId && options.pageEntries !== true) return this.get(sessionId)
    const before = options.beforeIndex
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
      throw new Error('Invalid session history cursor')
    }
    const mode = raw ? 'raw' : meta.botId ? 'bot' : 'chat'
    const page = this.dbService.getHistoryPage(sessionId, mode, before)
    return meta.botId ? { ...page, botId: meta.botId } : page
  }

  async set(sessionId: string, data: unknown): Promise<string> {
    return this.dbService.set(sessionId, data)
  }

  async setDelta(sessionId: string, data: unknown): Promise<string> {
    return this.dbService.setDelta(sessionId, data)
  }

  async getSystemPrompt(sessionId: string): Promise<string | null> {
    return this.dbService.getSystemPrompt(sessionId)
  }

  async setSystemPrompt(
    sessionId: string,
    systemPrompt: string,
    options?: SessionSetSystemPromptOptions,
  ): Promise<boolean> {
    return this.dbService.setSystemPrompt(sessionId, systemPrompt, options)
  }

  async delete(sessionId: string): Promise<void> {
    return this.dbService.delete(sessionId)
  }

  async list(): Promise<string[]> {
    return this.dbService.list()
  }

  async listSessions(): Promise<SessionItem[]> {
    return this.dbService.listSessions()
  }

  async listSessionsByScheduleId(scheduleId: string): Promise<SessionItem[]> {
    return this.dbService.listSessionsByScheduleId(scheduleId)
  }

  async getMeta(sessionId: string): Promise<SessionItem | null> {
    return this.dbService.getMeta(sessionId)
  }

  async setMeta(session: Partial<SessionItem> & { id: string }): Promise<void> {
    return this.dbService.setMeta(session)
  }

  async updateSubAgent(subAgent: SubAgentItem): Promise<void> {
    return this.dbService.updateSubAgent(subAgent)
  }

  async clearSubAgents(
    parentSessionId: string,
    subAgentIds: readonly string[],
    clearedAt?: number,
  ): Promise<SubAgentItem[]> {
    return this.dbService.clearSubAgents(parentSessionId, subAgentIds, clearedAt)
  }

  async queryMetrics(options?: QueryMetricsOptions): Promise<QueryMetricsResult> {
    return this.dbService.queryMetrics(options)
  }

  async search(query: string, limit?: number): Promise<SessionSearchResultItem[]> {
    return this.dbService.search(query, limit)
  }

  async findUnfinished(): Promise<UnfinishedSessionScanResult> {
    return this.dbService.findUnfinished()
  }

  getDatabaseService(): SessionDatabaseService {
    return this.dbService
  }

  getRawDatabase(): DatabaseType {
    return this.dbService.getRawDatabase()
  }

  getPluginStorage<T>(pluginId: string, namespaceVersion: number, key: string): T | undefined {
    return this.dbService.getPluginStorage<T>(pluginId, namespaceVersion, key)
  }

  setPluginStorage<T>(pluginId: string, namespaceVersion: number, key: string, value: T): void {
    this.dbService.setPluginStorage<T>(pluginId, namespaceVersion, key, value)
  }

  deletePluginStorage(pluginId: string, namespaceVersion: number, key: string): void {
    this.dbService.deletePluginStorage(pluginId, namespaceVersion, key)
  }

  listPluginStorageKeys(pluginId: string, namespaceVersion: number): string[] {
    return this.dbService.listPluginStorageKeys(pluginId, namespaceVersion)
  }

  close(): void {
    this.dbService.close()
  }
}

