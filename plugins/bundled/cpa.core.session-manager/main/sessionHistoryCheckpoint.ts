import { createHash, randomUUID, type Hash } from 'node:crypto'
import type { Database } from 'better-sqlite3'
import type { TurnPrefix } from './sessionTurnMetrics.js'

export interface HistoryCheckpoint {
    revision: string
    beforeTail: Hash
    tailStart: number
    turnIds: string[]
    activityBeforeTail: { latestEntryTimestamp: number; latestActivityTimestamp: number }
    turnPrefix?: TurnPrefix
    // Undefined if the first user is still in the mutable tail (or there is none).
    firstPromptBeforeTail?: number | null
    dimensions: string
}

// Feed exactly JSON.stringify(payloads), retaining the hash state immediately
// before the active entry and any following pending prompts.
export function hashHistory(payloads: string[], tailStart: number, prefix?: Hash) {
    const hash = prefix?.copy() ?? createHash('sha256').update('[')
    for (let start = 0; start < tailStart; start += 256) {
        const chunk = payloads.slice(start, Math.min(start + 256, tailStart))
        hash.update(JSON.stringify(chunk).slice(1, -1)).update(',')
    }
    const beforeTail = hash.copy()
    hash.update(JSON.stringify(payloads.slice(tailStart)).slice(1))
    return { beforeTail, revision: hash.digest('hex') }
}

// The guards live only on this connection. Local writes invalidate them in the
// same transaction; data_version also catches commits from other connections.
// Only one compact accounting prefix per session, never any message bodies.
export class SessionHistoryCheckpoints {
    private readonly recent = new Map<string, HistoryCheckpoint>()
    private readonly valid
    private readonly mark
    private readonly evict
    private readonly pageToken
    private readonly trackPages

    constructor(db: Database) {
        db.exec(`
            CREATE TEMP TABLE history_guards (session_id TEXT PRIMARY KEY, revision TEXT, version INTEGER, page_token TEXT) WITHOUT ROWID;
            CREATE TEMP TRIGGER invalidate_insert BEFORE INSERT ON main.session_entries BEGIN
                DELETE FROM history_guards WHERE session_id = NEW.session_id
                    OR session_id = (SELECT session_id FROM session_entries WHERE id = NEW.id);
            END;
            CREATE TEMP TRIGGER invalidate_update BEFORE UPDATE ON main.session_entries BEGIN
                DELETE FROM history_guards WHERE session_id IN (OLD.session_id, NEW.session_id)
                    OR session_id = (SELECT session_id FROM session_entries WHERE id = NEW.id);
            END;
            CREATE TEMP TRIGGER invalidate_delete AFTER DELETE ON main.session_entries BEGIN
                DELETE FROM history_guards WHERE session_id = OLD.session_id;
            END;
            CREATE TEMP TRIGGER invalidate_dimensions AFTER UPDATE OF project_id, parent_session_id, is_subagent ON main.sessions
            WHEN OLD.project_id IS NOT NEW.project_id OR OLD.parent_session_id IS NOT NEW.parent_session_id
                OR OLD.is_subagent IS NOT NEW.is_subagent BEGIN
                DELETE FROM history_guards WHERE session_id = OLD.id;
            END;
        `)
        this.valid = db.prepare(`
            SELECT 1 FROM history_guards WHERE session_id = ? AND revision = ?
                AND version = (SELECT data_version FROM pragma_data_version)
        `)
        this.evict = db.prepare('DELETE FROM history_guards WHERE session_id = ?')
        this.mark = db.prepare(`
            INSERT OR REPLACE INTO history_guards VALUES (?, ?, (SELECT data_version FROM pragma_data_version), ?)
        `)
        this.pageToken = db.prepare(`
            SELECT page_token FROM history_guards WHERE session_id = ? AND version = (SELECT data_version FROM pragma_data_version)
        `).pluck()
        // Starting a paged read must never revive an obsolete write checkpoint.
        this.trackPages = db.prepare(`
            INSERT INTO history_guards (session_id, version, page_token) VALUES (?, (SELECT data_version FROM pragma_data_version), ?)
            ON CONFLICT(session_id) DO UPDATE SET revision = CASE WHEN version = excluded.version THEN revision END,
                version = excluded.version, page_token = excluded.page_token
        `)
    }

    pageVersion(sessionId: string, start = false): string | undefined {
        const token = this.pageToken.get(sessionId) as string | null | undefined
        if (token || !start) return token ?? undefined
        const fresh = randomUUID()
        this.trackPages.run(sessionId, fresh)
        return fresh
    }

    get(sessionId: string, dimensions?: string): HistoryCheckpoint | undefined {
        const checkpoint = this.recent.get(sessionId)
        if (!checkpoint || (dimensions !== undefined && checkpoint.dimensions !== dimensions)) return undefined
        return this.valid.get(sessionId, checkpoint.revision) ? checkpoint : undefined
    }

    save(sessionId: string, checkpoint: HistoryCheckpoint, pageVersion?: string): void {
        this.mark.run(sessionId, checkpoint.revision, pageVersion ?? null)
        this.recent.delete(sessionId)
        this.recent.set(sessionId, checkpoint)
        if (this.recent.size > 64) {
            const oldest = this.recent.keys().next().value!
            this.evict.run(oldest)
            this.recent.delete(oldest)
        }
    }
}
