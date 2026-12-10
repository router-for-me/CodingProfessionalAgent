import { definePluginEntry } from '@cpa/plugin-sdk'
import {
    isBotPresetSubagentRoleId,
    normalizeBotSettings,
    type BotSettings,
    type BotSettingsLookupResult,
    type BotSettingsPatchInput,
    type BotSettleInput,
    type CapabilityEventContribution,
    type CreateBotInput,
    type PluginContext,
    type RpcDescriptor,
    type ServiceDescriptor,
    type SubagentRole,
    type SystemAlertNotificationPayload,
    type UpdateBotInput,
} from '@cpa/plugin-api'
import {
    BotCoordinatorService,
    type BotSessionServiceLike,
} from './botCoordinatorService.js'
import type { BotSetTimerInput } from '../shared/botTypes.js'

export { BotCoordinatorService }

let hasPerformedColdStartRecovery = false
const activeMainCleanups = new WeakMap<PluginContext, () => void>()

function unwrapService<T>(raw: any, context: PluginContext): T {
    if (raw && typeof raw.create === 'function') {
        return raw.create({
            get: (id: string) => unwrapService(context.getService(id), context),
            capabilities: context.capabilities,
            capabilityClient: context.capabilityClient,
        }) as T
    }
    return raw as T
}

export const botMainEntry = definePluginEntry({
    runtime: 'main',
    activate(context: PluginContext) {
        const emitEvent = (event: any, rpcCtx?: any) => {
            if (typeof rpcCtx?.emitEvent === 'function') {
                rpcCtx.emitEvent(event)
            } else if (typeof rpcCtx?.emitNativeEvent === 'function') {
                rpcCtx.emitNativeEvent(event)
            } else if (typeof (context as any)?.emitEvent === 'function') {
                ;(context as any).emitEvent(event)
            }
            void context.events?.emit?.(event.kind, event)
        }

        const sessionService = unwrapService<BotSessionServiceLike>(
            context.getService('sessionService'),
            context,
        )

        let sessionRunRegistry: { getActiveRuns?: () => Array<{ sessionId: string; status: string }> } | null = null
        try {
            sessionRunRegistry = unwrapService(context.getService('sessionRunRegistry'), context)
        } catch {
            sessionRunRegistry = null
        }

        const notifySystemAlert = async (payload: SystemAlertNotificationPayload): Promise<void> => {
            if (typeof context.capabilityClient?.invoke === 'function') {
                await context.capabilityClient.invoke('notification:systemAlert', [payload])
            }
        }

        const isSessionActive = (sessionId: string): boolean => {
            const runs = sessionRunRegistry?.getActiveRuns?.() ?? []
            return runs.some((run) => run.sessionId === sessionId && run.status !== 'idle')
        }

        const isSessionAwaitingAsk = async (sessionId: string): Promise<boolean> => {
            if (typeof context.capabilityClient?.invoke !== 'function') {
                return true
            }
            try {
                const res = (await context.capabilityClient.invoke('ask:getRequests', [
                    { sessionId },
                ])) as { request?: unknown } | null
                return Boolean(res?.request)
            } catch {
                // Fail safe: preserve claim if ask status cannot be verified
                return true
            }
        }

        const getLocale = async (): Promise<string | undefined> => {
            try {
                const kvStoreService = unwrapService(
                    context.getService('kvStoreService'),
                    context,
                ) as { get?: (key: string) => Promise<unknown> } | null
                const raw = (await kvStoreService?.get?.('app-state')) as
                    | {
                          settings?: { locale?: string; language?: string }
                          locale?: string
                          language?: string
                      }
                    | null
                    | undefined
                return (
                    raw?.settings?.locale ??
                    raw?.settings?.language ??
                    raw?.locale ??
                    raw?.language
                )
            } catch {
                return undefined
            }
        }

        type KvStoreLike = {
            get?: (key: string) => Promise<unknown>
            getSync?: (key: string) => unknown
            set?: (key: string, value: unknown) => Promise<void>
            subscribe?: (key: string, listener: (value: unknown) => void) => () => void
        }

        const getKvStoreService = (): KvStoreLike | null => {
            try {
                return unwrapService(context.getService('kvStoreService'), context) as KvStoreLike | null
            } catch {
                return null
            }
        }

        const extractBotSettings = (appState: unknown): BotSettings => {
            const rawBot =
                appState && typeof appState === 'object'
                    ? (appState as { settings?: { bot?: unknown } }).settings?.bot
                    : undefined
            return normalizeBotSettings(rawBot)
        }

        const botRolesSignature = (botSettings: BotSettings): string =>
            JSON.stringify(botSettings.subagentRoles)

        const initialKvStore = getKvStoreService()
        let botGloballyEnabled = true
        let lastBotRolesSignature: string | null = null
        if (initialKvStore && typeof initialKvStore.getSync === 'function') {
            try {
                const syncBotSettings = extractBotSettings(initialKvStore.getSync('app-state'))
                botGloballyEnabled = syncBotSettings.enabled !== false
                lastBotRolesSignature = botRolesSignature(syncBotSettings)
            } catch {
                // Fall back to async baseline hydration below.
            }
        }

        const coordinator = new BotCoordinatorService({
            sessionService,
            emitEvent,
            notifySystemAlert,
            isSessionActive,
            isSessionAwaitingAsk,
            getLocale,
            isGloballyEnabled: () => botGloballyEnabled,
            enableWatchdog: true,
        })
        const coldStart = !hasPerformedColdStartRecovery
        hasPerformedColdStartRecovery = true
        coordinator.recoverOnStartup(undefined, { coldStart })

        // Invalidate cached enhanced Bot prompts whenever Bot subagent settings change in app-state.
        let disposed = false
        let unsubAppState: (() => void) | undefined
        let settingsOpChain: Promise<void> = Promise.resolve()

        const serializeSettingsOp = <T>(op: () => Promise<T>): Promise<T> => {
            const next = settingsOpChain.then(op, op)
            settingsOpChain = next.then(
                () => undefined,
                () => undefined,
            )
            return next
        }

        const getBotSettings = async (botId?: string): Promise<BotSettingsLookupResult> => {
            return serializeSettingsOp(async () => {
                const kvStoreService = getKvStoreService()
                if (!kvStoreService || typeof kvStoreService.get !== 'function') {
                    throw new Error('KVStore service is unavailable for Bot settings lookup.')
                }
                const raw = await kvStoreService.get('app-state')
                const settings = extractBotSettings(raw)
                const trimmedBotId = typeof botId === 'string' ? botId.trim() : ''
                if (!trimmedBotId) {
                    return settings
                }
                const botRecord = coordinator.get(trimmedBotId)
                const botPromptRevision =
                    botRecord && typeof botRecord.promptRevision === 'number'
                        ? botRecord.promptRevision
                        : undefined
                const botSnapshot = botRecord
                    ? {
                          id: botRecord.id,
                          sessionId: botRecord.sessionId,
                          modelId: botRecord.modelId,
                          reasoningEffort: botRecord.reasoningEffort,
                          systemPrompt: botRecord.systemPrompt,
                          workingDirectory: botRecord.workingDirectory,
                          promptRevision: Number(botRecord.promptRevision ?? 0),
                          status: botRecord.status,
                          pauseReason: botRecord.pauseReason,
                      }
                    : undefined
                return {
                    ...settings,
                    ...(botPromptRevision !== undefined ? { botPromptRevision } : {}),
                    ...(botSnapshot ? { botSnapshot } : {}),
                }
            })
        }

        const applyBotSettingsPatch = (
            existingBot: BotSettings,
            rawInput: unknown,
        ): BotSettings => {
            if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
                throw new Error('Invalid Bot settings patch payload.')
            }
            const existingEnabled = existingBot.enabled !== false
            const existingRoles = existingBot.subagentRoles
            const existingRevision = existingBot.revision ?? 0
            const patchInput = rawInput as Partial<BotSettingsPatchInput> & { op?: unknown }

            if (patchInput.op === 'set-enabled') {
                const rawEnabled = (patchInput as { enabled?: unknown }).enabled
                if (typeof rawEnabled !== 'boolean') {
                    throw new Error('Bot settings set-enabled payload must provide a boolean enabled flag.')
                }
                return normalizeBotSettings({
                    enabled: rawEnabled,
                    subagentRoles: [...existingRoles],
                })
            }

            if (patchInput.op === 'upsert-role') {
                const roleId = typeof patchInput.roleId === 'string' ? patchInput.roleId.trim() : ''
                const rolePatch =
                    patchInput.patch &&
                    typeof patchInput.patch === 'object' &&
                    !Array.isArray(patchInput.patch)
                        ? (patchInput.patch as Partial<SubagentRole>)
                        : {}
                if (!roleId) {
                    return normalizeBotSettings({
                        enabled: existingEnabled,
                        subagentRoles: [...existingRoles],
                    })
                }
                const lowerTarget = roleId.toLowerCase()
                let found = false
                const nextRoles = existingRoles.map((role) => {
                    if (role.id.toLowerCase() !== lowerTarget) return role
                    found = true
                    return {
                        ...role,
                        ...rolePatch,
                        id: role.id,
                    }
                })
                if (!found) {
                    nextRoles.push({
                        id: roleId,
                        name: typeof rolePatch.name === 'string' ? rolePatch.name : '',
                        description:
                            typeof rolePatch.description === 'string' ? rolePatch.description : '',
                        modelId: typeof rolePatch.modelId === 'string' ? rolePatch.modelId : '',
                        reasoningEffort:
                            typeof rolePatch.reasoningEffort === 'string'
                                ? rolePatch.reasoningEffort
                                : 'default',
                    })
                }
                return normalizeBotSettings({
                    enabled: existingEnabled,
                    subagentRoles: nextRoles,
                })
            }

            const isValidRoleObject = (entry: unknown): entry is Record<string, unknown> => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
                const rec = entry as Record<string, unknown>
                return (
                    typeof rec.id === 'string' &&
                    rec.id.trim().length > 0 &&
                    typeof rec.name === 'string' &&
                    typeof rec.description === 'string' &&
                    typeof rec.modelId === 'string' &&
                    typeof rec.reasoningEffort === 'string'
                )
            }

            if (patchInput.op === 'add-role') {
                if (!isValidRoleObject(patchInput.role)) {
                    throw new Error('Bot settings add-role payload must provide a valid role object.')
                }
                return normalizeBotSettings({
                    enabled: existingEnabled,
                    subagentRoles: [...existingRoles, patchInput.role as unknown as SubagentRole],
                })
            }

            if (patchInput?.op === 'delete-role') {
                const roleId = typeof patchInput.roleId === 'string' ? patchInput.roleId.trim() : ''
                if (!roleId || isBotPresetSubagentRoleId(roleId)) {
                    return normalizeBotSettings({
                        enabled: existingEnabled,
                        subagentRoles: [...existingRoles],
                    })
                }
                const lowerTarget = roleId.toLowerCase()
                return normalizeBotSettings({
                    enabled: existingEnabled,
                    subagentRoles: existingRoles.filter((r) => r.id.toLowerCase() !== lowerTarget),
                })
            }

            if (patchInput.op === undefined || patchInput.op === 'replace') {
                const rawSubagentRoles = (patchInput as { subagentRoles?: unknown }).subagentRoles
                if (!Array.isArray(rawSubagentRoles)) {
                    throw new Error('Bot settings replace payload must provide a subagentRoles array.')
                }
                if (!rawSubagentRoles.every((entry) => isValidRoleObject(entry))) {
                    throw new Error(
                        'Bot settings replace payload contains invalid role entries.',
                    )
                }
                const expectedRev =
                    typeof (patchInput as { expectedRevision?: unknown }).expectedRevision === 'number'
                        ? (patchInput as { expectedRevision: number }).expectedRevision
                        : typeof (patchInput as { revision?: unknown }).revision === 'number'
                          ? (patchInput as { revision: number }).revision
                          : undefined
                if (existingRevision > 0 && expectedRev !== existingRevision) {
                    throw new Error(
                        `Stale Bot settings revision (expected ${existingRevision}, received ${String(expectedRev)}).`,
                    )
                }
                const rawEnabled = (patchInput as { enabled?: unknown }).enabled
                return normalizeBotSettings({
                    ...(rawInput as Record<string, unknown>),
                    enabled: typeof rawEnabled === 'boolean' ? rawEnabled : existingEnabled,
                })
            }

            throw new Error(`Unsupported Bot settings operation: ${String(patchInput.op)}`)
        }

        const saveBotSettings = async (
            input: unknown,
            rpcCtx?: any,
        ): Promise<BotSettings> => {
            return serializeSettingsOp(async () => {
                const kvStoreService = getKvStoreService()
                if (
                    !kvStoreService ||
                    typeof kvStoreService.get !== 'function' ||
                    typeof kvStoreService.set !== 'function'
                ) {
                    throw new Error('KVStore service is unavailable for Bot settings persistence.')
                }
                const currentRaw = await kvStoreService.get('app-state')
                const currentState =
                    currentRaw && typeof currentRaw === 'object' && !Array.isArray(currentRaw)
                        ? { ...(currentRaw as Record<string, unknown>) }
                        : {}
                const currentSettings =
                    currentState.settings &&
                    typeof currentState.settings === 'object' &&
                    !Array.isArray(currentState.settings)
                        ? { ...(currentState.settings as Record<string, unknown>) }
                        : {}
                const existingBot = extractBotSettings(currentState)
                const existingRevision = existingBot.revision ?? 0
                const mergedNormalized = applyBotSettingsPatch(existingBot, input)
                const nextRevision = existingRevision + 1
                const nextBot: BotSettings = {
                    enabled: mergedNormalized.enabled !== false,
                    subagentRoles: mergedNormalized.subagentRoles,
                    revision: nextRevision,
                }
                const nextSignature = botRolesSignature(nextBot)
                const prevSignature = lastBotRolesSignature ?? botRolesSignature(existingBot)
                const previousSignatureSnapshot = lastBotRolesSignature
                const previousEnabledSnapshot = botGloballyEnabled
                lastBotRolesSignature = nextSignature
                botGloballyEnabled = nextBot.enabled !== false

                currentSettings.bot = nextBot
                currentState.settings = currentSettings
                try {
                    await kvStoreService.set('app-state', currentState)
                } catch (error) {
                    lastBotRolesSignature = previousSignatureSnapshot
                    botGloballyEnabled = previousEnabledSnapshot
                    throw error
                }

                if (nextSignature !== prevSignature) {
                    coordinator.invalidateAllPrompts()
                }
                emitEvent(
                    {
                        kind: 'bot:settings-updated',
                        data: JSON.stringify({ bot: nextBot }),
                    },
                    rpcCtx,
                )
                return nextBot
            })
        }

        if (initialKvStore && typeof initialKvStore.subscribe === 'function') {
            unsubAppState = initialKvStore.subscribe('app-state', (nextAppState: unknown) => {
                if (disposed) return
                const nextBot = extractBotSettings(nextAppState)
                botGloballyEnabled = nextBot.enabled !== false
                const nextSignature = botRolesSignature(nextBot)
                // If an update arrives before async baseline hydration finishes, invalidate conservatively
                // rather than silently dropping a real cold-start edit.
                if (lastBotRolesSignature === null || nextSignature !== lastBotRolesSignature) {
                    lastBotRolesSignature = nextSignature
                    coordinator.invalidateAllPrompts()
                    return
                }
                lastBotRolesSignature = nextSignature
            })
            if (lastBotRolesSignature === null && typeof initialKvStore.get === 'function') {
                void initialKvStore
                    .get('app-state')
                    .then((initialAppState) => {
                        if (disposed || lastBotRolesSignature !== null) return
                        const initialBot = extractBotSettings(initialAppState)
                        botGloballyEnabled = initialBot.enabled !== false
                        lastBotRolesSignature = botRolesSignature(initialBot)
                    })
                    .catch(() => {})
            }
        }
        activeMainCleanups.set(context, () => {
            disposed = true
            unsubAppState?.()
            unsubAppState = undefined
        })

        // 1. Register service
        context.register<ServiceDescriptor<BotCoordinatorService>>({
            kind: 'service',
            id: 'botCoordinatorService',
            value: {
                id: 'botCoordinatorService',
                dependencies: ['sessionService'],
                create: () => coordinator,
                dispose: (service) => {
                    service.dispose()
                },
            },
        })

        // 2. Register native capability events
        const eventList: CapabilityEventContribution[] = [
            { event: 'bot:updated', capability: 'bot.read' },
            { event: 'bot:due', capability: 'bot.read' },
            { event: 'bot:abort-run', capability: 'bot.read' },
            { event: 'bot:settings-updated', capability: 'bot.read' },
        ]
        for (const evt of eventList) {
            context.register<CapabilityEventContribution>({
                kind: 'native-event',
                id: evt.event,
                value: evt,
            })
        }

        // 3. Register RPC descriptors
        const rpcList: RpcDescriptor[] = [
            {
                method: 'bot:list',
                aliases: ['BotList'],
                ipcChannel: 'bot:list',
                capability: 'bot.read',
                invoke: async () => coordinator.list(),
            },
            {
                method: 'bot:get',
                aliases: ['BotGet'],
                ipcChannel: 'bot:get',
                capability: 'bot.read',
                invoke: async (_rpcCtx, args) => coordinator.get(args[0] as string),
            },
            {
                method: 'bot:create',
                aliases: ['BotCreate'],
                ipcChannel: 'bot:create',
                capability: 'bot.write',
                invoke: async (rpcCtx, args) =>
                    coordinator.create(args[0] as CreateBotInput, rpcCtx),
            },
            {
                method: 'bot:update',
                aliases: ['BotUpdate'],
                ipcChannel: 'bot:update',
                capability: 'bot.write',
                invoke: async (rpcCtx, args) =>
                    coordinator.update(args[0] as string, args[1] as UpdateBotInput, rpcCtx),
            },
            {
                method: 'bot:pause',
                aliases: ['BotPause'],
                ipcChannel: 'bot:pause',
                capability: 'bot.manage',
                invoke: async (rpcCtx, args) => coordinator.pause(args[0] as string, rpcCtx),
            },
            {
                method: 'bot:resume',
                aliases: ['BotResume'],
                ipcChannel: 'bot:resume',
                capability: 'bot.manage',
                invoke: async (rpcCtx, args) => coordinator.resume(args[0] as string, rpcCtx),
            },
            {
                method: 'bot:delete',
                aliases: ['BotDelete'],
                ipcChannel: 'bot:delete',
                capability: 'bot.write',
                invoke: async (rpcCtx, args) => coordinator.delete(args[0] as string, rpcCtx),
            },
            {
                method: 'bot:setTimer',
                aliases: ['BotSetTimer'],
                ipcChannel: 'bot:setTimer',
                capability: 'bot.manage',
                invoke: async (rpcCtx, args) =>
                    coordinator.setTimer(args[0] as BotSetTimerInput, rpcCtx),
            },
            {
                method: 'bot:claimRun',
                aliases: ['BotClaimRun'],
                ipcChannel: 'bot:claimRun',
                capability: 'bot.manage',
                invoke: async (rpcCtx, args) =>
                    coordinator.claimRun(
                        args[0] as string,
                        args[1] as { isUserTurn?: boolean; now?: number; expectedSessionId?: string } | undefined,
                        rpcCtx,
                    ),
            },
            {
                method: 'bot:settleRun',
                aliases: ['BotSettleRun'],
                ipcChannel: 'bot:settleRun',
                capability: 'bot.manage',
                invoke: async (rpcCtx, args) =>
                    coordinator.settleRun(args[0] as BotSettleInput, rpcCtx),
            },
            {
                method: 'bot:getSettings',
                aliases: ['BotGetSettings'],
                ipcChannel: 'bot:getSettings',
                capability: 'bot.read',
                invoke: async (_rpcCtx, args) =>
                    getBotSettings(typeof args?.[0] === 'string' ? args[0] : undefined),
            },
            {
                method: 'bot:saveSettings',
                aliases: ['BotSaveSettings'],
                ipcChannel: 'bot:saveSettings',
                capability: 'bot.write',
                invoke: async (rpcCtx, args) => saveBotSettings(args[0], rpcCtx),
            },
        ]

        for (const descriptor of rpcList) {
            context.register<RpcDescriptor>({
                kind: 'rpc',
                id: descriptor.method,
                value: descriptor,
            })
        }
    },
    deactivate(context: PluginContext) {
        const cleanup = activeMainCleanups.get(context)
        activeMainCleanups.delete(context)
        cleanup?.()
    },
})

export const entry = botMainEntry
export default botMainEntry
