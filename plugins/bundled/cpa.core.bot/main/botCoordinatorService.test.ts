import { describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createPluginTestHarness } from '@cpa/plugin-sdk'
import { SessionService } from '../../cpa.core.session-manager/main/sessionService.js'
import {
    BOT_FALLBACK_DELAY_MS,
    BotCoordinatorService,
} from './botCoordinatorService.js'
import { botMainEntry } from './index.js'
import manifest from '../manifest.json' with { type: 'json' }

function createFixture(
    initialNow = 1_700_000_000_000,
    options?: { isGloballyEnabled?: () => boolean },
) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-bot-test-'))
    const sessionsDir = path.join(tmpDir, 'sessions')
    const botsRootDir = path.join(tmpDir, 'bots')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const dbPath = path.join(sessionsDir, 'data.db')

    let currentNow = initialNow
    const events: any[] = []
    const alertSpy = vi.fn()
    const sessionService = new SessionService({ dbPath })
    const coordinator = new BotCoordinatorService({
        sessionService,
        botsRootDir,
        now: () => currentNow,
        emitEvent: (event) => {
            events.push(event)
        },
        notifySystemAlert: alertSpy,
        isGloballyEnabled: options?.isGloballyEnabled,
    })

    const cleanup = () => {
        coordinator.dispose()
        sessionService.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }

    return {
        tmpDir,
        dbPath,
        botsRootDir,
        sessionService,
        coordinator,
        events,
        alertSpy,
        getNow: () => currentNow,
        setNow: (value: number) => {
            currentNow = value
        },
        advance: (ms: number) => {
            currentNow += ms
        },
        cleanup,
    }
}

describe('BotCoordinatorService', () => {
    it('supports unlimited bots, links bots table with sessions, creates working dir, clears cached system_prompt on model/prompt edit, and cascades delete', async () => {
        const fx = createFixture(1_000_000)
        try {
            const created = []
            for (let i = 1; i <= 5; i++) {
                created.push(
                    await fx.coordinator.create({
                        name: `Bot ${i}`,
                        modelId: 'gpt-5.2',
                        reasoningEffort: 'medium',
                        systemPrompt: `Monitor task ${i}`,
                    }),
                )
            }

            expect(fx.coordinator.list()).toHaveLength(5)
            const bot = created[0]!
            expect(bot.status).toBe('active')
            expect(bot.triggerKind).toBe('initial')
            expect(bot.nextTriggerAt).toBe(1_000_000)
            expect(fs.existsSync(bot.workingDirectory)).toBe(true)
            expect(bot.workingDirectory).toBe(path.join(fx.botsRootDir, bot.id))

            // Linked session row has botId and metadata
            const sessionMeta = await fx.sessionService.getMeta(bot.sessionId)
            expect(sessionMeta).toMatchObject({
                id: bot.sessionId,
                title: 'Bot 1',
                botId: bot.id,
                modelId: 'gpt-5.2',
                reasoningEffort: 'medium',
            })

            // Persist a cached enhanced system prompt on the bot session
            expect(await fx.sessionService.setSystemPrompt(bot.sessionId, 'ENHANCED_V1')).toBe(true)
            expect(await fx.sessionService.getSystemPrompt(bot.sessionId)).toBe('ENHANCED_V1')

            // Updating name alone keeps cached enhanced system prompt
            const renamed = await fx.coordinator.update(bot.id, { name: 'Bot 1 Renamed' })
            expect(renamed.name).toBe('Bot 1 Renamed')
            expect(await fx.sessionService.getSystemPrompt(bot.sessionId)).toBe('ENHANCED_V1')
            expect((await fx.sessionService.getMeta(bot.sessionId))?.title).toBe('Bot 1 Renamed')

            // Updating systemPrompt clears cached enhanced system prompt
            await fx.coordinator.update(bot.id, { systemPrompt: 'Updated monitor rules' })
            expect(await fx.sessionService.getSystemPrompt(bot.sessionId)).toBeNull()

            // Re-cache and update modelId -> also clears cached enhanced system prompt
            expect(await fx.sessionService.setSystemPrompt(bot.sessionId, 'ENHANCED_V2')).toBe(true)
            const modelChanged = await fx.coordinator.update(bot.id, { modelId: 'claude-opus-4-6' })
            expect(modelChanged.modelId).toBe('claude-opus-4-6')
            expect(await fx.sessionService.getSystemPrompt(bot.sessionId)).toBeNull()
            expect((await fx.sessionService.getMeta(bot.sessionId))?.modelId).toBe('claude-opus-4-6')

            // Delete cascades both bots row and sessions row and emits abort-run
            await fx.coordinator.delete(bot.id)
            expect(fx.coordinator.get(bot.id)).toBeNull()
            expect(fx.coordinator.list()).toHaveLength(4)
            expect(await fx.sessionService.getMeta(bot.sessionId)).toBeNull()
            expect(fx.events.some((e) => e.kind === 'bot:abort-run')).toBe(true)
        } finally {
            fx.cleanup()
        }
    })

    it('enforces single future trigger per run and rejects a second setTimer call without overwriting the first (Review Focus #1)', async () => {
        const fx = createFixture(2_000_000)
        try {
            const bot = await fx.coordinator.create({
                name: 'Single Timer Bot',
                modelId: 'gpt-5.2',
                systemPrompt: 'Check server health',
            })

            const claim = fx.coordinator.claimRun(bot.id)
            expect(claim).not.toBeNull()
            expect(claim!.triggerKind).toBe('initial')

            // Reject invalid delay values
            expect(() =>
                fx.coordinator.setTimer({
                    botId: bot.id,
                    claimToken: claim!.claimToken,
                    delaySeconds: 0,
                }),
            ).toThrow()

            // First setTimer succeeds
            const afterFirst = fx.coordinator.setTimer({
                botId: bot.id,
                claimToken: claim!.claimToken,
                delaySeconds: 600,
                note: 'Check again in 10 minutes',
            })
            expect(afterFirst.nextTriggerAt).toBe(2_000_000 + 600_000)
            expect(afterFirst.triggerKind).toBe('self')
            expect(afterFirst.triggerNote).toBe('Check again in 10 minutes')
            expect(afterFirst.timerSetInCurrentRun).toBe(true)

            // Second setTimer in same run MUST be rejected and preserve original +600s trigger
            expect(() =>
                fx.coordinator.setTimer({
                    botId: bot.id,
                    claimToken: claim!.claimToken,
                    delaySeconds: 300,
                    note: 'Conflicting second timer',
                }),
            ).toThrow(/second future trigger/i)

            const unchanged = fx.coordinator.get(bot.id)!
            expect(unchanged.nextTriggerAt).toBe(2_000_000 + 600_000)
            expect(unchanged.triggerNote).toBe('Check again in 10 minutes')

            // Settling the run keeps the valid future self trigger
            fx.advance(5_000)
            const settled = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: claim!.claimToken,
                succeeded: true,
                finishedAt: fx.getNow(),
            })
            expect(settled?.nextTriggerAt).toBe(2_000_000 + 600_000)
            expect(settled?.triggerKind).toBe('self')
            expect(settled?.timerSetInCurrentRun).toBe(false)
        } finally {
            fx.cleanup()
        }
    })

    it('schedules a 3-minute (180_000ms) fallback reminder when a successful run forgets to set a future trigger', async () => {
        const fx = createFixture(3_000_000)
        try {
            const bot = await fx.coordinator.create({
                name: 'Forgetful Bot',
                modelId: 'gpt-5.2',
                systemPrompt: 'Poll queue',
            })

            const claim = fx.coordinator.claimRun(bot.id)!
            expect(claim).not.toBeNull()

            fx.advance(10_000)
            const finishedAt = fx.getNow()
            const settled = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: claim.claimToken,
                succeeded: true,
                finishedAt,
            })

            expect(BOT_FALLBACK_DELAY_MS).toBe(180_000)
            expect(settled?.nextTriggerAt).toBe(finishedAt + 180_000)
            expect(settled?.triggerKind).toBe('fallback')
            expect(settled?.consecutiveFallbackFailures).toBe(0)
        } finally {
            fx.cleanup()
        }
    })

    it('recovers orphan active_claim_token and overdue triggers after restart and grants single exclusive claim (Review Focus #2)', async () => {
        const fx = createFixture(4_000_000)
        try {
            const interruptedBot = await fx.coordinator.create({
                name: 'Interrupted Bot',
                modelId: 'gpt-5.2',
                systemPrompt: 'Run checks',
            })
            const overdueBot = await fx.coordinator.create({
                name: 'Overdue Bot',
                modelId: 'gpt-5.2',
                systemPrompt: 'Run overdue checks',
            })

            // interruptedBot was mid-run when process crashed
            const orphanClaim = fx.coordinator.claimRun(interruptedBot.id)
            expect(orphanClaim).not.toBeNull()

            // overdueBot finished and scheduled a +60s self timer, then process was offline for 10 minutes
            const overdueClaim = fx.coordinator.claimRun(overdueBot.id)!
            fx.coordinator.setTimer({
                botId: overdueBot.id,
                claimToken: overdueClaim.claimToken,
                delaySeconds: 60,
                note: 'Overdue self check',
            })
            await fx.coordinator.settleRun({
                botId: overdueBot.id,
                claimToken: overdueClaim.claimToken,
                succeeded: true,
                finishedAt: fx.getNow(),
            })

            // Simulate app restart 10 minutes later with fresh coordinator on same DB
            fx.coordinator.dispose()
            const restartNow = 4_000_000 + 600_000
            const restarted = new BotCoordinatorService({
                sessionService: fx.sessionService,
                botsRootDir: fx.botsRootDir,
                now: () => restartNow,
                emitEvent: (event) => fx.events.push(event),
                notifySystemAlert: fx.alertSpy,
            })

            try {
                restarted.recoverOnStartup(restartNow)

                // Both bots are immediately claimable once, and a second concurrent claim returns null
                const claim1 = restarted.claimRun(interruptedBot.id, { now: restartNow })
                expect(claim1).not.toBeNull()
                expect(restarted.claimRun(interruptedBot.id, { now: restartNow })).toBeNull()

                const claim2 = restarted.claimRun(overdueBot.id, { now: restartNow })
                expect(claim2).not.toBeNull()
                expect(claim2!.triggerKind).toBe('self')
                expect(claim2!.triggerNote).toBe('Overdue self check')
                expect(restarted.claimRun(overdueBot.id, { now: restartNow })).toBeNull()
            } finally {
                restarted.dispose()
            }
        } finally {
            fx.cleanup()
        }
    })

    it('tracks exact consecutive fallback failure counts, resets on success, and trips circuit breaker with visible message + unread + system alert on 3rd fallback failure (Review Focus #3)', async () => {
        const fx = createFixture(5_000_000)
        try {
            const bot = await fx.coordinator.create({
                name: 'Resilient Bot',
                modelId: 'gpt-5.2',
                systemPrompt: 'Watch deployment',
            })

            // 1) Initial run succeeds and sets a self trigger
            const initClaim = fx.coordinator.claimRun(bot.id)!
            fx.coordinator.setTimer({
                botId: bot.id,
                claimToken: initClaim.claimToken,
                delaySeconds: 60,
            })
            await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: initClaim.claimToken,
                succeeded: true,
                finishedAt: fx.getNow(),
            })

            // 2) Self trigger fails -> enters first fallback, consecutiveFallbackFailures MUST still be 0
            fx.advance(60_000)
            const selfClaim = fx.coordinator.claimRun(bot.id)!
            expect(selfClaim.triggerKind).toBe('self')
            const afterSelfFail = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: selfClaim.claimToken,
                succeeded: false,
                error: 'Upstream 502',
                finishedAt: fx.getNow(),
            })
            expect(afterSelfFail?.status).toBe('active')
            expect(afterSelfFail?.triggerKind).toBe('fallback')
            expect(afterSelfFail?.consecutiveFallbackFailures).toBe(0)
            expect(afterSelfFail?.nextTriggerAt).toBe(fx.getNow() + 180_000)
            expect(fx.alertSpy).not.toHaveBeenCalled()

            // 3) Fallback #1 fails -> count = 1, still active
            fx.advance(180_000)
            const fb1 = fx.coordinator.claimRun(bot.id)!
            expect(fb1.triggerKind).toBe('fallback')
            const afterFb1 = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: fb1.claimToken,
                succeeded: false,
                error: 'Timeout 1',
                finishedAt: fx.getNow(),
            })
            expect(afterFb1?.status).toBe('active')
            expect(afterFb1?.consecutiveFallbackFailures).toBe(1)
            expect(afterFb1?.nextTriggerAt).toBe(fx.getNow() + 180_000)

            // 4) Fallback #2 succeeds -> count resets to 0
            fx.advance(180_000)
            const fbRecover = fx.coordinator.claimRun(bot.id)!
            const afterRecover = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: fbRecover.claimToken,
                succeeded: true,
                finishedAt: fx.getNow(),
            })
            expect(afterRecover?.consecutiveFallbackFailures).toBe(0)
            expect(afterRecover?.triggerKind).toBe('fallback')

            // 5) Now fail 3 consecutive fallback runs -> 1, 2, then 3 triggers circuit breaker!
            for (const expectedCount of [1, 2]) {
                fx.advance(180_000)
                const fbClaim = fx.coordinator.claimRun(bot.id)!
                expect(fbClaim.triggerKind).toBe('fallback')
                const res = await fx.coordinator.settleRun({
                    botId: bot.id,
                    claimToken: fbClaim.claimToken,
                    succeeded: false,
                    error: `Fallback failure #${expectedCount}`,
                    finishedAt: fx.getNow(),
                })
                expect(res?.status).toBe('active')
                expect(res?.consecutiveFallbackFailures).toBe(expectedCount)
                expect(fx.alertSpy).not.toHaveBeenCalled()
            }

            // 3rd consecutive fallback failure trips circuit breaker
            fx.advance(180_000)
            const fb3 = fx.coordinator.claimRun(bot.id)!
            expect(fb3.triggerKind).toBe('fallback')
            const tripped = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: fb3.claimToken,
                succeeded: false,
                error: 'API key revoked (401)',
                finishedAt: fx.getNow(),
            })
            expect(tripped?.status).toBe('paused')
            expect(tripped?.pauseReason).toBe('consecutive_failures')
            expect(tripped?.nextTriggerAt).toBeNull()
            expect(tripped?.consecutiveFallbackFailures).toBe(3)

            // Visible alert message appended to bot session & session marked unread
            const sessionData = await fx.sessionService.get(bot.sessionId)
            expect(sessionData?.entries).toHaveLength(1)
            const alertEntry = sessionData!.entries[0]
            expect(alertEntry.kind).toBe('assistant')
            expect(alertEntry.visibility).toBe('visible')
            const alertText = alertEntry.content.map((b: any) => b.text ?? '').join('\n')
            expect(alertText).toContain('Resilient Bot')
            expect(alertText).toContain('API key revoked (401)')

            const meta = await fx.sessionService.getMeta(bot.sessionId)
            expect(meta?.unread).toBe(true)

            // System alert fired once
            expect(fx.alertSpy).toHaveBeenCalledTimes(1)
            expect(fx.alertSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    sessionId: bot.sessionId,
                    body: expect.stringContaining('API key revoked (401)'),
                }),
            )
        } finally {
            fx.cleanup()
        }
    })

    it('distinguishes manual user pause vs consecutive_failures pause for user turns and resume', async () => {
        const fx = createFixture(6_000_000)
        try {
            const bot = await fx.coordinator.create({
                name: 'Pause Semantics Bot',
                modelId: 'gpt-5.2',
                systemPrompt: 'Check PRs',
            })

            // Set a future self timer first
            const initClaim = fx.coordinator.claimRun(bot.id)!
            fx.coordinator.setTimer({
                botId: bot.id,
                claimToken: initClaim.claimToken,
                delaySeconds: 600,
            })
            await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: initClaim.claimToken,
                succeeded: true,
                finishedAt: fx.getNow(),
            })

            // Manual pause preserves future self trigger
            const paused = await fx.coordinator.pause(bot.id)
            expect(paused.status).toBe('paused')
            expect(paused.pauseReason).toBe('user')
            expect(paused.nextTriggerAt).toBe(6_000_000 + 600_000)

            // User turn while manually paused stays paused and does NOT schedule fallback
            const userClaim = fx.coordinator.claimRun(bot.id, { isUserTurn: true })!
            expect(userClaim).not.toBeNull()
            expect(userClaim.triggerKind).toBe('user')
            expect(userClaim.bot.status).toBe('paused')
            expect(() =>
                fx.coordinator.setTimer({
                    botId: bot.id,
                    claimToken: userClaim.claimToken,
                    delaySeconds: 60,
                }),
            ).toThrow(/paused/i)
            const settledUser = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: userClaim.claimToken,
                succeeded: true,
                finishedAt: fx.getNow() + 1_000,
            })
            expect(settledUser?.status).toBe('paused')
            expect(settledUser?.pauseReason).toBe('user')
            expect(settledUser?.triggerKind).toBe('self')

            // Resume keeps future self trigger if still in the future
            const resumedFuture = await fx.coordinator.resume(bot.id)
            expect(resumedFuture.status).toBe('active')
            expect(resumedFuture.pauseReason).toBeNull()
            expect(resumedFuture.nextTriggerAt).toBe(6_000_000 + 600_000)

            // Now simulate consecutive_failures circuit-breaker pause via direct failure loop
            fx.advance(600_000)
            const c0 = fx.coordinator.claimRun(bot.id)!
            await fx.coordinator.settleRun({ botId: bot.id, claimToken: c0.claimToken, succeeded: false, error: 'e0', finishedAt: fx.getNow() })
            for (let i = 1; i <= 3; i++) {
                fx.advance(180_000)
                const cf = fx.coordinator.claimRun(bot.id)!
                await fx.coordinator.settleRun({ botId: bot.id, claimToken: cf.claimToken, succeeded: false, error: `e${i}`, finishedAt: fx.getNow() })
            }
            expect(fx.coordinator.get(bot.id)?.pauseReason).toBe('consecutive_failures')

            // Claiming with mismatched expectedSessionId MUST fail cleanly without reactivating or clearing failure count
            const wrongSessionClaim = fx.coordinator.claimRun(bot.id, {
                isUserTurn: true,
                expectedSessionId: 'wrong-session-id',
            })
            expect(wrongSessionClaim).toBeNull()
            expect(fx.coordinator.get(bot.id)?.status).toBe('paused')
            expect(fx.coordinator.get(bot.id)?.pauseReason).toBe('consecutive_failures')
            expect(fx.coordinator.get(bot.id)?.consecutiveFallbackFailures).toBe(3)

            // User message on consecutive_failures-paused bot automatically reactivates it!
            const reactivatedClaim = fx.coordinator.claimRun(bot.id, { isUserTurn: true })!
            expect(reactivatedClaim.bot.status).toBe('active')
            expect(reactivatedClaim.bot.pauseReason).toBeNull()
            expect(reactivatedClaim.bot.consecutiveFallbackFailures).toBe(0)
        } finally {
            fx.cleanup()
        }
    })

    it('registers botCoordinatorService, all 11 bot:* RPCs, and 3 native events in botMainEntry, and invalidates prompts on bot settings changes', async () => {
        const fx = createFixture(7_000_000)
        try {
            let currentAppState: any = { settings: {} }
            const appStateListeners = new Set<(value: unknown) => void>()
            const kvStoreService = {
                get: async (key: string) => (key === 'app-state' ? currentAppState : undefined),
                subscribe: (key: string, listener: (value: unknown) => void) => {
                    if (key === 'app-state') appStateListeners.add(listener)
                    return () => appStateListeners.delete(listener)
                },
            }

            const harness = createPluginTestHarness(botMainEntry, {
                manifest,
                services: {
                    sessionService: fx.sessionService,
                    kvStoreService,
                },
            })
            await harness.activate()

            expect(harness.getRegistered('service').map((s) => s.id)).toEqual([
                'botCoordinatorService',
            ])
            expect(harness.getRegistered('rpc').map((r) => r.id).sort()).toEqual([
                'bot:claimRun',
                'bot:create',
                'bot:delete',
                'bot:get',
                'bot:getSettings',
                'bot:list',
                'bot:pause',
                'bot:resume',
                'bot:saveSettings',
                'bot:setTimer',
                'bot:settleRun',
                'bot:update',
            ])
            expect(harness.getRegistered('native-event').map((e) => e.id).sort()).toEqual([
                'bot:abort-run',
                'bot:due',
                'bot:settings-updated',
                'bot:updated',
            ])

            // Wait for initial kvStore get to seed baseline signature
            await new Promise((r) => setTimeout(r, 10))

            const getSettingsRpc = harness
                .getRegistered('rpc')
                .find((r) => r.id === 'bot:getSettings')?.value as any
            const initialSettings = await getSettingsRpc.invoke({}, [])
            expect(initialSettings.subagentRoles).toHaveLength(5)
            expect(initialSettings.subagentRoles.map((r: any) => r.name)).toEqual([
                '探索',
                '调试',
                '架构',
                '审查',
                '编码',
            ])

            // Create a bot and seed cached prompt, then update settings.bot via kvStore subscription
            const bot = await fx.coordinator.create({
                name: 'Settings Watch Bot',
                modelId: 'claude-sonnet-4-5',
                systemPrompt: 'Watch',
            })
            await (fx.sessionService as any).setSystemPrompt(bot.sessionId, 'OLD_BOT_PROMPT', {
                expectedPromptRevision: 0,
            })

            // Unrelated settings change (same bot settings) must NOT invalidate prompts
            currentAppState = { settings: { theme: 'light' } }
            for (const listener of appStateListeners) listener(currentAppState)
            expect(fx.coordinator.get(bot.id)?.promptRevision).toBe(0)
            expect(await (fx.sessionService as any).getSystemPrompt(bot.sessionId)).toBe('OLD_BOT_PROMPT')

            // Changing bot subagent role model invalidates cached prompt & bumps promptRevision
            currentAppState = {
                settings: {
                    bot: {
                        subagentRoles: [
                            {
                                id: 'bot-role-code',
                                name: '编码',
                                description: 'Dedicated coder',
                                modelId: 'gpt-6.2-sol',
                                reasoningEffort: 'xhigh',
                            },
                        ],
                    },
                },
            }
            for (const listener of appStateListeners) listener(currentAppState)
            expect(fx.coordinator.get(bot.id)?.promptRevision).toBe(1)
            expect(await (fx.sessionService as any).getSystemPrompt(bot.sessionId)).toBeNull()

            const updatedSettings = await getSettingsRpc.invoke({}, [])
            expect(
                updatedSettings.subagentRoles.find((r: any) => r.id === 'bot-role-code'),
            ).toMatchObject({
                modelId: 'gpt-6.2-sol',
                reasoningEffort: 'xhigh',
                preset: true,
            })
        } finally {
            fx.cleanup()
        }
    })

    it('strictly requires an active matching claimToken for setTimer and preserves live claims on non-cold-start recovery', async () => {
        const fx = createFixture(8_000_000)
        try {
            const bot = await fx.coordinator.create({
                name: 'Lease Guard Bot',
                modelId: 'claude-sonnet-4-5',
                systemPrompt: 'Guard leases.',
            })

            // No active claim -> rejected even if claimToken is omitted or provided
            expect(() =>
                fx.coordinator.setTimer({ botId: bot.id, delaySeconds: 60 }),
            ).toThrow(/active Bot run lease/i)

            // Active claim -> missing or mismatched claimToken rejected; exact token succeeds
            const claim = fx.coordinator.claimRun(bot.id)!
            expect(() =>
                fx.coordinator.setTimer({ botId: bot.id, delaySeconds: 60 }),
            ).toThrow(/Stale or mismatched claim token/i)
            expect(() =>
                fx.coordinator.setTimer({ botId: bot.id, claimToken: 'wrong-token', delaySeconds: 60 }),
            ).toThrow(/Stale or mismatched claim token/i)

            const scheduled = fx.coordinator.setTimer({
                botId: bot.id,
                claimToken: claim.claimToken,
                delaySeconds: 120,
                note: 'with lease',
            })
            expect(scheduled.timerSetInCurrentRun).toBe(true)

            // Non-cold-start recovery (plugin hot-reload / generation switch) must preserve live claim
            fx.coordinator.recoverOnStartup(fx.getNow() + 5_000, { coldStart: false })
            expect(fx.coordinator.get(bot.id)?.activeClaimToken).toBe(claim.claimToken)

            // Cold-start recovery clears orphaned claims when session is not active
            fx.coordinator.recoverOnStartup(fx.getNow() + 10_000, { coldStart: true })
            expect(fx.coordinator.get(bot.id)?.activeClaimToken).toBeNull()
        } finally {
            fx.cleanup()
        }
    })

    it('formats circuit-breaker alerts in English when getLocale resolves to en', async () => {
        const alerts: Array<{ sessionId: string; title?: string; body: string }> = []
        const fx = createFixture(9_000_000)
        const enCoordinator = new BotCoordinatorService({
            sessionService: fx.sessionService,
            botsRootDir: fx.botsRootDir,
            now: fx.getNow,
            notifySystemAlert: (payload) => {
                alerts.push(payload)
            },
            getLocale: () => 'en-US',
            enableWatchdog: false,
        })
        try {
            const bot = await enCoordinator.create({
                name: 'English Alert Bot',
                modelId: 'claude-sonnet-4-5',
                systemPrompt: 'Check metrics.',
            })
            const c0 = enCoordinator.claimRun(bot.id)!
            await enCoordinator.settleRun({ botId: bot.id, claimToken: c0.claimToken, succeeded: false, error: 'HTTP 503', finishedAt: fx.getNow() })
            for (let i = 1; i <= 3; i++) {
                fx.advance(180_000)
                const cf = enCoordinator.claimRun(bot.id)!
                await enCoordinator.settleRun({ botId: bot.id, claimToken: cf.claimToken, succeeded: false, error: `HTTP 503 #${i}`, finishedAt: fx.getNow() })
            }
            expect(alerts).toHaveLength(1)
            expect(alerts[0].title).toContain('CPA Bot Alert')
            expect(alerts[0].body).toContain('failed 3 consecutive fallback runs')
            const session = await fx.sessionService.get(bot.sessionId)
            const lastEntry = session?.entries[session.entries.length - 1]
            expect(lastEntry?.content?.[0]?.text).toContain('Bot Auto-Paused')
        } finally {
            enCoordinator.dispose()
            fx.cleanup()
        }
    })

    it('persists active_claim_kind across coordinator reload and rejects stale SQLite prompt writes after prompt_revision bump', async () => {
        const fx = createFixture(10_000_000)
        try {
            const bot = await fx.coordinator.create({
                name: 'Persistence Bot',
                modelId: 'claude-sonnet-4-5',
                systemPrompt: 'Initial prompt',
            })
            expect(bot.promptRevision).toBe(0)

            // Claiming and settling MUST NOT bump promptRevision
            const c0 = fx.coordinator.claimRun(bot.id)!
            expect(fx.coordinator.get(bot.id)?.promptRevision).toBe(0)
            // Initial run fails -> schedules 3-minute fallback (trigger_kind = 'fallback', consecutiveFallbackFailures = 0)
            await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: c0.claimToken,
                succeeded: false,
                error: 'initial fail',
                finishedAt: fx.getNow(),
            })
            expect(fx.coordinator.get(bot.id)?.triggerKind).toBe('fallback')
            expect(fx.coordinator.get(bot.id)?.consecutiveFallbackFailures).toBe(0)

            // User sends a message while Bot is waiting for fallback -> claims with active_claim_kind='user'
            const userClaim = fx.coordinator.claimRun(bot.id, { isUserTurn: true })!

            // Simulate plugin hot-reload / generation switch creating a brand-new BotCoordinatorService (empty in-memory map!)
            const reloadedCoordinator = new BotCoordinatorService({
                sessionService: fx.sessionService,
                botsRootDir: fx.botsRootDir,
                now: fx.getNow,
                enableWatchdog: false,
            })
            reloadedCoordinator.recoverOnStartup(fx.getNow(), { coldStart: false })

            // Even if this user turn fails after reload, persisted active_claim_kind='user' prevents miscounting it as a fallback failure!
            const settled = await reloadedCoordinator.settleRun({
                botId: bot.id,
                claimToken: userClaim.claimToken,
                succeeded: false,
                error: 'user turn error',
                finishedAt: fx.getNow() + 1_000,
            })
            expect(settled?.consecutiveFallbackFailures).toBe(0)
            expect(settled?.status).toBe('active')

            // Editing systemPrompt bumps promptRevision 0 -> 1 and sessions.system_prompt_revision 0 -> 1 atomically
            const edited = await reloadedCoordinator.update(bot.id, { systemPrompt: 'Updated prompt' })
            expect(edited.promptRevision).toBe(1)

            // Stale in-flight prompt synthesis attempting to write with expectedPromptRevision=0 is rejected atomically by SQLite!
            const staleWrite = await (fx.sessionService as any).setSystemPrompt(
                bot.sessionId,
                'STALE_ENHANCED_PROMPT',
                { expectedPromptRevision: 0 },
            )
            expect(staleWrite).toBe(false)
            expect(await (fx.sessionService as any).getSystemPrompt(bot.sessionId)).toBeNull()

            // Non-existent session row MUST reject expectedPromptRevision write instead of inserting rev=0
            const missingRowWrite = await (fx.sessionService as any).setSystemPrompt(
                'non-existent-bot-session',
                'SHOULD_NOT_WRITE',
                { expectedPromptRevision: 1 },
            )
            expect(missingRowWrite).toBe(false)
            expect(await (fx.sessionService as any).getSystemPrompt('non-existent-bot-session')).toBeNull()

            // Fresh synthesis with expectedPromptRevision=1 succeeds
            const freshWrite = await (fx.sessionService as any).setSystemPrompt(
                bot.sessionId,
                'FRESH_ENHANCED_PROMPT',
                { expectedPromptRevision: 1 },
            )
            expect(freshWrite).toBe(true)
            expect(await (fx.sessionService as any).getSystemPrompt(bot.sessionId)).toBe('FRESH_ENHANCED_PROMPT')

            reloadedCoordinator.dispose()
        } finally {
            fx.cleanup()
        }
    })

    it('claims subagent callback runs on active bots while preserving scheduled timers, avoiding fallback penalty, and rejecting paused bots', async () => {
        const fx = createFixture(9_000_000)
        try {
            const bot = await fx.coordinator.create({
                name: 'Async Coordinator Bot',
                modelId: 'gpt-5.2',
                systemPrompt: 'Coordinate subagents',
            })

            // Initial run schedules a future self-trigger timer
            const initClaim = fx.coordinator.claimRun(bot.id)!
            fx.coordinator.setTimer({
                botId: bot.id,
                claimToken: initClaim.claimToken,
                delaySeconds: 120,
                note: 'Check nightly builds',
            })
            await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: initClaim.claimToken,
                succeeded: true,
                finishedAt: fx.getNow(),
            })

            const beforeCallback = fx.coordinator.get(bot.id)!
            expect(beforeCallback.nextTriggerAt).toBe(9_000_000 + 120_000)
            expect(beforeCallback.triggerKind).toBe('self')
            expect(beforeCallback.triggerNote).toBe('Check nightly builds')

            // Claim for an async subagent callback
            fx.advance(5_000)
            const cbClaim = fx.coordinator.claimRun(bot.id, {
                isSubagentCallback: true,
                expectedSessionId: bot.sessionId,
            })
            expect(cbClaim).not.toBeNull()
            expect(cbClaim!.triggerKind).toBe('user')
            expect(cbClaim!.bot.nextTriggerAt).toBe(9_000_000 + 120_000)
            expect(cbClaim!.bot.triggerKind).toBe('self')
            expect(cbClaim!.bot.triggerNote).toBe('Check nightly builds')

            // Concurrent callback claim while busy is rejected
            expect(
                fx.coordinator.claimRun(bot.id, {
                    isSubagentCallback: true,
                    expectedSessionId: bot.sessionId,
                }),
            ).toBeNull()

            // Even if callback turn fails, it must NOT increment fallback failures or wipe the scheduled self timer
            const afterCbFail = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: cbClaim!.claimToken,
                succeeded: false,
                error: 'Transient callback error',
                finishedAt: fx.getNow() + 1_000,
            })
            expect(afterCbFail?.status).toBe('active')
            expect(afterCbFail?.consecutiveFallbackFailures).toBe(0)
            expect(afterCbFail?.nextTriggerAt).toBe(9_000_000 + 120_000)
            expect(afterCbFail?.triggerKind).toBe('self')

            // If scheduled timer becomes overdue while a callback run is executing, settleRun preserves it AND emits bot:due
            const cbClaim2 = fx.coordinator.claimRun(bot.id, {
                isSubagentCallback: true,
                expectedSessionId: bot.sessionId,
            })!
            fx.advance(125_000)
            const eventsBefore = fx.events.length
            const afterOverdueCb = await fx.coordinator.settleRun({
                botId: bot.id,
                claimToken: cbClaim2.claimToken,
                succeeded: true,
                finishedAt: fx.getNow(),
            })
            expect(afterOverdueCb?.nextTriggerAt).toBe(9_000_000 + 120_000)
            expect(afterOverdueCb?.triggerKind).toBe('self')
            const emittedAfter = fx.events.slice(eventsBefore)
            expect(emittedAfter.filter((ev) => ev.kind === 'bot:due')).toHaveLength(1)

            // Because nextTriggerAt is already overdue by > 5s (10s overdue), an immediate watchdog
            // tick right after settleRun MUST NOT double-broadcast bot:due (deduped by broadcast time).
            fx.advance(1_000)
            await (fx.coordinator as unknown as { runWatchdogTick: () => Promise<void> }).runWatchdogTick()
            const emittedAfterTick = fx.events.slice(eventsBefore).filter((ev) => ev.kind === 'bot:due')
            expect(emittedAfterTick).toHaveLength(1)

            // Once 5 seconds pass since settleRun broadcast time, watchdog re-announces bot:due cleanly.
            fx.advance(4_500)
            await (fx.coordinator as unknown as { runWatchdogTick: () => Promise<void> }).runWatchdogTick()
            const emittedAfterCooldown = fx.events.slice(eventsBefore).filter((ev) => ev.kind === 'bot:due')
            expect(emittedAfterCooldown).toHaveLength(2)

            // Pausing the bot prevents subagent callbacks from waking it
            fx.coordinator.pause(bot.id, 'user')
            expect(
                fx.coordinator.claimRun(bot.id, {
                    isSubagentCallback: true,
                    expectedSessionId: bot.sessionId,
                }),
            ).toBeNull()
        } finally {
            fx.cleanup()
        }
    })

    it('invalidates cached session system prompts once when upgrading bots from an older protocol_version', async () => {
        const fx = createFixture(12_000_000)
        try {
            const bot = await fx.coordinator.create({
                name: 'Legacy Protocol Bot',
                modelId: 'claude-sonnet-4-5',
                systemPrompt: 'Monitor issues',
            })
            expect(bot.promptRevision).toBe(0)

            // Seed a cached enhanced system prompt and simulate a pre-upgrade protocol_version=1 row
            const seeded = await (fx.sessionService as any).setSystemPrompt(
                bot.sessionId,
                'OLD_PROTOCOL_ENHANCED_PROMPT',
                { expectedPromptRevision: 0 },
            )
            expect(seeded).toBe(true)
            expect(await (fx.sessionService as any).getSystemPrompt(bot.sessionId)).toBe(
                'OLD_PROTOCOL_ENHANCED_PROMPT',
            )

            const rawDb = fx.sessionService.getRawDatabase()
            rawDb.prepare('UPDATE bots SET protocol_version = 1 WHERE id = ?').run(bot.id)

            // Reloading the coordinator runs ensureBotsSchema and atomically invalidates stale cached prompts
            const upgradedCoordinator = new BotCoordinatorService({
                sessionService: fx.sessionService,
                botsRootDir: fx.botsRootDir,
                now: fx.getNow,
                enableWatchdog: false,
            })
            try {
                const upgradedBot = upgradedCoordinator.get(bot.id)!
                expect(upgradedBot.promptRevision).toBe(1)
                expect(await (fx.sessionService as any).getSystemPrompt(bot.sessionId)).toBeNull()

                // Stale write targeting revision 0 is rejected; fresh write targeting revision 1 succeeds
                expect(
                    await (fx.sessionService as any).setSystemPrompt(
                        bot.sessionId,
                        'STALE_REV_0',
                        { expectedPromptRevision: 0 },
                    ),
                ).toBe(false)
                expect(
                    await (fx.sessionService as any).setSystemPrompt(
                        bot.sessionId,
                        'NEW_PROTOCOL_ENHANCED_PROMPT',
                        { expectedPromptRevision: 1 },
                    ),
                ).toBe(true)
            } finally {
                upgradedCoordinator.dispose()
            }

            // Subsequent reload at the current protocol_version must be idempotent and preserve the fresh prompt
            const reloadedAgain = new BotCoordinatorService({
                sessionService: fx.sessionService,
                botsRootDir: fx.botsRootDir,
                now: fx.getNow,
                enableWatchdog: false,
            })
            try {
                expect(reloadedAgain.get(bot.id)?.promptRevision).toBe(1)
                expect(await (fx.sessionService as any).getSystemPrompt(bot.sessionId)).toBe(
                    'NEW_PROTOCOL_ENHANCED_PROMPT',
                )
            } finally {
                reloadedAgain.dispose()
            }
        } finally {
            fx.cleanup()
        }
    })

    it('invalidateAllPrompts atomically bumps prompt_revision and clears cached system_prompt across all bots', async () => {
        const fx = createFixture(13_000_000)
        try {
            const botA = await fx.coordinator.create({
                name: 'Bot A',
                modelId: 'claude-sonnet-4-5',
                systemPrompt: 'Prompt A',
            })
            const botB = await fx.coordinator.create({
                name: 'Bot B',
                modelId: 'gpt-5.2',
                systemPrompt: 'Prompt B',
            })

            await (fx.sessionService as any).setSystemPrompt(botA.sessionId, 'CACHED_A', {
                expectedPromptRevision: 0,
            })
            await (fx.sessionService as any).setSystemPrompt(botB.sessionId, 'CACHED_B', {
                expectedPromptRevision: 0,
            })

            const count = fx.coordinator.invalidateAllPrompts()
            expect(count).toBe(2)

            expect(fx.coordinator.get(botA.id)?.promptRevision).toBe(1)
            expect(fx.coordinator.get(botB.id)?.promptRevision).toBe(1)
            expect(await (fx.sessionService as any).getSystemPrompt(botA.sessionId)).toBeNull()
            expect(await (fx.sessionService as any).getSystemPrompt(botB.sessionId)).toBeNull()

            // Stale write targeting revision 0 is rejected after invalidation
            expect(
                await (fx.sessionService as any).setSystemPrompt(botA.sessionId, 'STALE_A', {
                    expectedPromptRevision: 0,
                }),
            ).toBe(false)
            expect(
                await (fx.sessionService as any).setSystemPrompt(botA.sessionId, 'FRESH_A', {
                    expectedPromptRevision: 1,
                }),
            ).toBe(true)
        } finally {
            fx.cleanup()
        }
    })

    it('declares cpa.core.settings dependency, invalidates prompts on bot:saveSettings and cold-start edits, and rejects bot:getSettings on KV errors', async () => {
        expect((manifest.dependencies as Record<string, string>)['cpa.core.settings']).toBeDefined()

        const fx = createFixture(14_000_000)
        try {
            // Seed a bot and cached enhanced prompt via existing DB
            const seededBot = await fx.coordinator.create({
                name: 'Settings Sync Bot',
                modelId: 'claude-sonnet-4-5',
                systemPrompt: 'Watch CI',
            })
            await (fx.sessionService as any).setSystemPrompt(seededBot.sessionId, 'CACHED_ENHANCED_V0', {
                expectedPromptRevision: 0,
            })

            let appState: Record<string, any> = {
                settings: {
                    theme: 'dark',
                    bot: {
                        subagentRoles: [
                            {
                                id: 'bot-role-code',
                                name: '编码',
                                description: 'Old code prompt',
                                modelId: '',
                                reasoningEffort: 'default',
                                preset: true,
                            },
                        ],
                    },
                },
            }
            const listeners = new Set<(val: unknown) => void>()
            let failKvGet = false
            let resolveInitialBaseline!: (val: unknown) => void
            let initialGetPending = true
            const emittedEvents: any[] = []

            const fakeKvStore = {
                get: vi.fn(async (key: string) => {
                    if (failKvGet) throw new Error('KV disk read failed')
                    if (key === 'app-state' && initialGetPending) {
                        initialGetPending = false
                        return new Promise((resolve) => {
                            resolveInitialBaseline = resolve
                        })
                    }
                    return key === 'app-state' ? appState : undefined
                }),
                set: vi.fn(async (key: string, val: unknown) => {
                    if (key === 'app-state') {
                        appState = val as Record<string, any>
                        for (const fn of listeners) fn(appState)
                    }
                }),
                subscribe: vi.fn((key: string, listener: (val: unknown) => void) => {
                    if (key === 'app-state') listeners.add(listener)
                    return () => listeners.delete(listener)
                }),
            }

            const harness = createPluginTestHarness(botMainEntry, {
                manifest,
                services: {
                    sessionService: fx.sessionService,
                    kvStoreService: fakeKvStore,
                },
            })
            await harness.activate()

            try {
                const rpcs = harness.getRegistered('rpc')
                const getSettingsRpc = rpcs.find((r) => r.id === 'bot:getSettings')!.value as any
                const saveSettingsRpc = rpcs.find((r) => r.id === 'bot:saveSettings')!.value as any

                // Cold-start edit arriving BEFORE async baseline finishes must still invalidate cached prompts
                const earlyAppState = {
                    settings: {
                        theme: 'dark',
                        bot: {
                            subagentRoles: [
                                {
                                    id: 'bot-role-code',
                                    name: '编码',
                                    description: 'Early cold-start edit',
                                    modelId: 'gpt-6.2-sol',
                                    reasoningEffort: 'high',
                                    preset: true,
                                },
                            ],
                        },
                    },
                }
                for (const fn of listeners) fn(earlyAppState)
                expect(await (fx.sessionService as any).getSystemPrompt(seededBot.sessionId)).toBeNull()

                // Late initial baseline resolution must not clobber the observed signature
                resolveInitialBaseline(appState)
                await Promise.resolve()

                // Re-seed cached prompt at rev 1, then save via authoritative bot:saveSettings RPC
                expect(
                    await (fx.sessionService as any).setSystemPrompt(
                        seededBot.sessionId,
                        'CACHED_ENHANCED_V1',
                        { expectedPromptRevision: 1 },
                    ),
                ).toBe(true)

                const saved = await saveSettingsRpc.invoke(
                    { emitEvent: (evt: any) => emittedEvents.push(evt) },
                    [
                        {
                            subagentRoles: [
                                {
                                    id: 'bot-role-code',
                                    name: '编码',
                                    description: 'Authoritative saved prompt',
                                    modelId: 'gpt-6.2-sol',
                                    reasoningEffort: 'xhigh',
                                },
                            ],
                        },
                    ],
                )
                expect(saved.revision).toBe(1)
                expect(appState.settings.theme).toBe('dark')
                expect(appState.settings.bot.revision).toBe(1)
                expect(await (fx.sessionService as any).getSystemPrompt(seededBot.sessionId)).toBeNull()
                expect(emittedEvents.some((e) => e.kind === 'bot:settings-updated')).toBe(true)

                // Concurrent role-scoped patches from two clients editing different roles preserve both edits
                const savedA = await saveSettingsRpc.invoke(
                    { emitEvent: (evt: any) => emittedEvents.push(evt) },
                    [
                        {
                            op: 'upsert-role',
                            roleId: 'bot-role-code',
                            patch: { modelId: 'gpt-6.2-sol', description: 'Client A code edit' },
                        },
                    ],
                )
                const savedB = await saveSettingsRpc.invoke(
                    { emitEvent: (evt: any) => emittedEvents.push(evt) },
                    [
                        {
                            op: 'upsert-role',
                            roleId: 'bot-role-debug',
                            patch: { modelId: 'claude-opus-4-6-thinking', description: 'Client B debug edit' },
                        },
                    ],
                )
                expect(savedA.revision).toBe(2)
                expect(savedB.revision).toBe(3)
                expect(savedB.subagentRoles.find((r: any) => r.id === 'bot-role-code')).toMatchObject({
                    modelId: 'gpt-6.2-sol',
                    description: 'Client A code edit',
                })
                expect(savedB.subagentRoles.find((r: any) => r.id === 'bot-role-debug')).toMatchObject({
                    modelId: 'claude-opus-4-6-thinking',
                    description: 'Client B debug edit',
                })

                // bot:getSettings(botId) atomically returns both latest roles and the matching botPromptRevision
                const fetched = await getSettingsRpc.invoke({}, [seededBot.id])
                expect(fetched.revision).toBe(3)
                expect(fetched.botPromptRevision).toBe(
                    (fx.sessionService as any).getRawDatabase()
                        .prepare('SELECT prompt_revision FROM bots WHERE id = ?')
                        .get(seededBot.id).prompt_revision,
                )
                expect(fetched.subagentRoles.find((r: any) => r.id === 'bot-role-code')?.modelId).toBe(
                    'gpt-6.2-sol',
                )
                expect(fetched.subagentRoles.find((r: any) => r.id === 'bot-role-debug')?.modelId).toBe(
                    'claude-opus-4-6-thinking',
                )

                // Atomic botSnapshot returned by bot:getSettings(botId) matches coordinator metadata
                expect(fetched.botSnapshot).toMatchObject({
                    id: seededBot.id,
                    sessionId: seededBot.sessionId,
                    modelId: 'claude-sonnet-4-5',
                    systemPrompt: 'Watch CI',
                    promptRevision: fetched.botPromptRevision,
                })

                // Unknown operations and stale replace revisions MUST be rejected rather than silently resetting/overwriting
                await expect(
                    saveSettingsRpc.invoke({}, [{ op: 'unknown-op', subagentRoles: [] }]),
                ).rejects.toThrow('Unsupported Bot settings operation')
                await expect(
                    saveSettingsRpc.invoke({}, [
                        {
                            op: 'replace',
                            expectedRevision: 1,
                            subagentRoles: [],
                        },
                    ]),
                ).rejects.toThrow('Stale Bot settings revision')
                // Malformed role array entries (e.g. [null] or [{}]) MUST be rejected even with a matching revision
                await expect(
                    saveSettingsRpc.invoke({}, [
                        {
                            op: 'replace',
                            expectedRevision: 3,
                            subagentRoles: [null],
                        },
                    ]),
                ).rejects.toThrow('invalid role entries')
                await expect(
                    saveSettingsRpc.invoke({}, [
                        {
                            op: 'replace',
                            expectedRevision: 3,
                            subagentRoles: [{}],
                        },
                    ]),
                ).rejects.toThrow('invalid role entries')
                await expect(
                    saveSettingsRpc.invoke({}, [
                        {
                            op: 'add-role',
                            role: {},
                        },
                    ]),
                ).rejects.toThrow('valid role object')
                const afterRejectedReplace = await getSettingsRpc.invoke({}, [])
                expect(afterRejectedReplace.revision).toBe(3)
                expect(
                    afterRejectedReplace.subagentRoles.find((r: any) => r.id === 'bot-role-code')
                        ?.modelId,
                ).toBe('gpt-6.2-sol')

                // set-enabled persists enabled=false and preserves it across subsequent role patches
                const disabled = await saveSettingsRpc.invoke(
                    { emitEvent: (evt: any) => emittedEvents.push(evt) },
                    [{ op: 'set-enabled', enabled: false }],
                )
                expect(disabled.enabled).toBe(false)
                expect(disabled.revision).toBe(4)
                await expect(
                    saveSettingsRpc.invoke({}, [{ op: 'set-enabled', enabled: 'yes' }]),
                ).rejects.toThrow('boolean enabled flag')

                const afterRoleEditWhileDisabled = await saveSettingsRpc.invoke({}, [
                    {
                        op: 'upsert-role',
                        roleId: 'bot-role-debug',
                        patch: { reasoningEffort: 'high' },
                    },
                ])
                expect(afterRoleEditWhileDisabled.enabled).toBe(false)
                expect(afterRoleEditWhileDisabled.revision).toBe(5)

                // Re-enable via set-enabled
                const reenabled = await saveSettingsRpc.invoke({}, [
                    { op: 'set-enabled', enabled: true },
                ])
                expect(reenabled.enabled).toBe(true)
                expect(reenabled.revision).toBe(6)

                // bot:getSettings MUST throw (not mask as default presets) when KV read fails
                failKvGet = true
                await expect(getSettingsRpc.invoke({}, [])).rejects.toThrow('KV disk read failed')
            } finally {
                await harness.deactivate()
            }
        } finally {
            fx.cleanup()
        }
    })

    it('suppresses automatic claimRun and bot:due broadcasts when Bot is globally disabled', async () => {
        let globallyEnabled = false
        const fx = createFixture(15_000_000, {
            isGloballyEnabled: () => globallyEnabled,
        })
        try {
            const bot = await fx.coordinator.create({
                name: 'Gated Bot',
                modelId: 'claude-sonnet-4-5',
                systemPrompt: 'Wait until globally enabled.',
            })

            // Creating a Bot while globally disabled must not broadcast bot:due
            expect(fx.events.some((e) => e.kind === 'bot:due')).toBe(false)

            // Automatic background claimRun is rejected while globally disabled
            expect(fx.coordinator.claimRun(bot.id)).toBeNull()

            // Re-enabling immediately allows automatic claimRun
            globallyEnabled = true
            const claimed = fx.coordinator.claimRun(bot.id)
            expect(claimed).not.toBeNull()
            expect(claimed?.bot.id).toBe(bot.id)
        } finally {
            fx.cleanup()
        }
    })
})
