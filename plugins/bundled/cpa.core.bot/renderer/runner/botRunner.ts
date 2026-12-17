import type {
    BotClaimResult,
    BotItem,
    BotSettingsLookupResult,
    HostServices,
    PluginCapabilityClient,
} from '@cpa/plugin-api'
import {
    buildBotCoreSystemPrompt,
    buildBotTriggerPrompt,
    computeBotSubagentRolesRevision,
    resolveEffectiveBotSubagentRoles,
} from '../../shared/botPrompt.js'
import { waitForPendingBotSettingsSave } from '../../shared/botSettingsSync.js'
import {
    BOT_ALLOWED_TOOLS,
    BOT_RETRY_DELAYS_MS,
    type BotAbortRunEventPayload,
} from '../../shared/botTypes.js'
import { useBotStore } from '../stores/botStore.js'

export interface BotRunnerOptions {
    now?: () => number
    tickIntervalMs?: number
    hydrateRetryDelaysMs?: readonly number[]
}

export interface BotRunnerStartOptions {
    capabilityClient: PluginCapabilityClient
    services: HostServices | null
}

const DEFAULT_HYDRATE_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 3000]

function isExpectedBootstrapRefreshError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false
    const code = (error as { code?: unknown }).code
    if (code === 'PLUGIN_CAPABILITY_ERROR') return true
    const message = (error as { message?: unknown }).message
    return typeof message === 'string' && message.includes('Unknown RPC method')
}

function isBotItemArray(value: unknown): value is BotItem[] {
    return (
        Array.isArray(value) &&
        value.every(
            (item) =>
                Boolean(item) &&
                typeof item === 'object' &&
                typeof (item as BotItem).id === 'string' &&
                typeof (item as BotItem).sessionId === 'string',
        )
    )
}

function joinBotWorkingDirectory(homeDir: string, botId: string): string {
    const trimmed = homeDir.replace(/[\\/]+$/, '')
    const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/'
    return [trimmed, '.coding-professional-agent', 'bots', botId].join(sep)
}

export function parseBotEventData<T>(raw: unknown): T | null {
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw)
            return parsed && typeof parsed === 'object' ? (parsed as T) : null
        } catch {
            return null
        }
    }
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    if (typeof obj.data === 'string') {
        try {
            const parsed = JSON.parse(obj.data)
            return parsed && typeof parsed === 'object' ? (parsed as T) : null
        } catch {
            return null
        }
    }
    if (obj.data && typeof obj.data === 'object') {
        return obj.data as T
    }
    return raw as T
}

export class BotRunner {
    private readonly now: () => number
    private readonly tickIntervalMs: number
    private readonly hydrateRetryDelaysMs: readonly number[]
    private capabilityClient: PluginCapabilityClient | null = null
    private services: HostServices | null = null
    private timerId: ReturnType<typeof setInterval> | null = null
    private hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null
    private hydrateRetryAttempt = 0
    private hydrated = false
    private startSeq = 0
    private refreshSeq = 0
    private activeTick: Promise<void> | null = null
    private unsubscribers: Array<() => void> = []
    private activeClaims = new Map<string, string>()
    private inFlightBotIds = new Set<string>()
    private cachedHomeDir: string | null = null
    private started = false

    constructor(options: BotRunnerOptions = {}) {
        this.now = options.now ?? (() => Date.now())
        this.tickIntervalMs = options.tickIntervalMs ?? 1000
        this.hydrateRetryDelaysMs = options.hydrateRetryDelaysMs ?? DEFAULT_HYDRATE_RETRY_DELAYS_MS
    }

    async start(options: BotRunnerStartOptions): Promise<void> {
        const runId = ++this.startSeq
        await this.stop()
        if (this.startSeq !== runId) {
            return
        }
        this.capabilityClient = options.capabilityClient
        this.services = options.services
        this.started = true
        this.hydrated = false
        this.hydrateRetryAttempt = 0

        this.subscribeEvents()
        await this.refreshBots()

        if (!this.started || this.startSeq !== runId) {
            return
        }

        if (!this.isRemoteDelegated()) {
            this.timerId = setInterval(() => {
                void this.tick()
            }, this.tickIntervalMs)
        }
    }

    async stop(): Promise<void> {
        this.started = false
        this.hydrated = false
        this.hydrateRetryAttempt = 0
        this.refreshSeq += 1
        this.clearHydrateRetry()
        if (this.timerId !== null) {
            clearInterval(this.timerId)
            this.timerId = null
        }
        for (const unsub of this.unsubscribers) {
            try {
                unsub()
            } catch {
                // Ignore cleanup errors
            }
        }
        this.unsubscribers = []
        if (this.activeTick) {
            await this.activeTick.catch(() => {})
        }
        this.activeClaims.clear()
        this.inFlightBotIds.clear()
        this.capabilityClient = null
        this.services = null
    }

    setServices(services: HostServices | null): void {
        this.services = services
    }

    private clearHydrateRetry(): void {
        if (this.hydrateRetryTimer !== null) {
            clearTimeout(this.hydrateRetryTimer)
            this.hydrateRetryTimer = null
        }
    }

    private canReadBots(client: PluginCapabilityClient): boolean {
        if (typeof client.has === 'function' && !client.has('bot.read')) {
            return false
        }
        return true
    }

    private scheduleHydrateRetry(): void {
        if (!this.started || this.hydrated || this.hydrateRetryTimer !== null) {
            return
        }
        const client = this.capabilityClient
        if (!client || !this.canReadBots(client)) {
            return
        }
        if (this.hydrateRetryAttempt >= this.hydrateRetryDelaysMs.length) {
            return
        }
        const delayMs = this.hydrateRetryDelaysMs[this.hydrateRetryAttempt++]
        this.hydrateRetryTimer = setTimeout(() => {
            this.hydrateRetryTimer = null
            if (!this.started || this.hydrated) {
                return
            }
            void this.refreshBots()
        }, delayMs)
    }

    async refreshBots(): Promise<BotItem[]> {
        const client = this.capabilityClient
        if (!client || typeof client.invoke !== 'function' || !this.canReadBots(client)) {
            return useBotStore.getState().bots
        }
        const seq = ++this.refreshSeq
        try {
            const list = (await client.invoke('bot:list', [])) as BotItem[] | null
            if (this.capabilityClient !== client || seq !== this.refreshSeq) {
                return useBotStore.getState().bots
            }
            if (!Array.isArray(list)) {
                if (!this.hydrated) {
                    this.scheduleHydrateRetry()
                }
                return useBotStore.getState().bots
            }
            this.hydrated = true
            this.hydrateRetryAttempt = 0
            this.clearHydrateRetry()
            useBotStore.getState().setBots(list)
            return list
        } catch (error) {
            if (this.capabilityClient === client && seq === this.refreshSeq && !this.hydrated) {
                this.scheduleHydrateRetry()
            }
            if (this.hydrated || !isExpectedBootstrapRefreshError(error)) {
                if ((error as { code?: string } | null)?.code !== 'PLUGIN_CAPABILITY_ERROR') {
                    console.error('[BotRunner] Failed to refresh bots:', error)
                }
            }
            return useBotStore.getState().bots
        }
    }

    private isRemoteDelegated(): boolean {
        return this.services?.agentRun?.isRemoteDelegated?.() === true
    }

    private isBotGloballyEnabled(): boolean {
        const botSettings = this.services?.settings?.getSnapshot?.()?.bot
        return botSettings?.enabled !== false
    }

    tick(nowOverride?: number): Promise<void> {
        if (!this.started || this.isRemoteDelegated() || !this.isBotGloballyEnabled()) {
            return Promise.resolve()
        }
        if (this.activeTick) return this.activeTick
        const tickNow = nowOverride ?? this.now()
        this.activeTick = this.runTick(tickNow).finally(() => {
            this.activeTick = null
        })
        return this.activeTick
    }

    private subscribeEvents(): void {
        const client = this.capabilityClient
        if (!client || typeof client.subscribe !== 'function') return

        const safeSubscribe = (event: string, listener: (raw: unknown) => void): void => {
            try {
                const unsub = client.subscribe(event, listener)
                if (typeof unsub === 'function') {
                    this.unsubscribers.push(unsub)
                }
            } catch {
                // Ignore subscription error when capability handle is not bound in isolated unit tests
            }
        }

        safeSubscribe('bot:updated', (raw) => {
            const payload = parseBotEventData<
                BotItem[] | { action?: string; bot?: BotItem; botId?: string }
            >(raw)
            if (!payload) {
                void this.refreshBots()
                return
            }
            if (isBotItemArray(payload)) {
                this.refreshSeq += 1
                this.hydrated = true
                this.hydrateRetryAttempt = 0
                this.clearHydrateRetry()
                useBotStore.getState().setBots(payload)
                if (
                    !this.isRemoteDelegated() &&
                    payload.some(
                        (bot) =>
                            bot.status === 'active' &&
                            typeof bot.nextTriggerAt === 'number' &&
                            bot.nextTriggerAt <= this.now(),
                    )
                ) {
                    void this.tick()
                }
                return
            }
            if (payload.action === 'deleted' && payload.botId) {
                this.refreshSeq += 1
                useBotStore.getState().removeBot(payload.botId)
                return
            }
            if (payload.bot) {
                this.refreshSeq += 1
                useBotStore.getState().upsertBot(payload.bot)
                if (
                    !this.isRemoteDelegated() &&
                    payload.bot.status === 'active' &&
                    typeof payload.bot.nextTriggerAt === 'number' &&
                    payload.bot.nextTriggerAt <= this.now()
                ) {
                    void this.tick()
                }
                return
            }
            void this.refreshBots()
        })

        safeSubscribe('bot:due', () => {
            if (!this.hydrated) {
                void this.refreshBots().then(() => {
                    if (this.started && !this.isRemoteDelegated()) {
                        void this.tick()
                    }
                })
                return
            }
            if (!this.isRemoteDelegated()) {
                void this.tick()
            }
        })

        safeSubscribe('bot:abort-run', (raw) => {
            const payload = parseBotEventData<BotAbortRunEventPayload>(raw)
            if (!payload) return
            this.handleAbortEvent(payload)
        })

        safeSubscribe('notification:system-alert', (raw) => {
            const payload = parseBotEventData<{ title?: string; body?: string; sessionId?: string }>(raw)
            if (!payload?.body) return
            const text = payload.title ? `${payload.title}: ${payload.body}` : payload.body
            this.services?.ui?.pushToast?.(text, 'error')
        })
    }

    private handleAbortEvent(payload: BotAbortRunEventPayload): void {
        const bot = useBotStore
            .getState()
            .bots.find((item) => item.id === payload.botId || item.sessionId === payload.sessionId)
        const targetSessionId = payload.sessionId || bot?.sessionId
        if (payload.botId) {
            this.activeClaims.delete(payload.botId)
            this.inFlightBotIds.delete(payload.botId)
            useBotStore.getState().setBotRunning(payload.botId, false)
        }
        if (targetSessionId) {
            const abortFn = this.services?.agentRun?.abort ?? this.services?.agentRun?.stop
            abortFn?.(targetSessionId)
        }
    }

    private async isApiConfigured(): Promise<boolean> {
        const services = this.services
        if (!services) return false
        const settingsSnapshot =
            services.settings?.getSnapshot?.() ?? (await services.settings?.get?.().catch(() => null))
        const baseUrl = settingsSnapshot?.cliProxyApi?.baseUrl?.trim() ?? ''
        const apiKey = settingsSnapshot?.cliProxyApi?.apiKey?.trim() ?? ''
        return Boolean(baseUrl && apiKey)
    }

    private async checkRuntimeReadiness(
        hasDueBots: boolean,
    ): Promise<'ready' | 'wait' | 'catalog-error'> {
        const services = this.services
        if (!services) return 'wait'
        if (!(await this.isApiConfigured())) {
            return 'wait'
        }
        let catalog = services.models?.getModels?.() ?? []
        if (Array.isArray(catalog) && catalog.length > 0) {
            return 'ready'
        }
        const catalogStatus = services.models?.getStatus?.()
        if (catalogStatus !== 'error') {
            return 'wait'
        }
        if (!hasDueBots) {
            return 'wait'
        }
        // Catalog fetch previously failed (e.g., CLIProxyAPI was unreachable on startup).
        // Retry catalog refresh on the Bot's scheduled wakeup cadence so it recovers automatically.
        if (typeof services.models?.refresh === 'function') {
            try {
                await services.models.refresh()
            } catch {
                // Keep handling below based on resulting catalog state.
            }
            catalog = services.models?.getModels?.() ?? []
            if (Array.isArray(catalog) && catalog.length > 0) {
                return 'ready'
            }
        }
        return 'catalog-error'
    }

    private async resolveWorkingDirectory(botId: string): Promise<string | undefined> {
        if (!this.cachedHomeDir) {
            try {
                const info = await this.services?.fileSystem?.getRuntimeInfo?.()
                if (typeof info?.homeDir === 'string' && info.homeDir.trim().length > 0) {
                    this.cachedHomeDir = info.homeDir.trim()
                }
            } catch {
                // Ignore runtime info failures
            }
        }
        if (!this.cachedHomeDir) return undefined
        return joinBotWorkingDirectory(this.cachedHomeDir, botId)
    }

    private isSessionRunning(sessionId: string): boolean {
        const runState = this.services?.agentRun?.getRunState?.(sessionId)
        if (!runState) return false
        return Boolean(
            runState.isStreaming ||
                (runState.runState?.status && runState.runState.status !== 'idle'),
        )
    }

    private async hasUnfinishedSessionTurn(sessionId: string): Promise<boolean> {
        const client = this.capabilityClient
        if (!client || typeof client.invoke !== 'function') return false
        if (typeof client.has === 'function' && !client.has('sessions.read')) {
            return false
        }
        try {
            const scan = (await client.invoke('session:findUnfinished', [])) as {
                unfinishedSessionIds?: unknown
                fallbackSessionIds?: unknown
                activeSubAgents?: Array<{ parentSessionId?: string; sessionId?: string }>
            } | null
            if (!scan || typeof scan !== 'object') return false
            if (
                Array.isArray(scan.unfinishedSessionIds) &&
                scan.unfinishedSessionIds.includes(sessionId)
            ) {
                return true
            }
            if (
                Array.isArray(scan.fallbackSessionIds) &&
                scan.fallbackSessionIds.includes(sessionId)
            ) {
                return true
            }
            if (
                Array.isArray(scan.activeSubAgents) &&
                scan.activeSubAgents.some((sa) => {
                    if (!sa) return false
                    const belongsToSession =
                        sa.parentSessionId === sessionId || sa.sessionId === sessionId
                    if (!belongsToSession) return false
                    // Live in-memory async background subagents are healthy, not interrupted crash leftovers.
                    const saId = typeof (sa as { id?: unknown }).id === 'string'
                        ? (sa as { id: string }).id
                        : ''
                    if (saId && this.services?.subAgents?.isLive?.(saId)) {
                        return false
                    }
                    return true
                })
            ) {
                return true
            }
            return false
        } catch {
            return false
        }
    }

    private async settleCatalogConnectionFailure(bot: BotItem): Promise<void> {
        const client = this.capabilityClient
        if (!client || typeof client.invoke !== 'function') return
        if (this.inFlightBotIds.has(bot.id) || this.isSessionRunning(bot.sessionId)) return

        this.inFlightBotIds.add(bot.id)
        let claimToken: string | null = null
        try {
            const claim = (await client.invoke('bot:claimRun', [
                bot.id,
            ])) as BotClaimResult | null
            if (!claim || !claim.claimToken) {
                return
            }
            claimToken = claim.claimToken
            const catalogError = this.services?.models?.getError?.()
            const errorMessage =
                typeof catalogError === 'string' && catalogError.trim().length > 0
                    ? catalogError.trim()
                    : 'Failed to connect to CLIProxyAPI endpoint'
            const updated = (await client.invoke('bot:settleRun', [
                {
                    botId: bot.id,
                    claimToken,
                    succeeded: false,
                    aborted: false,
                    error: errorMessage,
                },
            ])) as BotItem | null
            if (updated) {
                useBotStore.getState().upsertBot(updated)
            }
        } catch (error) {
            console.error(`[BotRunner] Failed to record upstream connection failure for bot [${bot.id}]:`, error)
        } finally {
            this.inFlightBotIds.delete(bot.id)
            if (claimToken && this.activeClaims.get(bot.id) === claimToken) {
                this.activeClaims.delete(bot.id)
            }
        }
    }

    private async runTick(nowMs: number): Promise<void> {
        if (!this.isBotGloballyEnabled()) {
            return
        }
        const bots = useBotStore.getState().bots
        const dueBots = bots.filter(
            (bot) =>
                bot.status === 'active' &&
                typeof bot.nextTriggerAt === 'number' &&
                bot.nextTriggerAt <= nowMs &&
                !this.inFlightBotIds.has(bot.id) &&
                !this.isSessionRunning(bot.sessionId),
        )
        const readiness = await this.checkRuntimeReadiness(dueBots.length > 0)
        if (readiness === 'wait') {
            return
        }
        if (readiness === 'catalog-error') {
            for (const bot of dueBots) {
                if (!this.started) break
                await this.settleCatalogConnectionFailure(bot)
            }
            return
        }
        for (const bot of dueBots) {
            if (!this.started) break
            await this.dispatchDueBot(bot)
        }
    }

    private async dispatchDueBot(bot: BotItem): Promise<void> {
        const client = this.capabilityClient
        const sendFn = this.services?.agentRun?.send ?? this.services?.chatMessages?.send
        if (!client || !sendFn) return
        if (this.isSessionRunning(bot.sessionId)) return

        this.inFlightBotIds.add(bot.id)
        let claimToken: string | null = null
        let settled = false

        const resumeFn = this.services?.agentRun?.resumeSession
        if (typeof resumeFn === 'function') {
            try {
                if (await this.hasUnfinishedSessionTurn(bot.sessionId)) {
                    if (this.isSessionRunning(bot.sessionId)) {
                        this.inFlightBotIds.delete(bot.id)
                        return
                    }
                    const resumedSessionId = await resumeFn(bot.sessionId)
                    if (resumedSessionId || this.isSessionRunning(bot.sessionId)) {
                        this.inFlightBotIds.delete(bot.id)
                        return
                    }
                }
            } catch (error) {
                console.error(`[BotRunner] Failed to auto-resume unfinished bot [${bot.id}]:`, error)
                this.inFlightBotIds.delete(bot.id)
                return
            }
        }

        const settleOnce = async (
            succeeded: boolean,
            errorMessage?: string,
            aborted = false,
        ): Promise<void> => {
            if (settled) return
            settled = true
            this.inFlightBotIds.delete(bot.id)
            if (claimToken && this.activeClaims.get(bot.id) === claimToken) {
                this.activeClaims.delete(bot.id)
            }
            useBotStore.getState().setBotRunning(bot.id, false)
            if (!claimToken) return
            try {
                const updated = (await client.invoke('bot:settleRun', [
                    {
                        botId: bot.id,
                        claimToken,
                        succeeded,
                        aborted,
                        error: errorMessage ?? null,
                    },
                ])) as BotItem | null
                if (updated) {
                    useBotStore.getState().upsertBot(updated)
                }
            } catch (err) {
                console.error(`[BotRunner] Failed to settle bot [${bot.id}]:`, err)
            }
        }

        try {
            const claim = (await client.invoke('bot:claimRun', [
                bot.id,
            ])) as BotClaimResult | null
            if (!claim || !claim.claimToken) {
                this.inFlightBotIds.delete(bot.id)
                return
            }

            claimToken = claim.claimToken
            this.activeClaims.set(bot.id, claimToken)
            useBotStore.getState().setBotRunning(bot.id, true)

            const currentBot = claim.bot ?? bot
            const rawTriggerKind = claim.triggerKind ?? currentBot.triggerKind ?? 'self'
            const triggerKind = rawTriggerKind === 'user' ? 'self' : rawTriggerKind
            const triggerPrompt = buildBotTriggerPrompt(triggerKind, claim.triggerNote ?? currentBot.triggerNote)
            const workingDirectory =
                claim.workingDirectory ||
                currentBot.workingDirectory ||
                (await this.resolveWorkingDirectory(currentBot.id))

            await waitForPendingBotSettingsSave()
            let authoritativeBotSettings: BotSettingsLookupResult | undefined
            if (typeof client.invoke === 'function') {
                try {
                    const remote = (await client.invoke('bot:getSettings', [currentBot.id])) as
                        | BotSettingsLookupResult
                        | null
                        | undefined
                    if (remote && Array.isArray(remote.subagentRoles)) {
                        authoritativeBotSettings = remote
                    }
                } catch {
                    // Fall back to local SettingsService snapshot when Main lookup is unavailable.
                }
            }
            if (authoritativeBotSettings?.enabled === false || !this.isBotGloballyEnabled()) {
                await settleOnce(true, undefined, true)
                return
            }
            const effectiveBot =
                authoritativeBotSettings?.botSnapshot &&
                authoritativeBotSettings.botSnapshot.id === currentBot.id
                    ? { ...currentBot, ...authoritativeBotSettings.botSnapshot }
                    : currentBot
            const catalogSnapshot = this.services?.models?.getModels?.() ?? []
            const hasModelInCatalog =
                Array.isArray(catalogSnapshot) &&
                catalogSnapshot.some((m: { id?: string }) => m?.id === effectiveBot.modelId)
            if (
                !hasModelInCatalog &&
                this.services?.models?.getStatus?.() === 'error' &&
                typeof this.services?.models?.refresh === 'function'
            ) {
                try {
                    await this.services.models.refresh()
                } catch {
                    // Let downstream preflight report the authoritative failure.
                }
            }
            const effectiveWorkingDirectory = effectiveBot.workingDirectory || workingDirectory
            const promptRev =
                typeof authoritativeBotSettings?.botSnapshot?.promptRevision === 'number' &&
                Number.isFinite(authoritativeBotSettings.botSnapshot.promptRevision)
                    ? authoritativeBotSettings.botSnapshot.promptRevision
                    : typeof authoritativeBotSettings?.botPromptRevision === 'number' &&
                        Number.isFinite(authoritativeBotSettings.botPromptRevision)
                      ? authoritativeBotSettings.botPromptRevision
                      : Number(effectiveBot.promptRevision ?? 0)
            const botSubagentRoles = resolveEffectiveBotSubagentRoles(
                authoritativeBotSettings ?? this.services?.settings?.getSnapshot?.()?.bot,
            )
            const rolesRev = computeBotSubagentRolesRevision(botSubagentRoles)
            const systemPromptRevision = `bot:${effectiveBot.id}:rev:${promptRev}:roles:${rolesRev}`
            const acceptedSessionId = await sendFn({
                sessionId: effectiveBot.sessionId,
                botId: effectiveBot.id,
                claimToken,
                text: triggerPrompt,
                modelId: effectiveBot.modelId,
                reasoningEffort: effectiveBot.reasoningEffort,
                workingDirectory: effectiveWorkingDirectory,
                clearProjectContext: true,
                customSystemPrompt: buildBotCoreSystemPrompt(effectiveBot.systemPrompt),
                systemPromptRevision,
                expectedPromptRevision: promptRev,
                ignoreGlobalSystemFiles: true,
                allowedToolNames: BOT_ALLOWED_TOOLS,
                requestApproval: false,
                retryDelaysMs: BOT_RETRY_DELAYS_MS,
                retryOnAllErrors: true,
                subagentExecutionMode: 'async',
                ensureSubagentsEnabled: true,
                subagentRoles: botSubagentRoles,
                turnVisibility: 'internal',
                onRunFinish: (succeeded, errorMessage, meta) =>
                    settleOnce(succeeded, errorMessage, Boolean(meta?.aborted)),
            })

            if (!acceptedSessionId) {
                await settleOnce(false, 'Agent runtime did not accept Bot trigger', false)
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            await settleOnce(false, message, false)
        }
    }
}

export const globalBotRunner = new BotRunner()

const runnerOwners = new Map<
    symbol,
    { capabilityClient: PluginCapabilityClient; services: HostServices | null; generation: number }
>()

function latestOwner() {
    let latest:
        | { capabilityClient: PluginCapabilityClient; services: HostServices | null; generation: number }
        | undefined
    for (const owner of runnerOwners.values()) {
        if (!latest || owner.generation >= latest.generation) {
            latest = owner
        }
    }
    return latest
}

export async function initBotRunner(
    capabilityClient: PluginCapabilityClient,
    services: HostServices | null,
    generation = 0,
): Promise<() => Promise<void>> {
    const owner = Symbol('bot-runner-owner')
    runnerOwners.set(owner, { capabilityClient, services, generation })
    const active = latestOwner()
    if (active) {
        await globalBotRunner.start({
            capabilityClient: active.capabilityClient,
            services: active.services,
        })
    }
    let released: Promise<void> | undefined
    return () => {
        if (released) return released
        runnerOwners.delete(owner)
        const next = latestOwner()
        if (next) {
            released = globalBotRunner.start({
                capabilityClient: next.capabilityClient,
                services: next.services,
            })
        } else {
            released = globalBotRunner.stop()
        }
        return released
    }
}
