import type { Database as DatabaseType } from 'better-sqlite3'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
    getAppConfigDirName,
    type SessionItem,
    type SystemAlertNotificationPayload,
} from '@cpa/plugin-api'
import { BOT_PROTOCOL_VERSION } from '../shared/botPrompt.js'
import {
    BOT_FALLBACK_DELAY_MS,
    BOT_MAX_CONSECUTIVE_FALLBACK_FAILURES,
    type BotClaimResult,
    type BotItem,
    type BotSetTimerInput,
    type BotSettleInput,
    type BotTriggerKind,
    type CreateBotInput,
    type UpdateBotInput,
} from '../shared/botTypes.js'
import {
    ensureBotsSchema,
    mapBotRow,
    resolveBotWorkingDirectory,
    type BotRow,
} from './botDatabase.js'

export { BOT_FALLBACK_DELAY_MS, BOT_MAX_CONSECUTIVE_FALLBACK_FAILURES }

export const BOT_DEFAULT_ZOMBIE_CLAIM_TIMEOUT_MS = 15 * 60_000
export const BOT_WATCHDOG_TICK_MS = 1_000

export interface BotSessionServiceLike {
    getRawDatabase(): DatabaseType
    getSessionsDir?(): string
    get(sessionId: string): Promise<{
        id: string
        entriesRevision: string
        entries: any[]
    } | null>
    set(sessionId: string, data: unknown): Promise<string>
    getMeta(sessionId: string): Promise<SessionItem | null>
    setMeta(session: Partial<SessionItem> & { id: string }): Promise<void>
    delete(sessionId: string): Promise<void>
}

export interface BotCoordinatorOptions {
    sessionService: BotSessionServiceLike
    botsRootDir?: string
    now?: () => number
    emitEvent?: (event: any, rpcCtx?: any) => void
    notifySystemAlert?: (payload: SystemAlertNotificationPayload) => void | Promise<void>
    isSessionActive?: (sessionId: string) => boolean
    isSessionAwaitingAsk?: (sessionId: string) => Promise<boolean> | boolean
    getLocale?: () => Promise<string | undefined> | string | undefined
    isGloballyEnabled?: () => boolean
    zombieClaimTimeoutMs?: number
    enableWatchdog?: boolean
}

function deriveDefaultBotsRootDir(sessionService: BotSessionServiceLike): string {
    const sessionsDir = sessionService.getSessionsDir?.()
    if (sessionsDir && sessionsDir !== ':memory:') {
        if (path.basename(sessionsDir) === 'sessions') {
            return path.join(path.dirname(sessionsDir), 'bots')
        }
        return path.join(sessionsDir, 'bots')
    }
    return path.join(os.homedir(), getAppConfigDirName(), 'bots')
}

function isEnglishLocale(locale?: string): boolean {
    return typeof locale === 'string' && locale.trim().toLowerCase().startsWith('en')
}

function buildCircuitBreakerAlertMessage(
    botName: string,
    lastError: string,
    locale?: string,
): { markdown: string; title: string; body: string } {
    if (isEnglishLocale(locale)) {
        return {
            markdown: [
                '⚠️ **Bot Auto-Paused (3 Consecutive 3-Minute Fallback Failures)**',
                '',
                `Bot **${botName}** failed across 3 consecutive 3-minute fallback attempts and has been automatically paused to prevent infinite retries.`,
                '',
                '**Last error**:',
                lastError,
                '',
                'Please check the model configuration or upstream service status, then click **Resume** or send a new message in this session to reactivate the Bot.',
            ].join('\n'),
            title: `CPA Bot Alert: ${botName}`,
            body: `Bot "${botName}" failed 3 consecutive fallback runs and was automatically paused: ${lastError}`,
        }
    }
    return {
        markdown: [
            '⚠️ **Bot 已自动暂停（连续 3 次三分钟保底失败）**',
            '',
            `Bot **${botName}** 在连续 3 次三分钟保底重试中均调用失败，系统已自动暂停后续后台轮询以避免无限重试。`,
            '',
            '**最后一次错误信息**：',
            lastError,
            '',
            '请检查模型配置或上游服务状态后，点击顶部或菜单中的 **「恢复」** 按钮，或直接在本会话输入框发送新消息以重新激活该 Bot。',
        ].join('\n'),
        title: `CPA Bot 告警：${botName}`,
        body: `Bot "${botName}" 连续 3 次三分钟保底执行失败并已自动暂停：${lastError}`,
    }
}

export class BotCoordinatorService {
    private readonly sessionService: BotSessionServiceLike
    private readonly db: DatabaseType
    private readonly botsRootDir: string
    private readonly now: () => number
    private readonly emitEvent?: (event: any, rpcCtx?: any) => void
    private readonly notifySystemAlert?: (payload: SystemAlertNotificationPayload) => void | Promise<void>
    private readonly isSessionActive?: (sessionId: string) => boolean
    private readonly isSessionAwaitingAsk?: (sessionId: string) => Promise<boolean> | boolean
    private readonly getLocale?: () => Promise<string | undefined> | string | undefined
    private readonly isGloballyEnabled: () => boolean
    private readonly zombieClaimTimeoutMs: number
    private readonly claimedTriggerKinds = new Map<string, BotTriggerKind | 'user' | 'callback'>()
    private readonly notifiedDueTriggers = new Map<string, number>()
    private watchdogTimer: ReturnType<typeof setInterval> | null = null
    private watchdogRunning = false
    private disposed = false

    constructor(options: BotCoordinatorOptions) {
        this.sessionService = options.sessionService
        this.db = options.sessionService.getRawDatabase()
        this.botsRootDir = options.botsRootDir ?? deriveDefaultBotsRootDir(options.sessionService)
        this.now = options.now ?? (() => Date.now())
        this.emitEvent = options.emitEvent
        this.notifySystemAlert = options.notifySystemAlert
        this.isSessionActive = options.isSessionActive
        this.isSessionAwaitingAsk = options.isSessionAwaitingAsk
        this.getLocale = options.getLocale
        this.isGloballyEnabled = options.isGloballyEnabled ?? (() => true)
        this.zombieClaimTimeoutMs =
            options.zombieClaimTimeoutMs ?? BOT_DEFAULT_ZOMBIE_CLAIM_TIMEOUT_MS

        ensureBotsSchema(this.db)

        if (options.enableWatchdog) {
            this.startWatchdog()
        }
    }

    private ensureWorkingDirectory(botId: string): string {
        const dir = resolveBotWorkingDirectory(this.botsRootDir, botId)
        fs.mkdirSync(dir, { recursive: true })
        return dir
    }

    private broadcast(kind: string, payload: unknown, rpcCtx?: any): void {
        if (!this.emitEvent) return
        const ts = this.now()
        this.emitEvent(
            {
                operationId: `${kind}-${ts}-${Math.random().toString(36).slice(2, 6)}`,
                sequence: ts,
                kind,
                data: JSON.stringify(payload),
            },
            rpcCtx,
        )
    }

    private broadcastBotsUpdated(rpcCtx?: any): void {
        this.broadcast('bot:updated', this.list(), rpcCtx)
    }

    private getRow(botId: string): BotRow | undefined {
        if (!botId || typeof botId !== 'string') return undefined
        return this.db
            .prepare('SELECT * FROM bots WHERE id = ?')
            .get(botId) as BotRow | undefined
    }

    list(): BotItem[] {
        const rows = this.db
            .prepare('SELECT * FROM bots ORDER BY created_at ASC, id ASC')
            .all() as BotRow[]
        return rows.map((row) => mapBotRow(row, this.botsRootDir))
    }

    get(botId: string): BotItem | null {
        const row = this.getRow(botId)
        return row ? mapBotRow(row, this.botsRootDir) : null
    }

    async create(input: CreateBotInput, rpcCtx?: any): Promise<BotItem> {
        const name = typeof input?.name === 'string' ? input.name.trim() : ''
        const modelId = typeof input?.modelId === 'string' ? input.modelId.trim() : ''
        const reasoningEffort =
            typeof input?.reasoningEffort === 'string' && input.reasoningEffort.trim()
                ? input.reasoningEffort.trim()
                : undefined
        const systemPrompt = typeof input?.systemPrompt === 'string' ? input.systemPrompt : ''

        if (!name) {
            throw new Error('Bot name is required')
        }
        if (!modelId) {
            throw new Error('Bot modelId is required')
        }

        const now = this.now()
        const botId = `bot_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
        const sessionId = `bot_sess_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`

        this.ensureWorkingDirectory(botId)

        // Create backing session first to satisfy foreign key constraint
        await this.sessionService.setMeta({
            id: sessionId,
            title: name,
            botId,
            modelId,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            pinned: false,
            createdAt: now,
            updatedAt: now,
        })

        this.db
            .prepare(`
                INSERT INTO bots (
                    id, name, model_id, reasoning_effort, system_prompt, session_id,
                    status, pause_reason, next_trigger_at, trigger_kind, trigger_note,
                    active_claim_token, active_claimed_at, protocol_version, timer_set_in_current_run,
                    consecutive_fallback_failures, last_run_at, last_error,
                    created_at, updated_at
                ) VALUES (
                    @id, @name, @model_id, @reasoning_effort, @system_prompt, @session_id,
                    'active', NULL, @now, 'initial', NULL,
                    NULL, NULL, @protocol_version, 0,
                    0, NULL, NULL,
                    @now, @now
                )
            `)
            .run({
                id: botId,
                name,
                model_id: modelId,
                reasoning_effort: reasoningEffort ?? null,
                system_prompt: systemPrompt,
                session_id: sessionId,
                protocol_version: BOT_PROTOCOL_VERSION,
                now,
            })

        const created = this.get(botId)!
        const sessionMeta = await this.sessionService.getMeta(sessionId)
        if (sessionMeta) {
            this.broadcast('session:meta-updated', sessionMeta, rpcCtx)
        }
        this.broadcastBotsUpdated(rpcCtx)
        if (this.isGloballyEnabled()) {
            this.broadcast('bot:due', { botId: created.id, sessionId: created.sessionId }, rpcCtx)
        }
        return created
    }

    async update(botId: string, patch: UpdateBotInput, rpcCtx?: any): Promise<BotItem> {
        const existing = this.getRow(botId)
        if (!existing) {
            throw new Error(`Bot "${botId}" not found`)
        }

        const nextName =
            patch.name !== undefined ? patch.name.trim() : existing.name
        const nextModelId =
            patch.modelId !== undefined ? patch.modelId.trim() : existing.model_id
        const nextReasoningEffort =
            patch.reasoningEffort !== undefined
                ? (typeof patch.reasoningEffort === 'string' && patch.reasoningEffort.trim()
                    ? patch.reasoningEffort.trim()
                    : null)
                : existing.reasoning_effort
        const nextSystemPrompt =
            patch.systemPrompt !== undefined ? patch.systemPrompt : existing.system_prompt

        if (!nextName) {
            throw new Error('Bot name cannot be empty')
        }
        if (!nextModelId) {
            throw new Error('Bot modelId cannot be empty')
        }

        const promptOrModelChanged =
            nextModelId !== existing.model_id || nextSystemPrompt !== existing.system_prompt
        const now = this.now()

        const updateTx = this.db.transaction(() => {
            if (promptOrModelChanged) {
                this.db
                    .prepare(`
                        UPDATE bots
                        SET name = ?, model_id = ?, reasoning_effort = ?, system_prompt = ?,
                            prompt_revision = COALESCE(prompt_revision, 0) + 1,
                            updated_at = ?
                        WHERE id = ?
                    `)
                    .run(nextName, nextModelId, nextReasoningEffort, nextSystemPrompt, now, botId)
                this.db
                    .prepare(`
                        UPDATE sessions
                        SET system_prompt = NULL,
                            system_prompt_revision = COALESCE(system_prompt_revision, 0) + 1
                        WHERE id = ?
                    `)
                    .run(existing.session_id)
            } else {
                this.db
                    .prepare(`
                        UPDATE bots
                        SET name = ?, model_id = ?, reasoning_effort = ?, system_prompt = ?, updated_at = ?
                        WHERE id = ?
                    `)
                    .run(nextName, nextModelId, nextReasoningEffort, nextSystemPrompt, now, botId)
            }
        })
        updateTx()

        await this.sessionService.setMeta({
            id: existing.session_id,
            title: nextName,
            modelId: nextModelId,
            reasoningEffort: nextReasoningEffort ?? undefined,
            updatedAt: now,
        })

        const updated = this.get(botId)!
        const sessionMeta = await this.sessionService.getMeta(existing.session_id)
        if (sessionMeta) {
            this.broadcast('session:meta-updated', sessionMeta, rpcCtx)
        }
        this.broadcastBotsUpdated(rpcCtx)
        return updated
    }

    /**
     * Atomically invalidates cached enhanced system prompts and bumps prompt_revision
     * across all persisted Bots (e.g. when Bot-level subagent role settings change).
     */
    invalidateAllPrompts(rpcCtx?: any): number {
        const rows = this.db
            .prepare('SELECT id, session_id FROM bots')
            .all() as Array<{ id: string; session_id: string }>
        if (rows.length === 0) {
            return 0
        }

        const sessionCols = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
        const sessionColNames = new Set(sessionCols.map((c) => c.name))
        const hasSessionPromptCols =
            sessionColNames.has('system_prompt') && sessionColNames.has('system_prompt_revision')

        const invalidateTx = this.db.transaction(() => {
            this.db
                .prepare('UPDATE bots SET prompt_revision = COALESCE(prompt_revision, 0) + 1')
                .run()
            if (hasSessionPromptCols) {
                const clearSessionPrompt = this.db.prepare(`
                    UPDATE sessions
                    SET system_prompt = NULL,
                        system_prompt_revision = COALESCE(system_prompt_revision, 0) + 1
                    WHERE id = ?
                `)
                for (const row of rows) {
                    clearSessionPrompt.run(row.session_id)
                }
            }
        })
        invalidateTx()

        this.broadcastBotsUpdated(rpcCtx)
        return rows.length
    }

    async pause(botId: string, rpcCtx?: any): Promise<BotItem> {
        const now = this.now()
        let sessionId = ''

        const pauseTx = this.db.transaction(() => {
            const existing = this.getRow(botId)
            if (!existing) {
                throw new Error(`Bot "${botId}" not found`)
            }
            sessionId = existing.session_id

            if (existing.active_claim_token) {
                this.claimedTriggerKinds.delete(existing.active_claim_token)
            }

            const clearTrigger = existing.trigger_kind === 'fallback'
            const nextTriggerAt = clearTrigger ? null : existing.next_trigger_at
            const nextTriggerKind = clearTrigger ? null : existing.trigger_kind
            const nextTriggerNote = clearTrigger ? null : existing.trigger_note

            this.db
                .prepare(`
                    UPDATE bots
                    SET status = 'paused',
                        pause_reason = 'user',
                        active_claim_token = NULL,
                        active_claim_kind = NULL,
                        active_claimed_at = NULL,
                        timer_set_in_current_run = 0,
                        next_trigger_at = ?,
                        trigger_kind = ?,
                        trigger_note = ?,
                        updated_at = ?
                    WHERE id = ?
                `)
                .run(nextTriggerAt, nextTriggerKind, nextTriggerNote, now, botId)
        })
        pauseTx()

        this.notifiedDueTriggers.delete(botId)
        this.broadcast('bot:abort-run', { botId, sessionId, reason: 'paused' }, rpcCtx)
        const updated = this.get(botId)!
        this.broadcastBotsUpdated(rpcCtx)
        return updated
    }

    async resume(botId: string, rpcCtx?: any): Promise<BotItem> {
        const now = this.now()
        let dueNow = false
        let sessionId = ''

        const resumeTx = this.db.transaction(() => {
            const existing = this.getRow(botId)
            if (!existing) {
                throw new Error(`Bot "${botId}" not found`)
            }
            sessionId = existing.session_id

            const hasFutureSelfTimer =
                existing.trigger_kind === 'self' &&
                existing.next_trigger_at !== null &&
                existing.next_trigger_at > now

            const nextTriggerAt = hasFutureSelfTimer ? existing.next_trigger_at : now
            const nextTriggerKind: BotTriggerKind =
                existing.trigger_kind === 'self' ? 'self' : 'initial'
            const nextTriggerNote = existing.trigger_kind === 'self' ? existing.trigger_note : null
            dueNow = nextTriggerAt !== null && nextTriggerAt <= now

            this.db
                .prepare(`
                    UPDATE bots
                    SET status = 'active',
                        pause_reason = NULL,
                        consecutive_fallback_failures = 0,
                        last_error = NULL,
                        next_trigger_at = ?,
                        trigger_kind = ?,
                        trigger_note = ?,
                        updated_at = ?
                    WHERE id = ?
                `)
                .run(nextTriggerAt, nextTriggerKind, nextTriggerNote, now, botId)
        })
        resumeTx()

        this.notifiedDueTriggers.delete(botId)
        const updated = this.get(botId)!
        this.broadcastBotsUpdated(rpcCtx)
        if (dueNow && this.isGloballyEnabled()) {
            this.broadcast('bot:due', { botId, sessionId }, rpcCtx)
        }
        return updated
    }

    async delete(botId: string, rpcCtx?: any): Promise<void> {
        const existing = this.getRow(botId)
        if (!existing) {
            return
        }

        if (existing.active_claim_token) {
            this.claimedTriggerKinds.delete(existing.active_claim_token)
        }
        this.notifiedDueTriggers.delete(botId)

        this.broadcast(
            'bot:abort-run',
            { botId: existing.id, sessionId: existing.session_id, reason: 'deleted' },
            rpcCtx,
        )

        this.db.prepare('DELETE FROM bots WHERE id = ?').run(botId)
        await this.sessionService.delete(existing.session_id)

        this.broadcast('session:deleted', { sessionId: existing.session_id }, rpcCtx)
        this.broadcastBotsUpdated(rpcCtx)
    }

    setTimer(input: BotSetTimerInput, rpcCtx?: any): BotItem {
        const botId = typeof input?.botId === 'string' ? input.botId.trim() : ''
        if (!botId) {
            throw new Error('botId is required')
        }
        const delaySeconds = input?.delaySeconds
        if (typeof delaySeconds !== 'number' || !Number.isFinite(delaySeconds) || delaySeconds < 1) {
            throw new Error('delay_seconds must be a finite number >= 1')
        }

        const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : this.now()
        const note =
            typeof input.note === 'string' && input.note.trim().length > 0
                ? input.note.trim()
                : null

        const setTimerTx = this.db.transaction(() => {
            const row = this.getRow(botId)
            if (!row) {
                throw new Error(`Bot "${botId}" not found`)
            }
            if (row.status === 'paused' && row.pause_reason === 'user') {
                throw new Error('Cannot schedule a timer while Bot is manually paused.')
            }
            if (!row.active_claim_token) {
                throw new Error('Cannot schedule a timer without an active Bot run lease.')
            }
            if (!input.claimToken || row.active_claim_token !== input.claimToken) {
                throw new Error('Stale or mismatched claim token for Bot timer update.')
            }
            if (row.timer_set_in_current_run === 1) {
                throw new Error(
                    'Cannot schedule a second future trigger: this Bot already scheduled a future self-trigger timer in the current run.',
                )
            }

            const nextTriggerAt = now + Math.round(delaySeconds * 1000)
            this.db
                .prepare(`
                    UPDATE bots
                    SET next_trigger_at = ?,
                        trigger_kind = 'self',
                        trigger_note = ?,
                        timer_set_in_current_run = 1,
                        updated_at = ?
                    WHERE id = ?
                `)
                .run(nextTriggerAt, note, now, botId)
        })
        setTimerTx()

        this.notifiedDueTriggers.delete(botId)
        const updated = this.get(botId)!
        this.broadcastBotsUpdated(rpcCtx)
        return updated
    }

    claimRun(
        botId: string,
        options?: {
            isUserTurn?: boolean
            isSubagentCallback?: boolean
            now?: number
            expectedSessionId?: string
        },
        rpcCtx?: any,
    ): BotClaimResult | null {
        const isUserTurn = Boolean(options?.isUserTurn)
        const isSubagentCallback = Boolean(options?.isSubagentCallback)
        if (!isUserTurn && !isSubagentCallback && !this.isGloballyEnabled()) {
            return null
        }
        const now =
            typeof options?.now === 'number' && Number.isFinite(options.now)
                ? options.now
                : this.now()

        let result: BotClaimResult | null = null

        const claimTx = this.db.transaction(() => {
            const row = this.getRow(botId)
            if (!row) {
                return
            }

            // Verify target session ownership atomically before any status/failure-counter mutation
            if (
                options?.expectedSessionId !== undefined &&
                row.session_id !== options.expectedSessionId
            ) {
                return
            }

            // Never allow overlapping claims on the same Bot
            if (row.active_claim_token !== null) {
                return
            }

            const workingDirectory = this.ensureWorkingDirectory(botId)
            const claimToken = crypto.randomUUID()

            if (isSubagentCallback) {
                // Background subagent callbacks only wake active (non-paused) bots
                // and use a dedicated 'callback' claim kind so they neither reset nor
                // increment fallback circuit-breaker failure counts and preserve scheduled timers.
                if (row.status !== 'active') {
                    return
                }
                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = ?,
                            active_claim_kind = 'callback',
                            active_claimed_at = ?,
                            timer_set_in_current_run = 0,
                            updated_at = ?
                        WHERE id = ? AND active_claim_token IS NULL
                    `)
                    .run(claimToken, now, now, botId)

                this.claimedTriggerKinds.set(claimToken, 'callback')
                const updatedBot = this.get(botId)!
                result = {
                    bot: updatedBot,
                    claimToken,
                    triggerKind: 'user',
                    triggerNote: null,
                    workingDirectory,
                }
                return
            }

            if (!isUserTurn) {
                if (row.status !== 'active') {
                    return
                }
                if (row.next_trigger_at === null || row.next_trigger_at > now) {
                    return
                }

                const triggerKind: BotTriggerKind =
                    row.trigger_kind === 'initial' ||
                    row.trigger_kind === 'self' ||
                    row.trigger_kind === 'fallback'
                        ? row.trigger_kind
                        : 'self'
                const triggerNote = row.trigger_note ?? null

                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = ?,
                            active_claim_kind = ?,
                            active_claimed_at = ?,
                            timer_set_in_current_run = 0,
                            next_trigger_at = NULL,
                            trigger_note = NULL,
                            updated_at = ?
                        WHERE id = ? AND active_claim_token IS NULL
                    `)
                    .run(claimToken, triggerKind, now, now, botId)

                this.claimedTriggerKinds.set(claimToken, triggerKind)
                const updatedBot = this.get(botId)!
                result = {
                    bot: updatedBot,
                    claimToken,
                    triggerKind,
                    triggerNote,
                    workingDirectory,
                }
                return
            }

            // User-initiated turn
            const shouldReactivate =
                row.status === 'paused' && row.pause_reason === 'consecutive_failures'

            if (shouldReactivate) {
                this.db
                    .prepare(`
                        UPDATE bots
                        SET status = 'active',
                            pause_reason = NULL,
                            consecutive_fallback_failures = 0,
                            last_error = NULL,
                            active_claim_token = ?,
                            active_claim_kind = 'user',
                            active_claimed_at = ?,
                            timer_set_in_current_run = 0,
                            updated_at = ?
                        WHERE id = ? AND active_claim_token IS NULL
                    `)
                    .run(claimToken, now, now, botId)
            } else {
                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = ?,
                            active_claim_kind = 'user',
                            active_claimed_at = ?,
                            timer_set_in_current_run = 0,
                            updated_at = ?
                        WHERE id = ? AND active_claim_token IS NULL
                    `)
                    .run(claimToken, now, now, botId)
            }

            this.claimedTriggerKinds.set(claimToken, 'user')
            const updatedBot = this.get(botId)!
            result = {
                bot: updatedBot,
                claimToken,
                triggerKind: 'user',
                triggerNote: null,
                workingDirectory,
            }
        })
        claimTx()

        if (result) {
            this.notifiedDueTriggers.delete(botId)
            this.broadcastBotsUpdated(rpcCtx)
        }
        return result
    }

    async settleRun(input: BotSettleInput, rpcCtx?: any): Promise<BotItem | null> {
        const botId = typeof input?.botId === 'string' ? input.botId.trim() : ''
        const claimToken = typeof input?.claimToken === 'string' ? input.claimToken.trim() : ''
        if (!botId || !claimToken) {
            return null
        }

        const finishedAt =
            typeof input.finishedAt === 'number' && Number.isFinite(input.finishedAt)
                ? input.finishedAt
                : this.now()

        let settled = false
        let tripCircuitBreaker = false
        let botNameForAlert = ''
        let sessionIdForAlert = ''
        let lastErrorForAlert = ''

        const settleTx = this.db.transaction(() => {
            const row = this.getRow(botId)
            if (!row || row.active_claim_token !== claimToken) {
                return
            }

            const persistedClaimKind =
                row.active_claim_kind === 'callback' ||
                row.active_claim_kind === 'user' ||
                row.active_claim_kind === 'initial' ||
                row.active_claim_kind === 'self' ||
                row.active_claim_kind === 'fallback'
                    ? row.active_claim_kind
                    : null
            const claimedKind =
                persistedClaimKind ??
                this.claimedTriggerKinds.get(claimToken) ??
                (row.trigger_kind === 'initial' ||
                row.trigger_kind === 'self' ||
                row.trigger_kind === 'fallback'
                    ? row.trigger_kind
                    : 'self')
            this.claimedTriggerKinds.delete(claimToken)

            const isManuallyPaused = row.status === 'paused' && row.pause_reason === 'user'

            if (claimedKind === 'callback') {
                // Subagent callback turns are completely orthogonal to fallback failure tracking
                // and preserve any already-scheduled timer (even if it became due mid-callback)
                // unless this run explicitly scheduled a new timer via bot_set_timer.
                const preserveExistingTimer =
                    row.timer_set_in_current_run === 1 || row.next_trigger_at !== null
                const nextTriggerAt = preserveExistingTimer
                    ? row.next_trigger_at
                    : !isManuallyPaused && row.status === 'active'
                      ? finishedAt + BOT_FALLBACK_DELAY_MS
                      : row.next_trigger_at
                const nextTriggerKind = preserveExistingTimer
                    ? row.trigger_kind
                    : !isManuallyPaused && row.status === 'active'
                      ? 'fallback'
                      : row.trigger_kind
                const nextTriggerNote = preserveExistingTimer
                    ? row.trigger_note
                    : !isManuallyPaused && row.status === 'active'
                      ? null
                      : row.trigger_note
                const nextLastError = input.aborted
                    ? row.last_error
                    : input.succeeded
                      ? null
                      : typeof input.error === 'string' && input.error.trim().length > 0
                        ? input.error.trim()
                        : 'Model execution failed'

                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = NULL,
                            active_claim_kind = NULL,
                            active_claimed_at = NULL,
                            timer_set_in_current_run = 0,
                            next_trigger_at = ?,
                            trigger_kind = ?,
                            trigger_note = ?,
                            last_run_at = ?,
                            last_error = ?,
                            updated_at = ?
                        WHERE id = ?
                    `)
                    .run(
                        nextTriggerAt,
                        nextTriggerKind,
                        nextTriggerNote,
                        finishedAt,
                        nextLastError,
                        finishedAt,
                        botId,
                    )
                settled = true
                return
            }

            if (input.aborted) {
                const hasFutureTrigger =
                    row.next_trigger_at !== null && row.next_trigger_at > finishedAt
                const nextTriggerAt =
                    !isManuallyPaused && row.status === 'active' && !hasFutureTrigger
                        ? finishedAt + BOT_FALLBACK_DELAY_MS
                        : row.next_trigger_at
                const nextTriggerKind =
                    !isManuallyPaused && row.status === 'active' && !hasFutureTrigger
                        ? 'fallback'
                        : row.trigger_kind
                const nextTriggerNote =
                    !isManuallyPaused && row.status === 'active' && !hasFutureTrigger
                        ? null
                        : row.trigger_note

                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = NULL,
                            active_claim_kind = NULL,
                            active_claimed_at = NULL,
                            timer_set_in_current_run = 0,
                            next_trigger_at = ?,
                            trigger_kind = ?,
                            trigger_note = ?,
                            last_run_at = ?,
                            updated_at = ?
                        WHERE id = ?
                    `)
                    .run(nextTriggerAt, nextTriggerKind, nextTriggerNote, finishedAt, finishedAt, botId)
                settled = true
                return
            }

            if (input.succeeded) {
                if (isManuallyPaused) {
                    this.db
                        .prepare(`
                            UPDATE bots
                            SET active_claim_token = NULL,
                                active_claim_kind = NULL,
                                active_claimed_at = NULL,
                                timer_set_in_current_run = 0,
                                consecutive_fallback_failures = 0,
                                last_run_at = ?,
                                last_error = NULL,
                                updated_at = ?
                            WHERE id = ?
                        `)
                        .run(finishedAt, finishedAt, botId)
                    settled = true
                    return
                }

                const hasValidFutureSelfTrigger =
                    row.next_trigger_at !== null && row.next_trigger_at > finishedAt
                const nextTriggerAt = hasValidFutureSelfTrigger
                    ? row.next_trigger_at
                    : finishedAt + BOT_FALLBACK_DELAY_MS
                const nextTriggerKind = hasValidFutureSelfTrigger ? row.trigger_kind : 'fallback'
                const nextTriggerNote = hasValidFutureSelfTrigger ? row.trigger_note : null

                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = NULL,
                            active_claim_kind = NULL,
                            active_claimed_at = NULL,
                            timer_set_in_current_run = 0,
                            consecutive_fallback_failures = 0,
                            next_trigger_at = ?,
                            trigger_kind = ?,
                            trigger_note = ?,
                            last_run_at = ?,
                            last_error = NULL,
                            updated_at = ?
                        WHERE id = ?
                    `)
                    .run(nextTriggerAt, nextTriggerKind, nextTriggerNote, finishedAt, finishedAt, botId)
                settled = true
                return
            }

            // Failure path (non-aborted)
            const errorMessage =
                typeof input.error === 'string' && input.error.trim().length > 0
                    ? input.error.trim()
                    : 'Model execution failed'

            if (isManuallyPaused) {
                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = NULL,
                            active_claim_kind = NULL,
                            active_claimed_at = NULL,
                            timer_set_in_current_run = 0,
                            last_run_at = ?,
                            last_error = ?,
                            updated_at = ?
                        WHERE id = ?
                    `)
                    .run(finishedAt, errorMessage, finishedAt, botId)
                settled = true
                return
            }

            if (claimedKind !== 'fallback') {
                // For user / subagent-callback turns, preserve any existing valid future self-trigger timer
                // instead of wiping it with a fallback reminder.
                const preserveFutureTimer =
                    claimedKind === 'user' &&
                    row.next_trigger_at !== null &&
                    row.next_trigger_at > finishedAt
                const nextTriggerAt = preserveFutureTimer
                    ? row.next_trigger_at
                    : finishedAt + BOT_FALLBACK_DELAY_MS
                const nextTriggerKind = preserveFutureTimer ? row.trigger_kind : 'fallback'
                const nextTriggerNote = preserveFutureTimer ? row.trigger_note : null
                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = NULL,
                            active_claim_kind = NULL,
                            active_claimed_at = NULL,
                            timer_set_in_current_run = 0,
                            consecutive_fallback_failures = 0,
                            next_trigger_at = ?,
                            trigger_kind = ?,
                            trigger_note = ?,
                            last_run_at = ?,
                            last_error = ?,
                            updated_at = ?
                        WHERE id = ?
                    `)
                    .run(nextTriggerAt, nextTriggerKind, nextTriggerNote, finishedAt, errorMessage, finishedAt, botId)
                settled = true
                return
            }

            // Fallback run itself failed
            const nextFailures = Number(row.consecutive_fallback_failures ?? 0) + 1
            if (nextFailures < BOT_MAX_CONSECUTIVE_FALLBACK_FAILURES) {
                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = NULL,
                            active_claim_kind = NULL,
                            active_claimed_at = NULL,
                            timer_set_in_current_run = 0,
                            consecutive_fallback_failures = ?,
                            next_trigger_at = ?,
                            trigger_kind = 'fallback',
                            trigger_note = NULL,
                            last_run_at = ?,
                            last_error = ?,
                            updated_at = ?
                        WHERE id = ?
                    `)
                    .run(
                        nextFailures,
                        finishedAt + BOT_FALLBACK_DELAY_MS,
                        finishedAt,
                        errorMessage,
                        finishedAt,
                        botId,
                    )
                settled = true
                return
            }

            // Reached 3 consecutive 3-minute fallback failures -> trip circuit breaker
            this.db
                .prepare(`
                    UPDATE bots
                    SET status = 'paused',
                        pause_reason = 'consecutive_failures',
                        active_claim_token = NULL,
                        active_claim_kind = NULL,
                        active_claimed_at = NULL,
                        timer_set_in_current_run = 0,
                        consecutive_fallback_failures = ?,
                        next_trigger_at = NULL,
                        trigger_kind = NULL,
                        trigger_note = NULL,
                        last_run_at = ?,
                        last_error = ?,
                        updated_at = ?
                    WHERE id = ?
                `)
                .run(nextFailures, finishedAt, errorMessage, finishedAt, botId)

            settled = true
            tripCircuitBreaker = true
            botNameForAlert = row.name
            sessionIdForAlert = row.session_id
            lastErrorForAlert = errorMessage
        })
        settleTx()

        if (!settled) {
            return null
        }

        if (tripCircuitBreaker) {
            await this.emitCircuitBreakerAlerts(
                sessionIdForAlert,
                botNameForAlert,
                lastErrorForAlert,
                finishedAt,
                rpcCtx,
            )
        }

        const updated = this.get(botId)
        this.broadcastBotsUpdated(rpcCtx)
        if (
            this.isGloballyEnabled() &&
            updated &&
            updated.status === 'active' &&
            updated.activeClaimToken === null &&
            typeof updated.nextTriggerAt === 'number' &&
            updated.nextTriggerAt <= finishedAt
        ) {
            this.notifiedDueTriggers.set(updated.id, finishedAt)
            this.broadcast(
                'bot:due',
                {
                    botId: updated.id,
                    sessionId: updated.sessionId,
                    nextTriggerAt: updated.nextTriggerAt,
                },
                rpcCtx,
            )
        }
        return updated
    }

    private async emitCircuitBreakerAlerts(
        sessionId: string,
        botName: string,
        lastError: string,
        timestamp: number,
        rpcCtx?: any,
    ): Promise<void> {
        let locale: string | undefined
        if (this.getLocale) {
            try {
                locale = await Promise.resolve(this.getLocale())
            } catch {
                locale = undefined
            }
        }
        const alertCopy = buildCircuitBreakerAlertMessage(botName, lastError, locale)
        const alertMarkdown = alertCopy.markdown
        const alertEntry = {
            id: `bot-alert-${crypto.randomUUID()}`,
            sessionId,
            kind: 'assistant' as const,
            version: 1 as const,
            createdAt: timestamp,
            completedAt: timestamp,
            visibility: 'visible' as const,
            status: 'error' as const,
            stopReason: 'error' as const,
            errorMessage: lastError,
            content: [{ type: 'text' as const, text: alertMarkdown }],
        }

        try {
            const existing = await this.sessionService.get(sessionId)
            const entries = Array.isArray(existing?.entries) ? [...existing.entries, alertEntry] : [alertEntry]
            await this.sessionService.set(sessionId, {
                entries,
                ...(existing?.entriesRevision !== undefined
                    ? { expectedEntriesRevision: existing.entriesRevision }
                    : {}),
                updatedAt: timestamp,
            })
            await this.sessionService.setMeta({
                id: sessionId,
                unread: true,
                updatedAt: timestamp,
            })
            this.broadcast('session:entries-updated', { sessionId }, rpcCtx)
            const meta = await this.sessionService.getMeta(sessionId)
            if (meta) {
                this.broadcast('session:meta-updated', meta, rpcCtx)
            }
        } catch (err) {
            console.warn('[cpa.core.bot] Failed to append circuit-breaker alert entry to session:', err)
        }

        if (this.notifySystemAlert) {
            try {
                await Promise.resolve(
                    this.notifySystemAlert({
                        sessionId,
                        title: alertCopy.title,
                        body: alertCopy.body,
                    }),
                )
            } catch (err) {
                console.warn('[cpa.core.bot] Failed to dispatch system alert notification:', err)
            }
        }
    }

    /**
     * Reclaims orphaned active claims left behind by a previous process exit and ensures
     * active overdue/interrupted bots are immediately eligible for execution.
     */
    recoverOnStartup(nowOverride?: number, options?: { coldStart?: boolean }): void {
        const now =
            typeof nowOverride === 'number' && Number.isFinite(nowOverride)
                ? nowOverride
                : this.now()

        this.notifiedDueTriggers.clear()
        if (options?.coldStart === false) {
            return
        }

        this.claimedTriggerKinds.clear()

        const recoverTx = this.db.transaction(() => {
            const claimedRows = this.db
                .prepare('SELECT * FROM bots WHERE active_claim_token IS NOT NULL')
                .all() as BotRow[]

            for (const row of claimedRows) {
                if (this.isSessionActive?.(row.session_id)) {
                    continue
                }
                const needsImmediateTrigger =
                    row.status === 'active' &&
                    (row.next_trigger_at === null || row.next_trigger_at <= now)
                const nextTriggerAt = needsImmediateTrigger ? now : row.next_trigger_at
                const nextTriggerKind = needsImmediateTrigger
                    ? (row.trigger_kind || 'self')
                    : row.trigger_kind

                this.db
                    .prepare(`
                        UPDATE bots
                        SET active_claim_token = NULL,
                            active_claim_kind = NULL,
                            active_claimed_at = NULL,
                            timer_set_in_current_run = 0,
                            next_trigger_at = ?,
                            trigger_kind = ?,
                            updated_at = ?
                        WHERE id = ?
                    `)
                    .run(nextTriggerAt, nextTriggerKind, now, row.id)
            }
        })
        recoverTx()
    }

    /**
     * Reaps genuinely orphaned runtime claims that exceeded zombieClaimTimeoutMs,
     * explicitly exempting runs still active in SessionRunRegistry or awaiting user ask input.
     */
    async reapStaleClaims(nowOverride?: number): Promise<number> {
        const now =
            typeof nowOverride === 'number' && Number.isFinite(nowOverride)
                ? nowOverride
                : this.now()
        const cutoff = now - this.zombieClaimTimeoutMs

        const candidates = this.db
            .prepare(`
                SELECT * FROM bots
                WHERE active_claim_token IS NOT NULL
                  AND active_claimed_at IS NOT NULL
                  AND active_claimed_at <= ?
            `)
            .all(cutoff) as BotRow[]

        let reaped = 0
        for (const row of candidates) {
            if (this.isSessionActive?.(row.session_id)) {
                continue
            }
            if (this.isSessionAwaitingAsk) {
                try {
                    const awaiting = await Promise.resolve(this.isSessionAwaitingAsk(row.session_id))
                    if (awaiting) {
                        continue
                    }
                } catch {
                    // Fail safe: keep claim if ask status cannot be verified
                    continue
                }
            }

            const updated = this.db
                .prepare(`
                    UPDATE bots
                    SET active_claim_token = NULL,
                        active_claim_kind = NULL,
                        active_claimed_at = NULL,
                        timer_set_in_current_run = 0,
                        next_trigger_at = CASE
                            WHEN status = 'active' AND (next_trigger_at IS NULL OR next_trigger_at <= ?) THEN ?
                            ELSE next_trigger_at
                        END,
                        trigger_kind = CASE
                            WHEN status = 'active' AND (next_trigger_at IS NULL OR next_trigger_at <= ?) THEN COALESCE(trigger_kind, 'self')
                            ELSE trigger_kind
                        END,
                        updated_at = ?
                    WHERE id = ? AND active_claim_token = ?
                `)
                .run(now, now, now, now, row.id, row.active_claim_token)

            if (updated.changes > 0) {
                if (row.active_claim_token) {
                    this.claimedTriggerKinds.delete(row.active_claim_token)
                }
                this.notifiedDueTriggers.delete(row.id)
                reaped += 1
            }
        }

        if (reaped > 0) {
            this.broadcastBotsUpdated()
        }
        return reaped
    }

    private startWatchdog(): void {
        if (this.watchdogTimer) return
        this.watchdogTimer = setInterval(() => {
            if (this.disposed || this.watchdogRunning) return
            this.watchdogRunning = true
            void this.runWatchdogTick().finally(() => {
                this.watchdogRunning = false
            })
        }, BOT_WATCHDOG_TICK_MS)
        if (typeof (this.watchdogTimer as any)?.unref === 'function') {
            ;(this.watchdogTimer as any).unref()
        }
    }

    private async runWatchdogTick(): Promise<void> {
        const now = this.now()
        await this.reapStaleClaims(now)

        if (!this.isGloballyEnabled()) {
            this.notifiedDueTriggers.clear()
            return
        }

        const dueRows = this.db
            .prepare(`
                SELECT id, session_id, next_trigger_at
                FROM bots
                WHERE status = 'active'
                  AND active_claim_token IS NULL
                  AND next_trigger_at IS NOT NULL
                  AND next_trigger_at <= ?
            `)
            .all(now) as Array<{ id: string; session_id: string; next_trigger_at: number }>

        for (const row of dueRows) {
            const lastNotifiedAt = this.notifiedDueTriggers.get(row.id) ?? 0
            // Re-announce due bots at most every 5 seconds until a client claims them
            if (now - lastNotifiedAt >= 5_000) {
                this.notifiedDueTriggers.set(row.id, now)
                this.broadcast('bot:due', {
                    botId: row.id,
                    sessionId: row.session_id,
                    nextTriggerAt: row.next_trigger_at,
                })
            }
        }
    }

    dispose(): void {
        this.disposed = true
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer)
            this.watchdogTimer = null
        }
        this.claimedTriggerKinds.clear()
        this.notifiedDueTriggers.clear()
    }
}
