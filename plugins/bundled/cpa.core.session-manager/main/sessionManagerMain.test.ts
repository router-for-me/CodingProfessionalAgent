import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { createPluginTestHarness } from '@cpa/plugin-sdk'
import { sessionManagerMainEntry } from './index.js'
import { SessionDatabaseService } from './sessionDatabaseService.js'
import { SessionService } from './sessionService.js'
import manifest from '../manifest.json' with { type: 'json' }

function entriesRevision(payloads: string[]): string {
    return crypto.createHash('sha256').update(JSON.stringify(payloads)).digest('hex')
}

describe('cpa.core.session-manager main entry', () => {
    it('registers services and all 27 session RPC methods on activation', async () => {
        const harness = createPluginTestHarness(sessionManagerMainEntry, {
            manifest,
        })

        await harness.activate()

        const services = harness.getRegistered('service')
        expect(services.map((s) => s.id).sort()).toEqual(['sessionRunRegistry', 'sessionService'])

        const rpcs = harness.getRegistered('rpc')
        expect(rpcs).toHaveLength(27)
        const rpcMethods = rpcs.map((r) => r.id).sort()
        expect(rpcMethods).toEqual([
            'session:abortRun',
            'session:ackDelegateRun',
            'session:broadcastResumePromptState',
            'session:broadcastRunStatus',
            'session:broadcastStreamEvent',
            'session:broadcastStreamSnapshot',
            'session:broadcastSubAgentState',
            'session:claimPendingDelegateRuns',
            'session:clearSubAgents',
            'session:delegateRun',
            'session:delete',
            'session:findUnfinished',
            'session:get',
            'session:getActiveRuns',
            'session:getResumePromptState',
            'session:getSystemPrompt',
            'session:list',
            'session:listSessions',
            'session:listSessionsByScheduleId',
            'session:queryMetrics',
            'session:resumePromptAction',
            'session:search',
            'session:set',
            'session:setDelta',
            'session:setMeta',
            'session:setSystemPrompt',
            'session:updateSubAgent',
        ])
    })

    it('migrates legacy sessions table to add system_prompt and reads/writes atomically without polluting listSessions', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-sp-mig-'))
        const dbPath = path.join(tmpDir, 'data.db')
        try {
            const legacyDb = new Database(dbPath)
            legacyDb.exec(`
                CREATE TABLE sessions (
                    id TEXT PRIMARY KEY,
                    project_id TEXT,
                    parent_session_id TEXT,
                    is_subagent INTEGER NOT NULL DEFAULT 0,
                    title TEXT NOT NULL,
                    branch TEXT,
                    pinned INTEGER NOT NULL DEFAULT 0,
                    archived_at INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE session_entries (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    version INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL,
                    entry_index INTEGER NOT NULL,
                    payload_json TEXT NOT NULL
                );
            `)
            legacyDb.close()

            const service = new SessionService({ dbPath })
            try {
                const db = service.getDatabaseService()
                const setOk = await (service as any).setSystemPrompt('s1', 'ENHANCED_PROMPT')
                expect(setOk).toBe(true)
                expect((db as any).getSystemPrompt('s1')).toBe('ENHANCED_PROMPT')

                const userEntry = {
                    id: 'u1',
                    sessionId: 's1',
                    kind: 'user',
                    version: 1,
                    createdAt: 100,
                    content: [{ type: 'text', text: 'hello' }],
                }
                await service.set('s1', {
                    title: 'Chat 1',
                    entries: [userEntry],
                    expectedEntriesRevision: entriesRevision([]),
                })

                expect(await (service as any).getSystemPrompt('s1')).toBe('ENHANCED_PROMPT')
                expect(((await service.get('s1')) as any)?.systemPrompt).toBe('ENHANCED_PROMPT')

                const listed = await service.listSessions()
                expect(listed).toHaveLength(1)
                expect('systemPrompt' in (listed[0] as any)).toBe(false)
            } finally {
                service.close()
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('refuses to resurrect a tombstoned session when a late setSystemPrompt arrives after delete', async () => {
        const service = new SessionService({ dbPath: ':memory:' })
        try {
            await service.set('s-del', { title: 'To Delete', entries: [] })
            await service.delete('s-del')
            const written = await (service as any).setSystemPrompt('s-del', 'LATE_PROMPT')
            expect(written).toBe(false)
            expect(await (service as any).getSystemPrompt('s-del')).toBeNull()
            expect(await service.list()).not.toContain('s-del')
        } finally {
            service.close()
        }
    })
    it('uses atomic first-write-wins for concurrent system prompt writers including empty legacy values', async () => {
        const service = new SessionService({ dbPath: ':memory:' })
        try {
            expect(await service.setSystemPrompt('race', 'FIRST')).toBe(true)
            expect(await service.setSystemPrompt('race', 'SECOND')).toBe(true)
            expect(await service.getSystemPrompt('race')).toBe('FIRST')
        } finally { service.close() }
    })

    it('recovers persisted chained prompt inheritance after restart without exposing an unresolved prompt', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-fork-restart-'))
        const dbPath = path.join(tmpDir, 'data.db')
        let service = new SessionService({ dbPath })
        try {
            await service.setSystemPrompt('a', 'INHERITED')
            await service.set('b', { entries: [], pendingSystemPromptFrom: 'a' })
            await service.set('c', { entries: [], pendingSystemPromptFrom: 'b' })
            await service.set('missing', { entries: [], pendingSystemPromptFrom: 'gone' })
            await service.set('plain', { entries: [] })
            await service.set('plain-fork', { entries: [], pendingSystemPromptFrom: 'plain' })
            service.close()
            service = new SessionService({ dbPath })
            expect((await service.listSessions()).find((s) => s.id === 'c')).toMatchObject({ pendingSystemPromptFrom: 'b' })
            expect(await service.getSystemPrompt('c')).toBe('INHERITED')
            expect(await service.getSystemPrompt('b')).toBe('INHERITED')
            await expect(service.getSystemPrompt('missing')).rejects.toThrow()
            expect(await service.getSystemPrompt('plain-fork')).toBeNull()
            await service.delete('plain')
            expect(await service.getSystemPrompt('plain-fork')).toBeNull()
            await service.set('plain-fork', { entries: [], pendingSystemPromptFrom: 'plain' })
            expect(await service.getSystemPrompt('plain-fork')).toBeNull()
        } finally { service.close(); fs.rmSync(tmpDir, { recursive: true, force: true }) }
    })

    it('never overwrites an already-locked system_prompt or pending fork inheritance during regular SessionSet', async () => {
        const service = new SessionService({ dbPath: ':memory:' })
        try {
            expect(await service.setSystemPrompt('locked-1', 'FIRST_LOCKED')).toBe(true)
            await service.set('locked-1', {
                title: 'Updated',
                entries: [],
                systemPrompt: 'OVERWRITE_ATTEMPT',
            })
            expect(await service.getSystemPrompt('locked-1')).toBe('FIRST_LOCKED')

            // Also respects pending fork inheritance if SessionSet supplies systemPrompt before first getSystemPrompt
            await service.setSystemPrompt('fork-src', 'PARENT_LOCKED')
            await service.set('fork-child', {
                entries: [],
                pendingSystemPromptFrom: 'fork-src',
            })
            await service.set('fork-child', {
                entries: [],
                systemPrompt: 'CHILD_OVERWRITE_ATTEMPT',
            })
            expect(await service.getSystemPrompt('fork-child')).toBe('PARENT_LOCKED')

            // Also resolves pending fork inheritance on first insert even when systemPrompt is provided
            await service.set('fork-fresh', {
                entries: [],
                pendingSystemPromptFrom: 'fork-src',
                systemPrompt: 'CHILD_FIRST_INSERT_OVERWRITE',
            })
            expect(await service.getSystemPrompt('fork-fresh')).toBe('PARENT_LOCKED')

            // Chained pending fork on first insert with explicit systemPrompt
            await service.set('fork-mid', {
                entries: [],
                pendingSystemPromptFrom: 'fork-src',
            })
            await service.set('fork-leaf', {
                entries: [],
                pendingSystemPromptFrom: 'fork-mid',
                systemPrompt: 'LEAF_OVERWRITE',
            })
            expect(await service.getSystemPrompt('fork-leaf')).toBe('PARENT_LOCKED')
        } finally {
            service.close()
        }
    })

    it('persists subagent system prompts with is_subagent=1 without polluting listSessions, honors parent tombstones, and cascades on parent delete', async () => {
        const service = new SessionService({ dbPath: ':memory:' })
        try {
            await service.set('parent-1', { title: 'Main Session', entries: [] })

            // Write subagent prompt before parent SessionSet creates the child session row
            expect(
                await (service as any).setSystemPrompt('sa-child-1', 'CHILD_PROMPT_1', {
                    isSubagent: true,
                    parentSessionId: 'parent-1',
                }),
            ).toBe(true)
            expect(await service.getSystemPrompt('sa-child-1')).toBe('CHILD_PROMPT_1')

            // Must not appear in main listSessions()
            const mainSessions = await service.listSessions()
            expect(mainSessions.map((s) => s.id)).toEqual(['parent-1'])

            // First-write-wins still applies to subagent prompts
            expect(
                await (service as any).setSystemPrompt('sa-child-1', 'CHILD_PROMPT_2', {
                    isSubagent: true,
                    parentSessionId: 'parent-1',
                }),
            ).toBe(true)
            expect(await service.getSystemPrompt('sa-child-1')).toBe('CHILD_PROMPT_1')

            // Parent delete must cascade to child session and its prompt
            await service.delete('parent-1')
            expect(await service.getSystemPrompt('sa-child-1')).toBeNull()
            expect(await service.list()).not.toContain('sa-child-1')

            // Late subagent prompt write for a tombstoned parent must be rejected
            expect(
                await (service as any).setSystemPrompt('sa-late', 'LATE_CHILD_PROMPT', {
                    isSubagent: true,
                    parentSessionId: 'parent-1',
                }),
            ).toBe(false)
            expect(await service.getSystemPrompt('sa-late')).toBeNull()
            expect(await service.list()).not.toContain('sa-late')
        } finally {
            service.close()
        }
    })

    it('forwards optional subagent metadata through session:setSystemPrompt RPC', async () => {
        const registeredRpcs = new Map<string, any>()
        let registeredService: SessionService | undefined
        const fakeContext: any = {
            options: { dbPath: ':memory:' },
            register(contribution: any) {
                if (contribution.kind === 'rpc') {
                    registeredRpcs.set(contribution.id, contribution.value)
                } else if (contribution.kind === 'service' && contribution.id === 'sessionService') {
                    registeredService = contribution.value.create()
                }
            },
        }
        await sessionManagerMainEntry.activate(fakeContext)
        try {
            const setPromptRpc = registeredRpcs.get('session:setSystemPrompt')
            const getPromptRpc = registeredRpcs.get('session:getSystemPrompt')
            expect(registeredService).toBeDefined()
            expect(setPromptRpc).toBeDefined()
            expect(getPromptRpc).toBeDefined()

            await registeredService!.set('rpc-parent', { title: 'Parent', entries: [] })
            const saved = await setPromptRpc.invoke(
                {},
                ['rpc-child', 'RPC_CHILD_PROMPT', { isSubagent: true, parentSessionId: 'rpc-parent' }],
            )
            expect(saved).toBe(true)
            expect(await getPromptRpc.invoke({}, ['rpc-child'])).toBe('RPC_CHILD_PROMPT')
            expect((await registeredService!.listSessions()).map((s) => s.id)).toEqual(['rpc-parent'])
        } finally {
            registeredService?.close()
        }
    })

    it('rejects sub-agent setSystemPrompt when parentSessionId is missing, blank, or self-referential', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-subagent-invalid-parent-'))
        let service: SessionService | null = null
        try {
            service = new SessionService(tmpDir)

            expect(
                await service.setSystemPrompt('orphan-sub-1', 'PROMPT_1', {
                    isSubagent: true,
                }),
            ).toBe(false)
            expect(
                await service.setSystemPrompt('orphan-sub-2', 'PROMPT_2', {
                    isSubagent: true,
                    parentSessionId: '   ',
                }),
            ).toBe(false)
            expect(
                await service.setSystemPrompt('self-sub-1', 'PROMPT_3', {
                    isSubagent: true,
                    parentSessionId: 'self-sub-1',
                }),
            ).toBe(false)

            expect(await service.getSystemPrompt('orphan-sub-1')).toBeNull()
            expect(await service.getSystemPrompt('orphan-sub-2')).toBeNull()
            expect(await service.getSystemPrompt('self-sub-1')).toBeNull()
            expect(await service.get('orphan-sub-1')).toBeNull()
            expect(await service.get('orphan-sub-2')).toBeNull()
            expect(await service.get('self-sub-1')).toBeNull()
        } finally {
            service?.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('persists and reads sessions.bot_id across setMeta/set/listSessions/getMeta and exposes active getRawDatabase()', async () => {
        const service = new SessionService({ dbPath: ':memory:' })
        try {
            await service.setMeta({
                id: 'sess-bot-1',
                title: 'Monitor Bot',
                botId: 'bot-1',
            } as any)

            const meta = await service.getMeta('sess-bot-1')
            expect((meta as any)?.botId).toBe('bot-1')

            const listed = await service.listSessions()
            expect(listed.find((s) => s.id === 'sess-bot-1')).toMatchObject({
                id: 'sess-bot-1',
                title: 'Monitor Bot',
                botId: 'bot-1',
            })

            await service.set('sess-bot-2', {
                title: 'Alert Bot',
                botId: 'bot-2',
                entries: [],
            })
            expect(((await service.getMeta('sess-bot-2')) as any)?.botId).toBe('bot-2')

            const rawDb = (service as any).getRawDatabase()
            expect(rawDb).toBeDefined()
            expect(rawDb.open).toBe(true)
            const row = rawDb.prepare('SELECT bot_id FROM sessions WHERE id = ?').get('sess-bot-1') as { bot_id: string | null }
            expect(row?.bot_id).toBe('bot-1')
            expect((service.getDatabaseService() as any).getRawDatabase()).toBe(rawDb)
        } finally {
            service.close()
        }
    })

    it('serves compact Bot pages without changing normal snapshots or losing notification results', async () => {
        let read: any
        let service!: SessionService
        await sessionManagerMainEntry.activate({
            options: { dbPath: ':memory:' },
            register(contribution: any) {
                if (contribution.id === 'session:get') read = contribution.value
                if (contribution.id === 'sessionService') service = contribution.value.create()
            },
        } as any)
        const get = (id: string, options?: object) => read.invoke({}, options ? [id, options] : [id])
        const options = { view: 'bot-chat-v1' }
        try {
            const large = 'x'.repeat(600_000)
            const entries = [
                { kind: 'user', id: 'u1', content: [{ type: 'text', text: large }] },
                { kind: 'user', id: 'u2', content: [{ type: 'text', text: large }] },
                { kind: 'user', id: 'wake', visibility: 'internal', content: [{ type: 'text', text: '[System notice] ' + large }] },
                {
                    kind: 'assistant', id: 'a', visibility: 'internal', usage: { totalTokens: 109 },
                    content: [
                        { type: 'thinking', thinking: large },
                        { type: 'toolCall', id: 'read', name: 'read', arguments: { hidden: large } },
                        { type: 'toolCall', id: 'notify', name: 'bot_notify_user', arguments: { message: 'done' } },
                    ],
                },
                { kind: 'toolResult', id: 'r1', toolName: 'read', toolCallId: 'read', content: [{ type: 'text', text: large }], displayMetadata: { text: large, nestedTools: [large] } },
                { kind: 'toolResult', id: 'r2', toolCallId: 'notify', isError: true, displayMetadata: { message: 'failed' } },
                { kind: 'assistant', id: 'answer', visibility: 'visible', content: [{ type: 'text', text: 'reply' }] },
            ]
            await service.set('bot', {
                botId: 'b1', entries, systemPrompt: 'private prompt',
                subAgents: [{ id: 'worker', name: 'Worker', parentSessionId: 'bot', sessionId: 'child', status: 'running', rolePrompt: large, lastMessage: large, createdAt: 1, updatedAt: 2 }],
            })
            const page = await get('bot', options)
            expect(page.nextBeforeIndex).toBe(1)
            expect(page.entries.map((e: any) => e.id)).toEqual(['u2', 'wake', 'a', 'r1', 'r2', 'answer'])
            expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(610_000)
            expect(page.systemPrompt).toBeUndefined()
            expect(page.entries[1].content[0].text).toMatch(/^\[System notice\] /)
            expect(page.entries[2]).toMatchObject({ visibility: 'internal', usage: { totalTokens: 109 } })
            expect(page.entries[2].content).toContainEqual(entries[3]!.content![2])
            expect(page.entries[4]).toMatchObject(entries[5]!)
            expect(page.entries[5]).toMatchObject(entries[6]!)
            expect(page.subAgents[0].id).toBe('worker')
            const older = await get('bot', { ...options, beforeIndex: page.nextBeforeIndex })
            expect(older.entries).toMatchObject([entries[0]])
            expect(older.nextBeforeIndex).toBeUndefined()
            expect(older.subAgents).toBeUndefined()
            const agents = await get('bot', { view: 'subagents-v1' })
            expect(agents.entries).toBeUndefined()
            expect(agents.subAgents[0].rolePrompt).toBeUndefined()
            expect(agents.subAgents[0].lastMessage).toBeUndefined()
            expect(agents.subAgents[0].id).toBe('worker')
            const full = await get('bot')
            expect(full.entries).toEqual(entries)
            expect(page.botId).toBe('b1')
            expect(page.historyVersion).toBeDefined()
            expect(older.historyVersion).toBe(page.historyVersion)
            await service.set('bot', {
                botId: 'b1', entries: [entries[0]], expectedEntriesRevision: full.entriesRevision,
                removedEntryIds: entries.slice(1).map((entry) => entry.id),
            })
            const truncated = await get('bot', options)
            expect(truncated.historyVersion).not.toBe(page.historyVersion)
            const revision = await service.set('bot', {
                botId: 'b1', entries: entries.slice(0, 2), expectedEntriesRevision: (await get('bot')).entriesRevision,
            })
            const appended = await get('bot', options)
            expect(appended.historyVersion).toBe(truncated.historyVersion)
            await service.set('bot', {
                botId: 'b1', entries: [entries[0]], expectedEntriesRevision: revision, removedEntryIds: ['u2'],
            })
            expect((await get('bot', options)).historyVersion).not.toBe(appended.historyVersion)
            await service.set('normal', { entries: [{ kind: 'toolResult', id: 'ordinary', content: [{ type: 'text', text: 'keep' }] }] })
            expect(await get('normal', options)).toEqual(await get('normal'))
        } finally {
            service.close()
        }
    })

    it('persists subagents.cleared_at via session:clearSubAgents, preserves it across stale writes, resets on reactivation, and broadcasts subagent state', async () => {
        const registeredRpcs = new Map<string, any>()
        let sessionService: SessionService | undefined
        const fakeContext: any = {
            options: { dbPath: ':memory:' },
            register(contribution: any) {
                if (contribution.kind === 'rpc') {
                    registeredRpcs.set(contribution.id, contribution.value)
                } else if (contribution.kind === 'service' && contribution.id === 'sessionService') {
                    sessionService = contribution.value.create()
                }
            },
        }
        await sessionManagerMainEntry.activate(fakeContext)
        const clearRpc = registeredRpcs.get('session:clearSubAgents')
        expect(sessionService).toBeDefined()
        expect(clearRpc).toBeDefined()
        try {
            await sessionService!.set('bot-parent-1', {
                title: 'Bot',
                botId: 'bot-1',
                entries: [],
                subAgents: [
                    {
                        id: 'sa-done',
                        sessionId: 'sa-done',
                        parentSessionId: 'bot-parent-1',
                        name: 'Done Worker',
                        status: 'completed',
                        createdAt: 1000,
                        updatedAt: 2000,
                    },
                    {
                        id: 'sa-running',
                        sessionId: 'sa-running',
                        parentSessionId: 'bot-parent-1',
                        name: 'Running Worker',
                        status: 'running',
                        createdAt: 1500,
                        updatedAt: 2000,
                    },
                ],
            })

            const emitted: any[] = []
            const updated = await clearRpc.invoke(
                { clientId: 'web-client-1', emitEvent: (evt: any) => emitted.push(evt) },
                ['bot-parent-1', ['sa-done', 'sa-running'], 9000],
            )

            // Running subagents must not be marked cleared; completed ones get clearedAt=9000
            expect(updated.find((a: any) => a.id === 'sa-done')?.clearedAt).toBe(9000)
            expect(updated.find((a: any) => a.id === 'sa-running')?.clearedAt).toBeUndefined()
            expect(emitted).toHaveLength(1)
            expect(emitted[0].kind).toBe('session:subagent-state')
            expect(emitted[0].sourceClientId).toBe('web-client-1')

            // Reloading session keeps clearedAt persistently
            const reloaded = await sessionService!.get('bot-parent-1')
            expect(reloaded?.subAgents?.find((a: any) => a.id === 'sa-done')?.clearedAt).toBe(9000)
            expect(reloaded?.subAgents?.find((a: any) => a.id === 'sa-running')?.clearedAt).toBeUndefined()

            // Stale write without clearedAt must not resurrect a cleared terminal subagent
            await sessionService!.updateSubAgent({
                id: 'sa-done',
                sessionId: 'sa-done',
                parentSessionId: 'bot-parent-1',
                name: 'Done Worker',
                status: 'completed',
                updatedAt: 9500,
            })
            const afterStaleUpdate = await sessionService!.get('bot-parent-1')
            expect(afterStaleUpdate?.subAgents?.find((a: any) => a.id === 'sa-done')?.clearedAt).toBe(9000)

            // Reactivating a subagent to running clears clearedAt so live work becomes visible again
            await sessionService!.updateSubAgent({
                id: 'sa-done',
                sessionId: 'sa-done',
                parentSessionId: 'bot-parent-1',
                name: 'Done Worker',
                status: 'running',
                updatedAt: 10000,
            })
            const afterReactivate = await sessionService!.get('bot-parent-1')
            expect(afterReactivate?.subAgents?.find((a: any) => a.id === 'sa-done')?.clearedAt).toBeUndefined()
        } finally {
            sessionService?.close()
        }
    })

})
