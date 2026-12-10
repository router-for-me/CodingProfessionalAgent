import { definePluginEntry } from '@cpa/plugin-sdk'
import {
    normalizeBotSettings,
    type BotSettings,
    type ChatRendererContribution,
    type PluginContext,
    type SettingsSectionContribution,
    type SlotContribution,
} from '@cpa/plugin-api'
import { BotMessageSquare, getDefaultHostServices, useSettings } from '@cpa/plugin-ui'
import { BOT_NOTIFY_USER_TOOL_NAME } from '../shared/botTypes.js'
import { BotSidebarSection } from './components/BotSidebarSection.js'
import { BotFormModal } from './components/BotFormModal.js'
import { BotDeleteConfirmModal } from './components/BotDeleteConfirmModal.js'
import { BotTitleBarHeader } from './components/BotTitleBarHeader.js'
import { BotNotifyCard } from './components/BotNotifyCard.js'
import { BotSettingsSection } from './components/BotSettingsSection.js'
import { globalBotRunner, initBotRunner, parseBotEventData } from './runner/botRunner.js'
import { useBotStore } from './stores/botStore.js'

export {
    BotSidebarSection,
    BotFormModal,
    BotDeleteConfirmModal,
    BotTitleBarHeader,
    BotNotifyCard,
    BotSettingsSection,
}

const activeCleanups = new WeakMap<PluginContext, () => Promise<void>>()

export const botRendererEntry = definePluginEntry({
    runtime: 'renderer',
    async activate(context: PluginContext) {
        const capClient = context.capabilityClient
        const services = (context as { services?: any }).services ?? getDefaultHostServices()

        const SidebarBound = () => <BotSidebarSection capabilityClient={capClient} />
        const ModalsBound = () => {
            const settings = useSettings()
            if (settings?.bot?.enabled === false) {
                return null
            }
            return (
                <>
                    <BotFormModal capabilityClient={capClient} />
                    <BotDeleteConfirmModal capabilityClient={capClient} />
                </>
            )
        }
        const TitleBarBound = (props: { sessionId?: string | null; sessionTitle?: string | null }) => (
            <BotTitleBarHeader sessionId={props?.sessionId} sessionTitle={props?.sessionTitle} />
        )
        const SettingsBound = () => <BotSettingsSection capabilityClient={capClient} />

        context.register<SlotContribution>({
            kind: 'slot',
            id: 'bot-sidebar-section',
            target: 'layout.sidebar.content',
            value: {
                id: 'bot-sidebar-section',
                pluginId: 'cpa.core.bot',
                order: 5,
                component: SidebarBound as any,
            },
        })

        context.register<SlotContribution>({
            kind: 'slot',
            id: 'bot-modals-overlay',
            target: 'workspace.overlay',
            value: {
                id: 'bot-modals-overlay',
                pluginId: 'cpa.core.bot',
                order: 20,
                component: ModalsBound as any,
            },
        })

        context.register<SlotContribution>({
            kind: 'slot',
            id: 'bot-titlebar-header',
            target: 'layout.titlebar.center',
            value: {
                id: 'bot-titlebar-header',
                pluginId: 'cpa.core.bot',
                order: 20,
                component: TitleBarBound as any,
            },
        })

        context.register<ChatRendererContribution>({
            kind: 'chat-renderer',
            id: 'bot-notify-card',
            priority: 40,
            value: {
                id: 'bot-notify-card',
                target: 'part',
                priority: 40,
                groupKey: 'standalone',
                matches: (part: any) =>
                    part?.type === 'tool_call' && part?.name === BOT_NOTIFY_USER_TOOL_NAME,
                component: BotNotifyCard as any,
            },
        })

        context.register<SettingsSectionContribution>({
            kind: 'settings',
            id: 'bot',
            value: {
                id: 'bot',
                groupId: 'code',
                order: 27,
                labelKey: 'settings.nav.bot',
                icon: BotMessageSquare,
                component: SettingsBound,
                keywords: [
                    'bot',
                    'bots',
                    'enable',
                    'disable',
                    'toggle',
                    'enabled',
                    'sidebar',
                    'subagent',
                    'subagents',
                    'role',
                    'roles',
                    'model',
                    'preset',
                    'explore',
                    'debug',
                    'architect',
                    'review',
                    'code',
                    '开启',
                    '关闭',
                    '启用',
                    '禁用',
                    '开关',
                    '侧边栏',
                    '探索',
                    '调试',
                    '架构',
                    '审查',
                    '编码',
                ],
                items: [
                    {
                        id: 'botEnabled',
                        labelKey: 'settings.bot.enabled',
                        descriptionKey: 'settings.bot.enabledDesc',
                        keywords: [
                            'bot',
                            'bots',
                            'enable',
                            'disable',
                            'toggle',
                            'enabled',
                            'sidebar',
                            '开启',
                            '关闭',
                            '启用',
                            '禁用',
                            '开关',
                            '侧边栏',
                        ],
                    },
                    {
                        id: 'botSubagentRoles',
                        labelKey: 'settings.bot.subagentRoles.title',
                        descriptionKey: 'settings.bot.subagentRoles.subtitle',
                        keywords: [
                            'bot',
                            'subagent',
                            'role',
                            'roles',
                            'model',
                            'reasoning',
                            'explore',
                            'debug',
                            'architect',
                            'review',
                            'code',
                            '探索',
                            '调试',
                            '架构',
                            '审查',
                            '编码',
                        ],
                    },
                ],
            },
        })

        if (capClient) {
            let disposed = false
            const disposers: Array<() => void | Promise<void>> = []

            const releaseRunner = await initBotRunner(capClient, services, context.generation)
            disposers.push(releaseRunner)

            const applyAuthoritativeBotSettings = (raw: unknown) => {
                if (disposed || !raw || typeof raw !== 'object') return
                const incoming = normalizeBotSettings(raw)
                const settingsSvc = services?.settings
                if (!settingsSvc) return
                const current = normalizeBotSettings(settingsSvc.getSnapshot?.()?.bot)
                const incomingRev = incoming.revision ?? 0
                const currentRev = current.revision ?? 0
                if (incomingRev < currentRev) return
                const incomingEnabled = incoming.enabled !== false
                const currentEnabled = current.enabled !== false
                if (
                    incomingRev === currentRev &&
                    incomingEnabled === currentEnabled &&
                    JSON.stringify(incoming.subagentRoles) === JSON.stringify(current.subagentRoles)
                ) {
                    return
                }
                if (typeof settingsSvc.setBotSettings === 'function') {
                    settingsSvc.setBotSettings(incoming)
                }
                if (!incomingEnabled) {
                    const botStore = useBotStore.getState()
                    if (botStore.modalOpen) botStore.closeModal()
                    if (botStore.deletingBot) botStore.closeDeleteModal()
                } else if (!currentEnabled) {
                    void globalBotRunner.tick()
                }
            }

            const syncBotSettings = () => {
                if (disposed || typeof capClient.invoke !== 'function') return
                void capClient
                    .invoke('bot:getSettings', [])
                    .then((remote) => {
                        if (remote && typeof remote === 'object') {
                            applyAuthoritativeBotSettings(remote)
                        }
                    })
                    .catch(() => {
                        // Ignore transient lookup failures during bootstrap/reconnection.
                    })
            }

            if (typeof capClient.subscribe === 'function') {
                try {
                    const unsubSettingsUpdated = capClient.subscribe(
                        'bot:settings-updated',
                        (raw: unknown) => {
                            const parsed = parseBotEventData<{ bot?: BotSettings } | BotSettings>(raw)
                            const payloadBot =
                                parsed && typeof parsed === 'object' && 'bot' in parsed
                                    ? (parsed as { bot?: BotSettings }).bot
                                    : parsed
                            if (payloadBot) {
                                applyAuthoritativeBotSettings(payloadBot)
                            }
                        },
                    )
                    if (typeof unsubSettingsUpdated === 'function') {
                        disposers.push(unsubSettingsUpdated)
                    }
                } catch {
                    // Ignore when capability subscription is unavailable in isolated tests.
                }
            }

            const syncBots = () => {
                if (disposed) return
                void globalBotRunner.refreshBots()
                syncBotSettings()
            }

            if (context.events && typeof context.events.on === 'function') {
                const unsubCommitted = context.events.on('platform:generation-committed', syncBots)
                if (typeof unsubCommitted === 'function') {
                    disposers.push(unsubCommitted)
                }
                const unsubReconnected = context.events.on('host:reconnected', syncBots)
                if (typeof unsubReconnected === 'function') {
                    disposers.push(unsubReconnected)
                }
            }

            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                const onVisibilityChange = () => {
                    if (document.visibilityState === 'visible') {
                        syncBots()
                    }
                }
                document.addEventListener('visibilitychange', onVisibilityChange)
                disposers.push(() => {
                    document.removeEventListener('visibilitychange', onVisibilityChange)
                })
            }

            if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
                const onOnline = () => {
                    syncBots()
                }
                window.addEventListener('online', onOnline)
                disposers.push(() => {
                    window.removeEventListener('online', onOnline)
                })
            }

            activeCleanups.set(context, async () => {
                disposed = true
                for (const dispose of disposers.splice(0).reverse()) {
                    await dispose()
                }
            })
        }
    },
    async deactivate(context: PluginContext) {
        const cleanup = activeCleanups.get(context)
        activeCleanups.delete(context)
        if (cleanup) {
            await cleanup()
        }
    },
})

export const entry = botRendererEntry
export default botRendererEntry
