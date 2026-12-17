import type { Database as DatabaseType } from 'better-sqlite3'
import * as path from 'node:path'
import { BOT_PROTOCOL_VERSION } from '../shared/botPrompt.js'
import type { BotItem, BotPauseReason, BotStatus, BotTriggerKind } from '../shared/botTypes.js'

export interface BotRow {
    id: string
    name: string
    model_id: string
    reasoning_effort: string | null
    system_prompt: string
    session_id: string
    status: string
    pause_reason: string | null
    next_trigger_at: number | null
    trigger_kind: string | null
    trigger_note: string | null
    last_timer_delay_ms: number | null
    active_claim_token: string | null
    active_claim_kind: string | null
    active_claim_note: string | null
    active_claimed_at: number | null
    prompt_revision: number
    protocol_version: number
    timer_set_in_current_run: number
    consecutive_fallback_failures: number
    last_run_at: number | null
    last_error: string | null
    created_at: number
    updated_at: number
}

export const BOTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    model_id TEXT NOT NULL,
    reasoning_effort TEXT,
    system_prompt TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active',
    pause_reason TEXT,
    next_trigger_at INTEGER,
    trigger_kind TEXT,
    trigger_note TEXT,
    last_timer_delay_ms INTEGER,
    active_claim_token TEXT,
    active_claim_kind TEXT,
    active_claim_note TEXT,
    active_claimed_at INTEGER,
    prompt_revision INTEGER NOT NULL DEFAULT 0,
    protocol_version INTEGER NOT NULL DEFAULT ${BOT_PROTOCOL_VERSION},
    timer_set_in_current_run INTEGER NOT NULL DEFAULT 0,
    consecutive_fallback_failures INTEGER NOT NULL DEFAULT 0,
    last_run_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_bots_status_trigger
    ON bots(status, next_trigger_at);
`

/**
 * Ensures the independent bots table and indexes exist on the shared SQLite connection.
 * Also invalidates persisted enhanced session system prompts once when the built-in Bot protocol version advances.
 */
export function ensureBotsSchema(db: DatabaseType): void {
    db.exec(BOTS_TABLE_SQL)
    const cols = db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>
    const existing = new Set(cols.map((c) => c.name))
    if (!existing.has('active_claim_kind')) {
        db.exec('ALTER TABLE bots ADD COLUMN active_claim_kind TEXT')
    }
    if (!existing.has('active_claim_note')) {
        db.exec('ALTER TABLE bots ADD COLUMN active_claim_note TEXT')
    }
    if (!existing.has('last_timer_delay_ms')) {
        db.exec('ALTER TABLE bots ADD COLUMN last_timer_delay_ms INTEGER')
    }
    if (!existing.has('prompt_revision')) {
        db.exec('ALTER TABLE bots ADD COLUMN prompt_revision INTEGER NOT NULL DEFAULT 0')
    }
    if (!existing.has('protocol_version')) {
        db.exec('ALTER TABLE bots ADD COLUMN protocol_version INTEGER NOT NULL DEFAULT 1')
    }

    const staleBots = db
        .prepare('SELECT id, session_id FROM bots WHERE COALESCE(protocol_version, 1) < ?')
        .all(BOT_PROTOCOL_VERSION) as Array<{ id: string; session_id: string }>
    if (staleBots.length > 0) {
        const sessionCols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
        const sessionColNames = new Set(sessionCols.map((c) => c.name))
        const hasSessionPromptCols =
            sessionColNames.has('system_prompt') && sessionColNames.has('system_prompt_revision')
        const migrateTx = db.transaction(() => {
            db.prepare(
                `
                UPDATE bots
                SET protocol_version = ?,
                    prompt_revision = COALESCE(prompt_revision, 0) + 1
                WHERE COALESCE(protocol_version, 1) < ?
                `,
            ).run(BOT_PROTOCOL_VERSION, BOT_PROTOCOL_VERSION)
            if (hasSessionPromptCols) {
                const clearSessionPrompt = db.prepare(
                    `
                    UPDATE sessions
                    SET system_prompt = NULL,
                        system_prompt_revision = COALESCE(system_prompt_revision, 0) + 1
                    WHERE id = ?
                    `,
                )
                for (const row of staleBots) {
                    clearSessionPrompt.run(row.session_id)
                }
            }
        })
        migrateTx()
    }
}

function normalizeStatus(value: string): BotStatus {
    return value === 'paused' ? 'paused' : 'active'
}

function normalizePauseReason(value: string | null): BotPauseReason | null {
    if (value === 'user' || value === 'consecutive_failures') {
        return value
    }
    return null
}

function normalizeTriggerKind(value: string | null): BotTriggerKind | null {
    if (value === 'initial' || value === 'self' || value === 'fallback') {
        return value
    }
    return null
}

export function resolveBotWorkingDirectory(botsRootDir: string, botId: string): string {
    return path.join(botsRootDir, botId)
}

export function mapBotRow(row: BotRow, botsRootDir: string): BotItem {
    return {
        id: row.id,
        name: row.name,
        modelId: row.model_id,
        ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort } : {}),
        systemPrompt: row.system_prompt ?? '',
        sessionId: row.session_id,
        status: normalizeStatus(row.status),
        pauseReason: normalizePauseReason(row.pause_reason),
        nextTriggerAt: row.next_trigger_at ?? null,
        triggerKind: normalizeTriggerKind(row.trigger_kind),
        triggerNote: row.trigger_note ?? null,
        lastTimerDelayMs:
            typeof row.last_timer_delay_ms === 'number' && Number.isFinite(row.last_timer_delay_ms)
                ? row.last_timer_delay_ms
                : null,
        activeClaimToken: row.active_claim_token ?? null,
        activeClaimedAt: row.active_claimed_at ?? null,
        timerSetInCurrentRun: Boolean(row.timer_set_in_current_run),
        consecutiveFallbackFailures: Number(row.consecutive_fallback_failures ?? 0),
        lastRunAt: row.last_run_at ?? null,
        lastError: row.last_error ?? null,
        promptRevision: Number(row.prompt_revision ?? 0),
        workingDirectory: resolveBotWorkingDirectory(botsRootDir, row.id),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    }
}
