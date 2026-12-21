import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HostServicesProvider } from '@cpa/plugin-ui'
import type { BotItem, HostServices, PluginCapabilityClient } from '@cpa/plugin-api'
import { useBotStore } from '../stores/botStore.js'
import { BotSidebarSection } from './BotSidebarSection.js'
import { BotFormModal } from './BotFormModal.js'
import { BotDeleteConfirmModal } from './BotDeleteConfirmModal.js'
import { BotTitleBarHeader } from './BotTitleBarHeader.js'
import { BotNotifyCard } from './BotNotifyCard.js'
import {
    BranchPickerControl,
    EnvironmentPickerControl,
    ProjectPickerControl,
    WorkLocationPickerControl,
} from '../../../cpa.core.session-manager/renderer/components/ComposerContextControls.js'
import { ModelSelect } from '../../../cpa.core.composer/renderer/components/ModelSelect.js'
import { buildSlashSuggestions } from '../../../cpa.core.composer/renderer/components/SlashMenu.js'

function makeBot(overrides: Partial<BotItem> = {}): BotItem {
    return {
        id: 'bot-1',
        sessionId: 'bot-sess-1',
        name: 'API Monitor',
        modelId: 'claude-sonnet-4-5',
        reasoningEffort: 'medium',
        systemPrompt: 'Check API availability every 5 minutes.',
        status: 'active',
        pauseReason: null,
        nextTriggerAt: Date.now() + 60_000,
        triggerKind: 'self',
        triggerNote: 'Check /health',
        activeClaimToken: null,
        activeClaimedAt: null,
        timerSetInCurrentRun: false,
        consecutiveFallbackFailures: 0,
        lastRunAt: Date.now() - 30_000,
        lastError: null,
        workingDirectory: '/Users/tester/.coding-professional-agent/bots/bot-1',
        createdAt: 1000,
        updatedAt: 1000,
        ...overrides,
    }
}

function makeMockServices(options?: {
    sessions?: Array<Record<string, unknown>>
    currentSessionId?: string | null
    manuallyMarkedUnreadIds?: string[]
    navigate?: ReturnType<typeof vi.fn>
}): HostServices {
    const sessions = options?.sessions ?? [
        {
            id: 'bot-sess-1',
            title: 'API Monitor',
            botId: 'bot-1',
            unread: true,
            createdAt: 1000,
            updatedAt: 1000,
        },
        {
            id: 'bot-sess-2',
            title: 'Paused Bot',
            botId: 'bot-2',
            unread: false,
            createdAt: 900,
            updatedAt: 900,
        },
        {
            id: 'bot-sess-3',
            title: 'Alert Bot',
            botId: 'bot-3',
            unread: 'error',
            createdAt: 800,
            updatedAt: 800,
        },
    ]
    const models = [
        {
            id: 'claude-sonnet-4-5',
            label: 'Claude Sonnet 4.5',
            supportsFast: true,
            reasoningLevels: [
                { id: 'low', requestValue: 'low' },
                { id: 'medium', requestValue: 'medium' },
                { id: 'high', requestValue: 'high' },
            ],
            input: ['text'],
            contextWindow: 200_000,
            maxTokens: 8192,
        },
        {
            id: 'gpt-6-sol',
            label: 'GPT 6 Sol',
            supportsFast: false,
            reasoningLevels: [],
            input: ['text'],
            contextWindow: 256_000,
            maxTokens: 16384,
        },
    ]
    const settings = {
        modelId: 'claude-sonnet-4-5',
        reasoningLevel: 'medium',
        speed: 'standard',
        modelSettings: { enableAll: true, models: {} },
    }
    const projects = [{ id: 'proj-1', name: 'Workspace', path: '/repo', createdAt: 1, updatedAt: 1 }]
    const activeRuns = {}
    const uiState = {
        collapsedGroups: {},
        pendingSessionContext: { projectId: null, branch: null, workLocation: 'local', environmentId: null },
    }
    return {
        sessions: {
            getSnapshot: () => sessions,
            subscribe: () => () => {},
            getCurrentSessionId: () =>
                options && 'currentSessionId' in options ? (options.currentSessionId ?? null) : 'other-session',
            setCurrentSessionId: vi.fn(),
            isManuallyMarkedUnread: (id: string) =>
                Boolean(options?.manuallyMarkedUnreadIds?.includes(id)),
        },
        projects: {
            getSnapshot: () => projects,
            subscribe: () => () => {},
        },
        models: {
            getModels: () => models,
            getStatus: () => 'ready',
            getError: () => null,
            subscribe: () => () => {},
            refresh: vi.fn(async () => models),
            isLoading: () => false,
        },
        settings: {
            getSnapshot: () => settings,
            get: async () => settings,
            subscribe: () => () => {},
        },
        ui: {
            getSnapshot: () => uiState,
            subscribe: () => () => {},
            toggleGroup: vi.fn(),
            getPendingSessionContext: () => uiState.pendingSessionContext,
            setPendingSessionContext: vi.fn(),
            pushToast: vi.fn(),
        },
        navigation: {
            navigate: options?.navigate ?? vi.fn(),
        },
        chatMessages: {
            getActiveRuns: () => activeRuns,
            subscribeActiveRuns: () => () => {},
        },
    } as unknown as HostServices
}

describe('cpa.core.bot UI components & Composer convergence', () => {
    beforeEach(() => {
        useBotStore.getState().reset()
    })

    it('renders BotSidebarSection with status badges, navigation, and portal action menu', async () => {
        const bots = [
            makeBot({ id: 'bot-1', sessionId: 'bot-sess-1', name: 'API Monitor', status: 'active' }),
            makeBot({ id: 'bot-2', sessionId: 'bot-sess-2', name: 'Paused Bot', status: 'paused', pauseReason: 'user', nextTriggerAt: null }),
            makeBot({ id: 'bot-3', sessionId: 'bot-sess-3', name: 'Alert Bot', status: 'paused', pauseReason: 'consecutive_failures', nextTriggerAt: null, lastError: '503 Unavailable' }),
        ]
        useBotStore.getState().setBots(bots)
        useBotStore.getState().setBotRunning('bot-1', true)

        const navigate = vi.fn()
        const services = makeMockServices({ navigate })
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:pause') return { ...bots[0], status: 'paused', pauseReason: 'user' }
            if (method === 'bot:resume') return { ...bots[1], status: 'active', pauseReason: null }
            return null
        })
        const capClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: () => () => {},
        }

        render(
            <HostServicesProvider services={services}>
                <BotSidebarSection capabilityClient={capClient} />
            </HostServicesProvider>,
        )

        // Section title matches Projects SectionLabel typography and renders without leading icons
        const titleButton = screen.getByText('Bot').closest('button')
        expect(titleButton).not.toBeNull()
        expect(titleButton?.className).toContain('text-[11px]')
        expect(titleButton?.className).toContain('tracking-wide')
        expect(titleButton?.className).toContain('text-[var(--text-muted)]')
        expect(titleButton?.querySelectorAll('svg')).toHaveLength(0)

        // Bot list container matches ProjectGroup tree indentation and vertical guide line
        const botList = screen.getByTestId('bot-sidebar-list')
        expect(botList.className).toContain('ml-2')
        expect(botList.className).toContain('border-l')
        expect(botList.className).toContain('border-[var(--border-subtle)]')
        expect(botList.className).toContain('pl-1.5')
        expect(botList.className).toContain('space-y-0.5')
        expect(botList).toContainElement(screen.getByTestId('bot-row-bot-1'))

        expect(screen.getByText('API Monitor')).toBeInTheDocument()
        expect(screen.getByText('Paused Bot')).toBeInTheDocument()
        expect(screen.getByText('Alert Bot')).toBeInTheDocument()
        // Left-side status dots (active/running) are removed; non-dot pause/error icons and right-side unread dots remain
        expect(screen.queryByTestId('bot-status-running-bot-1')).not.toBeInTheDocument()
        expect(screen.queryByTestId('bot-status-active-bot-1')).not.toBeInTheDocument()
        expect(screen.getByTestId('bot-status-paused-bot-2')).toBeInTheDocument()
        expect(screen.getByTestId('bot-status-error-bot-3')).toBeInTheDocument()
        expect(screen.getByTestId('bot-unread-bot-1')).toBeInTheDocument()
        expect(screen.queryByTestId('bot-unread-bot-2')).not.toBeInTheDocument()
        expect(screen.getByTestId('bot-unread-bot-3')).toBeInTheDocument()

        // Unread dot sits in the right-most three-dots slot and swaps with the menu trigger on row hover / open menu
        const unreadSlot = screen.getByTestId('bot-unread-slot-bot-1')
        const menuTrigger = screen.getByTestId('bot-menu-trigger-bot-1')
        expect(unreadSlot.className).toContain('size-6')
        expect(unreadSlot.className).toContain('group-hover:opacity-0')
        expect(menuTrigger.className).toContain('absolute')
        expect(menuTrigger.className).toContain('right-1')
        expect(menuTrigger.className).toContain('size-6')
        expect(menuTrigger.className).toContain('group-hover:opacity-100')

        // Click row -> selects session and navigates to bot session
        fireEvent.click(screen.getByText('API Monitor'))
        expect(services.sessions.setCurrentSessionId).toHaveBeenCalledWith('bot-sess-1')
        expect(navigate).toHaveBeenCalledWith('/chat/bot-sess-1')

        // Open create modal via + button
        fireEvent.click(screen.getByTestId('bot-create-button'))
        expect(useBotStore.getState().modalOpen).toBe(true)
        expect(useBotStore.getState().editingBot).toBeNull()

        // Open portal menu for active bot-1 -> Pause visible, Trigger Now removed, and unread dot stays hidden while menu is open
        fireEvent.click(screen.getByTestId('bot-menu-trigger-bot-1'))
        const menu = screen.getByRole('menu')
        expect(menu.className).toContain('z-[70]')
        expect(screen.getByTestId('bot-unread-slot-bot-1').className).toContain('opacity-0')
        expect(screen.getByTestId('bot-menu-trigger-bot-1').className).toContain('opacity-100')
        expect(screen.queryByTestId('bot-menu-trigger-now')).not.toBeInTheDocument()
        fireEvent.click(screen.getByTestId('bot-menu-pause'))
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('bot:pause', ['bot-1'])
        })

        // Open portal menu for manually paused bot-2 -> Resume shown
        fireEvent.click(screen.getByTestId('bot-menu-trigger-bot-2'))
        expect(screen.queryByTestId('bot-menu-trigger-now')).not.toBeInTheDocument()
        fireEvent.click(screen.getByTestId('bot-menu-resume'))
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('bot:resume', ['bot-2'])
        })
        // Closing the menu without viewing bot-1 restores the unread blue dot (no forced opacity-0)
        expect(screen.getByTestId('bot-unread-slot-bot-1').className).not.toMatch(/(^|\s)opacity-0(\s|$)/)
        expect(screen.getByTestId('bot-unread-slot-bot-1').className).toContain('group-hover:opacity-0')
    })

    it('matches normal session unread visibility: hides activity unread dot while viewing the Bot unless manually marked unread', () => {
        const bots = [
            makeBot({ id: 'bot-1', sessionId: 'bot-sess-1', name: 'API Monitor', status: 'active' }),
        ]
        useBotStore.getState().setBots(bots)
        const capClient: PluginCapabilityClient = {
            has: () => true,
            invoke: vi.fn(async () => null),
            subscribe: () => () => {},
        }

        const viewingServices = makeMockServices({
            currentSessionId: 'bot-sess-1',
            sessions: [
                { id: 'bot-sess-1', title: 'API Monitor', botId: 'bot-1', unread: true, createdAt: 1, updatedAt: 1 },
            ],
        })
        const { rerender } = render(
            <HostServicesProvider services={viewingServices}>
                <BotSidebarSection capabilityClient={capClient} />
            </HostServicesProvider>,
        )
        expect(screen.queryByTestId('bot-unread-bot-1')).not.toBeInTheDocument()

        const manualUnreadServices = makeMockServices({
            currentSessionId: 'bot-sess-1',
            manuallyMarkedUnreadIds: ['bot-sess-1'],
            sessions: [
                { id: 'bot-sess-1', title: 'API Monitor', botId: 'bot-1', unread: true, createdAt: 1, updatedAt: 1 },
            ],
        })
        rerender(
            <HostServicesProvider services={manualUnreadServices}>
                <BotSidebarSection capabilityClient={capClient} />
            </HostServicesProvider>,
        )
        expect(screen.getByTestId('bot-unread-bot-1')).toBeInTheDocument()
    })

    it('renders BotFormModal with zero native select and zero project/directory fields, and submits bot:create & bot:update', async () => {
        const services = makeMockServices()
        const createdBot = makeBot({ id: 'bot-new', sessionId: 'bot-sess-new', name: 'Release Bot' })
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:create') return createdBot
            if (method === 'bot:update') return { ...createdBot, name: 'Release Bot v2' }
            return null
        })
        const capClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: () => () => {},
        }

        useBotStore.getState().openCreateModal()

        const { container } = render(
            <HostServicesProvider services={services}>
                <BotFormModal capabilityClient={capClient} />
                <BotDeleteConfirmModal capabilityClient={capClient} />
            </HostServicesProvider>,
        )

        // Dialog matches ProjectEditDialog modal styling and ARIA contract
        const dialog = screen.getByRole('dialog')
        expect(dialog).toHaveAttribute('aria-modal', 'true')
        expect(dialog).toHaveAttribute('aria-labelledby')
        expect(dialog.className).toContain('max-w-[544px]')
        expect(dialog.className).toContain('rounded-[18px]')
        expect(dialog.className).toContain('bg-[var(--bg-elevated)]')
        expect(dialog.className).toContain('p-5')

        // Zero native <select> elements anywhere in document
        expect(document.querySelectorAll('select')).toHaveLength(0)
        expect(container.querySelectorAll('select')).toHaveLength(0)
        // Zero project / directory inputs
        expect(screen.queryByLabelText(/project|directory|folder|工作目录|项目/i)).not.toBeInTheDocument()

        // Fill name & system prompt and submit create
        fireEvent.change(screen.getByTestId('bot-form-name'), { target: { value: 'Release Bot' } })
        fireEvent.change(screen.getByTestId('bot-form-prompt'), { target: { value: 'Watch release pipeline.' } })
        fireEvent.click(screen.getByTestId('bot-form-submit'))

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('bot:create', [
                expect.objectContaining({
                    name: 'Release Bot',
                    modelId: 'claude-sonnet-4-5',
                    systemPrompt: 'Watch release pipeline.',
                }),
            ])
        })

        // Edit mode calls bot:update
        act(() => {
            useBotStore.getState().openEditModal(createdBot)
        })
        await waitFor(() => {
            expect(screen.getByTestId('bot-form-name')).toHaveValue('Release Bot')
        })
        fireEvent.change(screen.getByTestId('bot-form-name'), { target: { value: 'Release Bot v2' } })
        fireEvent.click(screen.getByTestId('bot-form-submit'))

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('bot:update', [
                'bot-new',
                expect.objectContaining({
                    name: 'Release Bot v2',
                }),
            ])
        })
    })

    it('renders BotNotifyCard markdown directly, renders BotTitleBarHeader with bot name and model badge, and hides project/worktree/model controls for bot sessions', () => {
        const bot = makeBot({ id: 'bot-1', sessionId: 'bot-sess-1', name: 'API Monitor' })
        useBotStore.getState().setBots([bot])
        const services = makeMockServices()

        const { container } = render(
            <HostServicesProvider services={services}>
                <BotTitleBarHeader sessionId="bot-sess-1" sessionTitle="Stale Prompt Title" />
                <BotNotifyCard
                    part={{
                        type: 'tool_call',
                        id: 'tc-1',
                        name: 'bot_notify_user',
                        args: { message: 'Fallback arg text' },
                        details: { kind: 'bot_user_notification', message: '**Alert**: Disk usage is at 92%' },
                        status: 'done',
                    }}
                />
                <div data-testid="hidden-controls">
                    <ProjectPickerControl sessionId="bot-sess-1" />
                    <WorkLocationPickerControl sessionId="bot-sess-1" />
                    <EnvironmentPickerControl sessionId="bot-sess-1" />
                    <BranchPickerControl sessionId="bot-sess-1" />
                    <ModelSelect sessionId="bot-sess-1" />
                </div>
            </HostServicesProvider>,
        )

        expect(screen.getByTestId('bot-titlebar-header')).toBeInTheDocument()
        expect(screen.getByTestId('bot-titlebar-name')).toHaveTextContent('API Monitor')
        expect(screen.getByTestId('bot-titlebar-model-badge')).toHaveTextContent('Claude Sonnet 4.5')
        expect(screen.getByTestId('bot-titlebar-model-badge')).toHaveTextContent('Medium')
        const titlebarDot = screen.getByTestId('bot-titlebar-connection-dot')
        expect(titlebarDot).toHaveAttribute('data-status', 'connected')
        expect(titlebarDot.className).toContain('bg-[var(--accent-green')
        expect(screen.queryByTestId('bot-session-banner')).not.toBeInTheDocument()

        // BotNotifyCard renders message markdown content directly without nested card border or raw JSON keys
        const notifyCard = screen.getByTestId('bot-notify-card')
        expect(notifyCard).toHaveTextContent(/Disk usage is at 92%/)
        expect(notifyCard.className).not.toContain('border-[var(--border-subtle)]')
        expect(notifyCard.className).not.toContain('bg-[var(--bg-card)]')
        expect(container.textContent).not.toContain('bot_user_notification')

        // All project/worktree/branch/model controls render empty for bot session
        expect(screen.getByTestId('hidden-controls').textContent).toBe('')

        // Slash suggestions hide /model when hideModelCommand=true
        const suggestions = buildSlashSuggestions({
            query: '',
            skills: [],
            prompts: [],
            hideModelCommand: true,
        })
        expect(suggestions.some((s) => s.action === 'model')).toBe(false)
        expect(suggestions.some((s) => s.command === '/compact')).toBe(true)
    })

    it('shows green titlebar dot when connected, red titlebar & sidebar right-slot dots on connection failure (even when selected without unread), and restores on recovery', () => {
        const bot = makeBot({
            id: 'bot-conn',
            sessionId: 'bot-sess-conn',
            name: 'Endpoint Watcher',
            status: 'active',
            lastError: 'WebSocket connect failed: ECONNREFUSED',
        })
        useBotStore.getState().setBots([bot])
        const capClient: PluginCapabilityClient = {
            has: () => true,
            invoke: vi.fn(async () => null),
            subscribe: () => () => {},
        }
        const services = makeMockServices({
            currentSessionId: 'bot-sess-conn',
            sessions: [
                {
                    id: 'bot-sess-conn',
                    title: 'Endpoint Watcher',
                    botId: 'bot-conn',
                    unread: false,
                    createdAt: 1,
                    updatedAt: 1,
                },
            ],
        })

        render(
            <HostServicesProvider services={services}>
                <BotTitleBarHeader sessionId="bot-sess-conn" sessionTitle="Endpoint Watcher" />
                <BotSidebarSection capabilityClient={capClient} />
            </HostServicesProvider>,
        )

        // Titlebar shows red connection status dot next to model badge
        const titlebarDot = screen.getByTestId('bot-titlebar-connection-dot')
        expect(titlebarDot).toHaveAttribute('data-status', 'error')
        expect(titlebarDot.className).toContain('bg-[var(--accent-red')
        expect(titlebarDot).toHaveAttribute('title', expect.stringContaining('ECONNREFUSED'))

        // Sidebar shows red dot in the right-most unread slot even while selected and with unread=false
        const sidebarDot = screen.getByTestId('bot-unread-bot-conn')
        expect(sidebarDot).toHaveAttribute('data-status', 'connection-error')
        expect(sidebarDot.className).toContain('bg-[var(--accent-red')
        expect(sidebarDot).toHaveAttribute('title', expect.stringContaining('ECONNREFUSED'))

        // Once upstream responds and lastError clears, titlebar dot turns green and sidebar red dot disappears
        act(() => {
            useBotStore.getState().upsertBot({
                ...bot,
                lastError: null,
            })
        })

        expect(screen.getByTestId('bot-titlebar-connection-dot')).toHaveAttribute('data-status', 'connected')
        expect(screen.getByTestId('bot-titlebar-connection-dot').className).toContain('bg-[var(--accent-green')
        expect(screen.queryByTestId('bot-unread-bot-conn')).not.toBeInTheDocument()
    })

    it('completely hides BotSidebarSection when global Bot setting is disabled and restores when re-enabled', () => {
        const bots = [
            makeBot({ id: 'bot-1', sessionId: 'bot-sess-1', name: 'API Monitor', status: 'active' }),
        ]
        useBotStore.getState().setBots(bots)

        let currentSettings: Record<string, unknown> = {
            modelId: 'claude-sonnet-4-5',
            reasoningLevel: 'medium',
            speed: 'standard',
            modelSettings: { enableAll: true, models: {} },
            bot: { enabled: false, subagentRoles: [] },
        }
        const listeners = new Set<(settings: any) => void>()
        const baseServices = makeMockServices()
        const services = {
            ...baseServices,
            settings: {
                getSnapshot: () => currentSettings,
                get: async () => currentSettings,
                subscribe: (listener: (settings: any) => void) => {
                    listeners.add(listener)
                    return () => listeners.delete(listener)
                },
            },
        } as unknown as HostServices

        const { container } = render(
            <HostServicesProvider services={services}>
                <BotSidebarSection />
            </HostServicesProvider>,
        )

        expect(screen.queryByTestId('bot-sidebar-section')).toBeNull()
        expect(container.innerHTML).toBe('')

        act(() => {
            currentSettings = {
                ...currentSettings,
                bot: { enabled: true, subagentRoles: [] },
            }
            for (const listener of listeners) {
                listener(currentSettings)
            }
        })

        expect(screen.getByTestId('bot-sidebar-section')).toBeInTheDocument()
        expect(screen.getByText('API Monitor')).toBeInTheDocument()
    })
})
