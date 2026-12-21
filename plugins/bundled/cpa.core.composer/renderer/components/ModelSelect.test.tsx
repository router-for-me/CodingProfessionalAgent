import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { setDefaultHostServices } from '@cpa/plugin-ui'
import type { AppSettings, ModelCatalogEntry, ModelReasoningOption, SessionItem } from '@cpa/plugin-api'
import { rendererPluginRuntime } from '@/plugins/platform/RendererPluginRuntimeHost'
import { ModelSelect } from './ModelSelect.js'

const testModels: readonly ModelCatalogEntry[] = [
    {
        id: 'model-primary',
        label: 'Primary Model',
        supportsFast: false,
        reasoningLevels: [
            { id: 'low', requestValue: 'low', labelKey: 'composer.reasoning.low' },
            { id: 'medium', requestValue: 'medium', labelKey: 'composer.reasoning.medium' },
            { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' },
            { id: 'xhigh', requestValue: 'xhigh', labelKey: 'composer.reasoning.xhigh' },
            { id: 'max', requestValue: 'max', labelKey: 'composer.reasoning.max' },
        ],
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16_384,
    },
    {
        id: 'model-fast',
        label: 'Fast Model',
        supportsFast: true,
        reasoningLevels: [
            { id: 'low', requestValue: 'low', labelKey: 'composer.reasoning.low' },
            { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' },
        ],
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16_384,
    },
    {
        id: 'model-even-reasoning',
        label: 'Even Reasoning Model',
        supportsFast: false,
        reasoningLevels: [
            { id: 'low', requestValue: 'low', labelKey: 'composer.reasoning.low' },
            { id: 'medium', requestValue: 'medium', labelKey: 'composer.reasoning.medium' },
            { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' },
            { id: 'max', requestValue: 'max', labelKey: 'composer.reasoning.max' },
        ],
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16_384,
    },
]

let settingsState: AppSettings
let modelsState: readonly ModelCatalogEntry[]
let sessionsState: SessionItem[]
let pendingSessionContext: { projectId: string | null; branch: string | null; speed?: 'standard' | 'fast' | 'max' }
let activeRunsState: Record<string, any>
let mockServices: any
let settingsListeners: Set<() => void>
let sessionsListeners: Set<() => void>
let modelsListeners: Set<() => void>
let catalogStatus: 'idle' | 'loading' | 'ready' | 'success' | 'error'
let catalogError: string | null
let runsListeners: Set<() => void>

function notifySettings() {
    for (const l of settingsListeners) l()
}
function notifySessions() {
    for (const l of sessionsListeners) l()
}
function notifyRuns() {
    for (const l of runsListeners) l()
}

function resetState(): void {
    settingsListeners = new Set()
    sessionsListeners = new Set()
    runsListeners = new Set()
    modelsListeners = new Set()
    catalogStatus = 'ready'
    catalogError = null

    settingsState = {
        theme: 'dark',
        locale: 'zh-CN',
        modelId: '',
        reasoningLevel: 'off',
        speed: 'standard',
        compactionThresholdPercent: 80,
        fastContextCompaction: true,
        showInMenuBar: true,
        showBottomPanel: true,
        terminalPosition: 'bottom',
        cliProxyApi: { baseUrl: '', apiKey: '' },
    }
    modelsState = []
    sessionsState = []
    pendingSessionContext = { projectId: null, branch: null }
    activeRunsState = {}

    mockServices = {
        settings: {
            getSnapshot: () => settingsState,
            subscribe: (listener: () => void) => {
                settingsListeners.add(listener)
                return () => settingsListeners.delete(listener)
            },
            setModelId: vi.fn((id: string) => {
                settingsState = { ...settingsState, modelId: id }
                notifySettings()
            }),
            setReasoningLevel: vi.fn((level: string) => {
                settingsState = { ...settingsState, reasoningLevel: level }
                notifySettings()
            }),
            setSpeed: vi.fn((spd: any) => {
                settingsState = { ...settingsState, speed: spd }
                notifySettings()
            }),
        },
        models: {
            getModels: () => modelsState,
            getStatus: () => catalogStatus,
            getError: () => catalogError,
            subscribe: (listener: () => void) => {
                modelsListeners.add(listener)
                return () => modelsListeners.delete(listener)
            },
        },
        sessions: {
            getSnapshot: () => sessionsState,
            subscribe: (listener: () => void) => {
                sessionsListeners.add(listener)
                return () => sessionsListeners.delete(listener)
            },
            getActiveRun: (sessionId: string) => activeRunsState[sessionId],
            subscribeRuns: (listener: () => void) => {
                runsListeners.add(listener)
                return () => runsListeners.delete(listener)
            },
            setSessionRuntimeSettings: vi.fn(
                (
                    sessionId: string,
                    patch: { modelId?: string; reasoningEffort?: string; speed?: any },
                ) => {
                    const session = sessionsState.find((s) => s.id === sessionId)
                    if (session) {
                        if (patch.modelId !== undefined) session.modelId = patch.modelId
                        if (patch.reasoningEffort !== undefined)
                            session.reasoningEffort = patch.reasoningEffort
                        if (patch.speed !== undefined) session.speed = patch.speed
                    }
                    notifySessions()
                },
            ),
        },
        ui: {
            getPendingSessionContext: () => pendingSessionContext,
            setPendingSessionContext: vi.fn((context: typeof pendingSessionContext) => {
                pendingSessionContext = { ...pendingSessionContext, ...context }
            }),
            pushToast: vi.fn(),
        },
    }
    setDefaultHostServices(mockServices)
}

function renderModelSelect(className?: string): void {
    render(<ModelSelect className={className} />)
}

describe('ModelSelect', () => {
    beforeEach(async () => {
        await i18n.changeLanguage('en')
        resetState()
    })

    it('restores Fast from an asynchronously published catalog without another render', () => {
        catalogStatus = 'loading'
        settingsState = { ...settingsState, modelId: 'model-fast', reasoningLevel: 'high', speed: 'fast' }
        const { unmount } = render(<ModelSelect />)
        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger.querySelector('.lucide-zap')).toBeNull()
        expect(mockServices.settings.setSpeed).not.toHaveBeenCalled()
        act(() => {
            modelsState = testModels
            catalogStatus = 'success'
            modelsListeners.forEach((listener) => listener())
        })
        expect(trigger.querySelector('.lucide-zap')).toHaveClass('translate-y-px')
        expect(settingsState.speed).toBe('fast')
        unmount()
        expect(modelsListeners.size).toBe(0)
    })

    it.each(['idle', 'loading', 'error'] as const)('protects saved speed while catalog is %s and normalizes only after confirmation', (status) => {
        catalogStatus = status
        modelsState = [testModels[0]!]
        settingsState = { ...settingsState, modelId: 'model-primary', reasoningLevel: 'high', speed: 'fast' }
        sessionsState = [{ id: 'restored', title: 'Restored', pinned: false, createdAt: 1, updatedAt: 1,
            modelId: 'model-primary', reasoningEffort: 'high', speed: 'fast' }]
        render(<ModelSelect sessionId="restored" />)
        expect(mockServices.settings.setSpeed).not.toHaveBeenCalled()
        expect(mockServices.sessions.setSessionRuntimeSettings).not.toHaveBeenCalled()
        act(() => {
            catalogStatus = 'ready'
            modelsListeners.forEach((listener) => listener())
        })
        expect(settingsState.speed).toBe('fast')
        expect(sessionsState[0]?.speed).toBe('standard')
    })

    it('reacts to status-only and error-only notifications in the open menu', async () => {
        modelsState = testModels
        settingsState = { ...settingsState, modelId: 'model-primary', reasoningLevel: 'high' }
        renderModelSelect()
        await userEvent.setup().click(screen.getByRole('button', { name: 'Model' }))
        act(() => {
            catalogStatus = 'loading'
            modelsListeners.forEach((listener) => listener())
        })
        expect(screen.getByText(i18n.t('composer.modelCatalog.loading'))).toBeVisible()
        act(() => {
            catalogStatus = 'error'
            catalogError = 'Catalog offline'
            modelsListeners.forEach((listener) => listener())
        })
        expect(screen.getByText(i18n.t('composer.modelCatalog.error'))).toBeVisible()
        act(() => {
            catalogError = null
            modelsListeners.forEach((listener) => listener())
        })
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })

    it('renders no mock data and disables trigger when model catalog is empty', () => {
        renderModelSelect()

        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger).toBeDisabled()
        expect(trigger).toHaveTextContent('No models available')
        expect(screen.queryByText(/GPT 5.6/i)).not.toBeInTheDocument()
        expect(screen.queryByText(/mock/i)).not.toBeInTheDocument()
    })

    it('defaults to first model in catalog and middle reasoning level (odd: 5 levels -> high)', () => {
        modelsState = testModels
        renderModelSelect()

        expect(settingsState.modelId).toBe('model-primary')
        expect(settingsState.reasoningLevel).toBe('high')

        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger).toHaveTextContent('Primary Model')
        expect(trigger).toHaveTextContent('High')
    })

    it('defaults to upper-middle reasoning level when reasoning options count is even (4 levels -> high)', () => {
        modelsState = [testModels[2]!]
        renderModelSelect()

        expect(settingsState.modelId).toBe('model-even-reasoning')
        expect(settingsState.reasoningLevel).toBe('high')

        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger).toHaveTextContent('Even Reasoning Model')
        expect(trigger).toHaveTextContent('High')
    })

    it('defaults to upper-middle reasoning level for 2 levels (low, high -> high)', () => {
        modelsState = [testModels[1]!]
        renderModelSelect()

        expect(settingsState.modelId).toBe('model-fast')
        expect(settingsState.reasoningLevel).toBe('high')
    })

    it('shows all dynamic models in advanced menu', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))

        expect(screen.getByRole('menuitemradio', { name: /Primary Model/ })).toBeVisible()
        expect(screen.getByRole('menuitemradio', { name: /Fast Model/ })).toBeVisible()
        expect(screen.getByRole('menuitemradio', { name: /Even Reasoning Model/ })).toBeVisible()
    })

    it('hides the speed submenu for standard-only models', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        expect(screen.queryByRole('menuitem', { name: /Speed/i })).not.toBeInTheDocument()
    })

    it('shows speed options when switching to a fast-supporting model', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))
        await user.click(screen.getByRole('menuitemradio', { name: /Fast Model/ }))

        expect(settingsState.modelId).toBe('model-fast')
        expect(screen.getByRole('menuitem', { name: /Speed/i })).toBeVisible()
    })

    it('normalizes reasoning level to default middle when switching to a model that does not support current level', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        settingsState = { ...settingsState, modelId: 'model-primary', reasoningLevel: 'xhigh' }
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))
        // Switch to Fast Model which only has [low, high]
        await user.click(screen.getByRole('menuitemradio', { name: /Fast Model/ }))

        // 'xhigh' not supported on Fast Model -> defaults to upper-middle (high)
        expect(settingsState.reasoningLevel).toBe('high')
    })

    it('shows an unavailable state for models without reasoning capability', async () => {
        const user = userEvent.setup()
        const modelWithoutReasoning: readonly ModelCatalogEntry[] = [
            {
                id: 'no-reason-model',
                label: 'No Reason Model',
                supportsFast: false,
                reasoningLevels: [],
                input: ['text'],
                contextWindow: 128_000,
                maxTokens: 16_384,
            },
        ]
        modelsState = modelWithoutReasoning
        renderModelSelect()

        expect(settingsState.reasoningLevel).toBe('off')
        await user.click(screen.getByRole('button', { name: 'Model' }))
        expect(screen.queryByRole('slider', { name: 'Reasoning strength' })).not.toBeInTheDocument()
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.hover(screen.getByRole('menuitem', { name: /Reasoning strength/i }))
        const unavailableMessages = screen.getAllByText('Not supported')
        expect(unavailableMessages[unavailableMessages.length - 1]).toBeVisible()
    })

    it('opens the quick menu with a reasoning slider and advanced action', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))

        expect(screen.getByRole('slider', { name: 'Reasoning strength' })).toBeVisible()
        expect(screen.getByRole('menuitem', { name: 'Advanced' })).toBeVisible()
    })

    it('does not modify the system speed when toggled before a new session exists', async () => {
        const user = userEvent.setup()
        modelsState = [testModels[1]!]
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))

        const speedToggle = screen.getByRole('menuitemcheckbox', { name: 'Fast' })
        const zapIcon = speedToggle.querySelector('.lucide-zap')

        expect(speedToggle).toHaveAttribute('aria-checked', 'false')
        expect(zapIcon).toHaveClass('text-[var(--text-muted)]')
        expect(settingsState.speed).toBe('standard')
        mockServices.settings.setSpeed.mockClear()

        await user.click(speedToggle)
        expect(mockServices.settings.setSpeed).not.toHaveBeenCalled()
        expect(settingsState.speed).toBe('standard')
    })

    it('toggles pending speed for a new session without changing the system default', async () => {
        const user = userEvent.setup()
        modelsState = [testModels[1]!]
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        const speedToggle = screen.getByRole('menuitemcheckbox', { name: 'Fast' })
        mockServices.settings.setSpeed.mockClear()

        await user.click(speedToggle)

        expect(speedToggle).toHaveAttribute('aria-checked', 'true')
        expect(pendingSessionContext.speed).toBe('fast')
        expect(settingsState.speed).toBe('standard')
        expect(mockServices.settings.setSpeed).not.toHaveBeenCalled()

        await user.click(speedToggle)
        expect(speedToggle).toHaveAttribute('aria-checked', 'false')
        expect(pendingSessionContext.speed).toBe('standard')
        expect(settingsState.speed).toBe('standard')
    })

    it.each([
        ['standard', true, false],
        ['fast', true, true],
        ['max', true, true],
        ['fast', false, false],
    ] as const)('renders the trigger and measurement indicator for %s with support=%s', (speed, supportsFast, visible) => {
        modelsState = [{ ...testModels[1]!, supportsFast }]
        settingsState = { ...settingsState, modelId: 'model-fast', reasoningLevel: 'high', speed }
        const { container } = render(<ModelSelect disabled />)
        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(Boolean(trigger.querySelector('.lucide-zap'))).toBe(visible)
        expect(Boolean(container.querySelector('.invisible .lucide-zap'))).toBe(visible)
        if (visible) {
            expect(trigger).toHaveAccessibleDescription('Fast Model High Fast')
            expect(trigger.querySelector('.lucide-zap')?.previousElementSibling).toHaveTextContent('High')
        }
    })

    it('uses the running session speed instead of global preferences and reacts to changes', () => {
        modelsState = testModels
        settingsState = { ...settingsState, modelId: 'model-fast', speed: 'fast' }
        sessionsState = [{
            id: 'running-fast', title: 'Running', pinned: false,
            modelId: 'model-fast', reasoningEffort: 'high', speed: 'standard',
            createdAt: 1, updatedAt: 1,
        }]
        render(<ModelSelect sessionId="running-fast" isRunning />)
        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger.querySelector('.lucide-zap')).toBeNull()
        act(() => {
            sessionsState = [{ ...sessionsState[0]!, speed: 'max' }]
            notifySessions()
        })
        expect(trigger.querySelector('.lucide-zap')).toBeInTheDocument()
        act(() => {
            sessionsState = [{ ...sessionsState[0]!, speed: 'standard' }]
            notifySessions()
        })
        expect(trigger.querySelector('.lucide-zap')).toBeNull()
    })

    it('updates reasoning from the slider and writes selected option values back', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        const slider = screen.getByRole('slider', { name: 'Reasoning strength' })

        fireEvent.change(slider, { target: { value: '0' } })
        expect(settingsState.reasoningLevel).toBe('low')
        expect(slider).toHaveValue('0')

        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.hover(screen.getByRole('menuitem', { name: /Reasoning strength/i }))
        await user.click(screen.getByRole('menuitemradio', { name: 'Medium' }))
        expect(settingsState.reasoningLevel).toBe('medium')
    })

    it('forwards extra class names onto the root without forcing a 234px shell', () => {
        modelsState = testModels
        renderModelSelect('min-w-0 flex-[1_1_234px]')

        const trigger = screen.getByRole('button', { name: 'Model' })
        const modelSelect = trigger.parentElement
        expect(modelSelect).toHaveClass(
            'relative',
            'w-max',
            'min-w-0',
            'flex-[1_1_234px]',
        )
        expect(modelSelect).not.toHaveClass('w-[234px]')
    })

    it('shows the recorded runtime settings for a locked restored session', () => {
        modelsState = testModels
        settingsState = {
            ...settingsState,
            modelId: 'model-fast',
            reasoningLevel: 'high',
            speed: 'fast',
        }
        sessionsState = [
            {
                id: 'restored-session',
                title: 'Restored',
                pinned: false,
                modelId: 'model-primary',
                reasoningEffort: 'xhigh',
                speed: 'standard',
                createdAt: 1,
                updatedAt: 1,
            },
        ]

        render(<ModelSelect disabled sessionId="restored-session" />)

        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger).toBeDisabled()
        expect(trigger).toHaveTextContent('Primary Model')
        expect(trigger).toHaveTextContent('Extra high')
        expect(settingsState).toMatchObject({
            modelId: 'model-fast',
            reasoningLevel: 'high',
            speed: 'fast',
        })
    })

    it('closes on outside click or Escape and does not open when disabled', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        const { rerender } = render(<ModelSelect />)

        await user.click(screen.getByRole('button', { name: 'Model' }))
        expect(screen.getByRole('slider', { name: 'Reasoning strength' })).toBeVisible()

        fireEvent.mouseDown(document.body)
        expect(screen.queryByRole('slider', { name: 'Reasoning strength' })).not.toBeInTheDocument()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.keyboard('{Escape}')
        expect(screen.queryByRole('slider', { name: 'Reasoning strength' })).not.toBeInTheDocument()

        rerender(<ModelSelect disabled />)
        expect(screen.getByRole('button', { name: 'Model' })).toBeDisabled()
        expect(screen.queryByRole('slider', { name: 'Reasoning strength' })).not.toBeInTheDocument()
    })

    it('filters out disabled models when enableAll is false', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        settingsState = {
            ...settingsState,
            modelSettings: {
                enableAll: false,
                models: {
                    'model-fast': { enabled: false },
                },
            },
        }

        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))

        expect(screen.getByRole('menuitemradio', { name: 'Primary Model' })).toBeInTheDocument()
        expect(screen.queryByRole('menuitemradio', { name: 'Fast Model' })).not.toBeInTheDocument()
        expect(screen.getByRole('menuitemradio', { name: 'Even Reasoning Model' })).toBeInTheDocument()
    })

    it('preserves independent model selections per session when switching between sessions', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        sessionsState = [
            {
                id: 'session-1',
                title: 'Session 1',
                pinned: false,
                modelId: 'model-primary',
                reasoningEffort: 'xhigh',
                speed: 'standard',
                createdAt: 1,
                updatedAt: 1,
            },
            {
                id: 'session-2',
                title: 'Session 2',
                pinned: false,
                modelId: 'model-fast',
                reasoningEffort: 'low',
                speed: 'fast',
                createdAt: 2,
                updatedAt: 2,
            },
        ]

        // Render session-1
        const { rerender } = render(<ModelSelect sessionId="session-1" />)
        let trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger).toHaveTextContent('Primary Model')
        expect(trigger).toHaveTextContent('Extra high')

        // Switch to session-2
        rerender(<ModelSelect sessionId="session-2" />)
        trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger).toHaveTextContent('Fast Model')
        expect(trigger).toHaveTextContent('Low')

        // Change model in session-2 to Even Reasoning Model with high reasoning
        await user.click(trigger)
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))
        await user.click(screen.getByRole('menuitemradio', { name: /Even Reasoning Model/ }))

        // Session 2 state is updated
        const session2 = sessionsState.find((s) => s.id === 'session-2')
        expect(session2?.modelId).toBe('model-even-reasoning')

        // Switch back to session-1: must retain Primary Model and xhigh reasoning
        rerender(<ModelSelect sessionId="session-1" />)
        trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger).toHaveTextContent('Primary Model')
        expect(trigger).toHaveTextContent('Extra high')

        const session1 = sessionsState.find((s) => s.id === 'session-1')
        expect(session1?.modelId).toBe('model-primary')
        expect(session1?.reasoningEffort).toBe('xhigh')
    })

    it('updates session runtime settings immediately when changing reasoning slider or speed in active session', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        sessionsState = [
            {
                id: 'session-active',
                title: 'Active Session',
                pinned: false,
                modelId: 'model-fast',
                reasoningEffort: 'low',
                speed: 'standard',
                createdAt: 1,
                updatedAt: 1,
            },
        ]

        render(<ModelSelect sessionId="session-active" />)

        const trigger = screen.getByRole('button', { name: 'Model' })
        await user.click(trigger)

        // Toggle speed
        const speedToggle = screen.getByRole('menuitemcheckbox', { name: 'Fast' })
        await user.click(speedToggle)

        let updatedSession = sessionsState.find((s) => s.id === 'session-active')
        expect(updatedSession?.speed).toBe('fast')

        // Change reasoning via slider
        const slider = screen.getByRole('slider', { name: 'Reasoning strength' })
        fireEvent.change(slider, { target: { value: '1' } }) // index 1 for model-fast is 'high'

        updatedSession = sessionsState.find((s) => s.id === 'session-active')
        expect(updatedSession?.reasoningEffort).toBe('high')
    })

    it('allows opening menu and changing reasoning during active session run, but disallows switching model', async () => {
        const user = userEvent.setup()
        modelsState = testModels
        sessionsState = [
            {
                id: 'session-running-1',
                title: 'Running Session',
                pinned: false,
                modelId: 'model-primary',
                reasoningEffort: 'low',
                speed: 'standard',
                createdAt: 1,
                updatedAt: 1,
            },
        ]
        activeRunsState['session-running-1'] = {
            sessionId: 'session-running-1',
            runId: 'run-1',
            status: 'running',
            clientId: 'c1',
            updatedAt: Date.now(),
        }

        render(<ModelSelect sessionId="session-running-1" />)

        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger).not.toBeDisabled()
        await user.click(trigger)

        // Menu is opened
        expect(screen.getByRole('menu', { name: 'Model menu' })).toBeVisible()

        // Menuitem for Advanced / model change is NOT in document
        expect(screen.queryByRole('menuitem')).not.toBeInTheDocument()
        expect(screen.queryByText('Advanced')).not.toBeInTheDocument()

        // Slider is present and functional
        const slider = screen.getByRole('slider', { name: 'Reasoning strength' })
        expect(slider).toBeVisible()
        expect(slider).not.toBeDisabled()

        fireEvent.change(slider, { target: { value: '2' } }) // index 2 is 'high'
        const updatedSession = sessionsState.find((s) => s.id === 'session-running-1')
        expect(updatedSession?.reasoningEffort).toBe('high')
    })

    it('measures compact width via offscreen element and preserves width transition style when folding back on outside click', async () => {
        const user = userEvent.setup()
        modelsState = testModels

        const { container } = render(<ModelSelect />)
        const trigger = screen.getByRole('button', { name: 'Model' })

        // Find the hidden measurement element
        const hiddenMeasure = container.querySelector('[aria-hidden="true"].invisible')
        expect(hiddenMeasure).toBeInTheDocument()
        expect(hiddenMeasure).toHaveClass('pointer-events-none', 'invisible', 'absolute', '-z-50')

        // Click trigger to open
        await user.click(trigger)
        expect(trigger).toHaveStyle({ width: '234px' })
        expect(trigger).toHaveClass('transition-[width,background-color,color]')

        // Click outside to fold back
        fireEvent.mouseDown(document.body)

        // Should close and fold back without inline style corruption
        expect(screen.queryByRole('menu', { name: 'Model menu' })).not.toBeInTheDocument()
        expect(trigger).not.toHaveStyle({ width: '234px' })
        expect(trigger).toHaveClass('transition-[width,background-color,color]')
    })

    it('renders model menu inside a portal with z-[70] to prevent being covered by floating overlays', async () => {
        const user = userEvent.setup()
        modelsState = testModels

        const { container } = render(<ModelSelect />)
        const trigger = screen.getByRole('button', { name: 'Model' })

        await user.click(trigger)

        const menu = screen.getByRole('menu', { name: 'Model menu' })
        expect(menu).toBeInTheDocument()

        const portalContainer = menu.closest('[data-model-menu-portal]')
        expect(portalContainer).toBeInTheDocument()
        expect(portalContainer).toHaveClass('fixed', 'z-[70]')
        expect(portalContainer?.parentElement).toBe(document.body)
        expect(container.contains(portalContainer)).toBe(false)
    })

    it('keeps inline width unset in closed state across reasoning effort changes so trigger expands directly without ellipsis', async () => {
        modelsState = testModels
        settingsState = {
            ...settingsState,
            modelId: 'model-primary',
            reasoningLevel: 'high',
        }

        const { rerender } = render(<ModelSelect />)
        const trigger = screen.getByRole('button', { name: 'Model' })

        // When closed in steady state, inline width must not be locked to a fixed pixel value
        expect(trigger.style.width).toBe('')
        expect(trigger).toHaveTextContent('Primary Model')

        // Simulate reasoning effort changing to xhigh (e.g. via Shift+Tab)
        settingsState = {
            ...settingsState,
            reasoningLevel: 'xhigh',
        }
        await act(async () => {
            notifySettings()
        })
        rerender(<ModelSelect />)

        // Trigger text updates immediately and inline width remains unset for instant natural expansion
        expect(trigger).toHaveTextContent('Primary Model')
        expect(trigger.style.width).toBe('')
    })

    it('rotates chevron arrow upward when expanded and downward when collapsed, while transitioning width between compactWidth and menu width', async () => {
        vi.useFakeTimers()
        try {
            modelsState = testModels
            const rectSpy = vi
                .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
                .mockImplementation(
                    () =>
                        ({
                            width: 142,
                            height: 28,
                            top: 500,
                            left: 200,
                            right: 342,
                            bottom: 528,
                            x: 200,
                            y: 500,
                            toJSON: () => ({}),
                        }) as DOMRect,
                )

            render(<ModelSelect />)
            const trigger = screen.getByRole('button', { name: 'Model' })
            const chevron = trigger.querySelector('.lucide-chevron-down')

            // Closed steady state: chevron points down (no rotate-180), width unset
            expect(chevron).not.toBeNull()
            expect(chevron).not.toHaveClass('rotate-180')
            expect(trigger.style.width).toBe('')

            // Click to expand: width transitions to menu width (234px), chevron rotates upward (rotate-180)
            fireEvent.click(trigger)
            expect(trigger.style.width).toBe('234px')
            expect(chevron).toHaveClass('rotate-180')

            // Click to collapse: width immediately transitions to measured compactWidth (142px), chevron points down
            fireEvent.click(trigger)
            expect(trigger.style.width).toBe('142px')
            expect(chevron).not.toHaveClass('rotate-180')

            // After folding transition completes, inline width is cleared back to unset
            act(() => {
                vi.advanceTimersByTime(250)
            })
            expect(trigger.style.width).toBe('')

            rectSpy.mockRestore()
        } finally {
            vi.useRealTimers()
        }
    })

    it('groups Gemini 4 models into periodic table picker by default and switches model + reasoning + session runtime settings while keeping global speed intact', async () => {
        const user = userEvent.setup()
        const lmh: ModelReasoningOption[] = [
            { id: 'low', requestValue: 'low', labelKey: 'composer.reasoning.low' },
            { id: 'medium', requestValue: 'medium', labelKey: 'composer.reasoning.medium' },
            { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' },
        ]
        const geminiModels: ModelCatalogEntry[] = [
            ...testModels,
            {
                id: 'gemini-4-argon-high',
                label: 'Gemini 4 Argon',
                supportsFast: false,
                reasoningLevels: lmh,
                input: ['text'],
                contextWindow: 1_000_000,
                maxTokens: 65_536,
            },
            {
                id: 'devin/gemini-4-argon',
                label: 'Gemini 4 Argon (Devin)',
                supportsFast: false,
                reasoningLevels: lmh,
                input: ['text'],
                contextWindow: 1_000_000,
                maxTokens: 65_536,
            },
            {
                id: 'gemini-4-carbon-high',
                label: 'Gemini 4 Carbon',
                supportsFast: false,
                reasoningLevels: lmh,
                input: ['text'],
                contextWindow: 1_000_000,
                maxTokens: 65_536,
            },
        ]
        modelsState = geminiModels
        settingsState = {
            ...settingsState,
            modelId: 'model-fast',
            reasoningLevel: 'high',
            speed: 'fast',
        }
        sessionsState = [
            {
                id: 'sess-gemini',
                title: 'Gemini Session',
                pinned: false,
                createdAt: 1,
                updatedAt: 1,
                modelId: 'model-fast',
                reasoningEffort: 'high',
                speed: 'fast',
            },
        ]

        render(<ModelSelect sessionId="sess-gemini" />)

        const trigger = screen.getByRole('button', { name: 'Model' })
        await user.click(trigger)
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))

        const gemini4Group = screen.getByRole('menuitem', { name: /Gemini 4/i })
        expect(gemini4Group).toBeVisible()
        expect(screen.queryByRole('menuitemradio', { name: 'Gemini 4 Argon' })).not.toBeInTheDocument()

        await user.click(gemini4Group)

        const dialog = screen.getByRole('dialog', { name: 'Model periodic table' })
        expect(dialog).toBeVisible()
        expect(dialog.closest('[data-model-menu-portal]')).toHaveClass('fixed', 'z-[70]')
        expect(trigger).toHaveAttribute('aria-expanded', 'true')
        expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
        expect(trigger).toHaveAttribute('aria-controls', dialog.id)

        const argonBtn = dialog.querySelector('[data-periodic-element="18"]') as HTMLButtonElement
        await user.click(argonBtn)

        const inspector = within(dialog).getByTestId('gemini4-periodic-inspector')
        await user.click(within(inspector).getByRole('button', { name: /Devin/i }))
        await user.click(within(inspector).getByRole('button', { name: 'Medium' }))

        expect(settingsState.modelId).toBe('devin/gemini-4-argon')
        expect(settingsState.reasoningLevel).toBe('medium')
        expect(settingsState.speed).toBe('fast')
        expect(mockServices.sessions.setSessionRuntimeSettings).toHaveBeenCalledWith(
            'sess-gemini',
            expect.objectContaining({
                modelId: 'devin/gemini-4-argon',
                reasoningEffort: 'medium',
                speed: 'standard',
            }),
        )
        expect(screen.queryByRole('dialog', { name: 'Model periodic table' })).not.toBeInTheDocument()
    })

    it('flattens Gemini 4 models directly in Model submenu when modelSettings.gemini4PeriodicTable is false', async () => {
        const user = userEvent.setup()
        const lmh: ModelReasoningOption[] = [
            { id: 'low', requestValue: 'low', labelKey: 'composer.reasoning.low' },
            { id: 'medium', requestValue: 'medium', labelKey: 'composer.reasoning.medium' },
            { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' },
        ]
        modelsState = [
            ...testModels,
            {
                id: 'gemini-4-argon-high',
                label: 'Gemini 4 Argon',
                supportsFast: false,
                reasoningLevels: lmh,
                input: ['text'],
                contextWindow: 1_000_000,
                maxTokens: 65_536,
            },
            {
                id: 'gemini-4-carbon-high',
                label: 'Gemini 4 Carbon',
                supportsFast: false,
                reasoningLevels: lmh,
                input: ['text'],
                contextWindow: 1_000_000,
                maxTokens: 65_536,
            },
        ]
        settingsState = {
            ...settingsState,
            modelId: 'model-primary',
            reasoningLevel: 'high',
            modelSettings: {
                enableAll: true,
                models: {},
                gemini4PeriodicTable: false,
            },
        }

        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))

        expect(screen.queryByRole('menuitem', { name: /Gemini 4/i })).not.toBeInTheDocument()
        expect(screen.getByRole('menuitemradio', { name: 'Gemini 4 Argon' })).toBeVisible()
        expect(screen.getByRole('menuitemradio', { name: 'Gemini 4 Carbon' })).toBeVisible()
    })

    it('closes open periodic picker when gemini4PeriodicTable becomes false, when composer opens a picker, and disables trigger when all models are explicitly disabled', async () => {
        const user = userEvent.setup()
        modelsState = [
            {
                id: 'gemini-4-argon-high',
                label: 'Gemini 4 Argon',
                supportsFast: false,
                reasoningLevels: [{ id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' }],
                input: ['text'],
                contextWindow: 1_000_000,
                maxTokens: 65_536,
            },
        ]
        renderModelSelect()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))
        await user.click(screen.getByRole('menuitem', { name: /^Gemini 4/i }))
        expect(screen.getByRole('dialog', { name: 'Model periodic table' })).toBeInTheDocument()

        act(() => {
            rendererPluginRuntime.eventBus.emit('composer:model-picker-opened', { source: 'composer' })
        })
        expect(screen.queryByRole('dialog', { name: 'Model periodic table' })).not.toBeInTheDocument()

        await user.click(screen.getByRole('button', { name: 'Model' }))
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))
        await user.click(screen.getByRole('menuitem', { name: /^Gemini 4/i }))
        expect(screen.getByRole('dialog', { name: 'Model periodic table' })).toBeInTheDocument()

        act(() => {
            settingsState = {
                ...settingsState,
                modelSettings: { enableAll: false, models: {}, gemini4PeriodicTable: false },
            }
            notifySettings()
        })
        expect(screen.queryByRole('dialog', { name: 'Model periodic table' })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Model' })).toBeEnabled()

        act(() => {
            settingsState = {
                ...settingsState,
                modelSettings: { enableAll: false, models: { 'gemini-4-argon-high': { enabled: false } }, gemini4PeriodicTable: false },
            }
            notifySettings()
        })
        expect(screen.getByRole('button', { name: 'Model' })).toBeDisabled()
    })

    it('stops masking cleared pendingSessionContext.speed with stale local speed when shared UI state exists', async () => {
        const user = userEvent.setup()
        const uiListeners = new Set<() => void>()
        let sharedSnapshot = { pendingSessionContext: { ...pendingSessionContext } }
        const notifyUi = () => {
            sharedSnapshot = { pendingSessionContext: { ...pendingSessionContext } }
            uiListeners.forEach((listener) => listener())
        }
        setDefaultHostServices({
            ...mockServices,
            ui: {
                getSnapshot: () => sharedSnapshot,
                subscribe: (listener: () => void) => {
                    uiListeners.add(listener)
                    return () => uiListeners.delete(listener)
                },
                getPendingSessionContext: () => pendingSessionContext,
                setPendingSessionContext: vi.fn((ctx: any) => {
                    pendingSessionContext = ctx
                    notifyUi()
                }),
                pushToast: vi.fn(),
            },
        })
        modelsState = testModels
        settingsState = {
            ...settingsState,
            modelId: 'model-fast',
            reasoningLevel: 'high',
            speed: 'fast',
        }
        notifySettings()

        render(<ModelSelect sessionId={null} />)
        const trigger = screen.getByRole('button', { name: 'Model' })
        expect(trigger.querySelector('.lucide-zap')).not.toBeNull()

        // Select non-fast model in new chat -> sets pendingSessionContext.speed = 'standard'
        await user.click(trigger)
        await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
        await user.click(screen.getByRole('menuitem', { name: /Model/i }))
        await user.click(screen.getByRole('menuitemradio', { name: 'Primary Model' }))
        expect(pendingSessionContext.speed).toBe('standard')
        expect(trigger.querySelector('.lucide-zap')).toBeNull()

        // Clear pendingSessionContext WITHOUT switching away from non-fast Primary Model -> must NOT overwrite global settings.speed
        mockServices.settings.setSpeed.mockClear()
        act(() => {
            pendingSessionContext = { projectId: null, branch: null }
            notifyUi()
        })
        expect(mockServices.settings.setSpeed).not.toHaveBeenCalled()
        expect(settingsState.speed).toBe('fast')
        expect(pendingSessionContext.speed).toBe('standard')

        // Clear pendingSessionContext and switch back to Fast Model -> must show Fast again
        act(() => {
            pendingSessionContext = { projectId: null, branch: null }
            settingsState = { ...settingsState, modelId: 'model-fast' }
            notifyUi()
            notifySettings()
        })
        expect(trigger.querySelector('.lucide-zap')).not.toBeNull()
        expect(settingsState.speed).toBe('fast')
    })

    it('anchors Gemini 4 periodic table horizontally centered in the conversation window and vertically above composer-container', async () => {
        const user = userEvent.setup()
        const originalWidth = window.innerWidth
        const originalHeight = window.innerHeight
        Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true })
        Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true })

        modelsState = [
            ...testModels,
            {
                id: 'gemini-4-argon-high',
                label: 'Gemini 4 Argon',
                supportsFast: false,
                reasoningLevels: [{ id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' }],
                input: ['text'],
                contextWindow: 1_000_000,
                maxTokens: 65_536,
            },
        ]

        const origGetBCR = HTMLElement.prototype.getBoundingClientRect
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            if (this.getAttribute('data-testid') === 'workspace-content-container') {
                return { top: 40, bottom: 900, left: 260, right: 1440, width: 1180, height: 860, x: 260, y: 40, toJSON: () => ({}) } as DOMRect
            }
            if (this.getAttribute('data-element') === 'composer-container') {
                return { top: 750, bottom: 860, left: 466, right: 1234, width: 768, height: 110, x: 466, y: 750, toJSON: () => ({}) } as DOMRect
            }
            if (this.getAttribute('aria-label') === 'Model') {
                return { top: 820, bottom: 850, left: 1080, right: 1220, width: 140, height: 30, x: 1080, y: 820, toJSON: () => ({}) } as DOMRect
            }
            return origGetBCR.call(this)
        })

        try {
            render(
                <div data-testid="workspace-content-container">
                    <div data-element="composer-container">
                        <ModelSelect sessionId="sess-1" />
                    </div>
                </div>,
            )

            await user.click(screen.getByRole('button', { name: 'Model' }))
            await user.click(screen.getByRole('menuitem', { name: 'Advanced' }))
            await user.click(screen.getByRole('menuitem', { name: /Model/i }))
            await user.click(screen.getByRole('menuitem', { name: /^Gemini 4/i }))

            const dialog = screen.getByRole('dialog', { name: 'Model periodic table' })
            const portal = dialog.closest('[data-model-menu-portal]') as HTMLElement
            expect(portal.style.left).toBe('470px')
            expect(portal.style.bottom).toBe('158px')
        } finally {
            vi.restoreAllMocks()
            Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
            Object.defineProperty(window, 'innerHeight', { value: originalHeight, configurable: true })
        }
    })

    it('localizes persistent reasoning level in ModelSelect trigger and ReasoningMenu across en and zh-CN', async () => {
        const user = userEvent.setup()
        const prevLang = i18n.language
        modelsState = [
            {
                id: 'gpt-6.3-astra',
                label: 'GPT-6.3-Astra',
                supportsFast: true,
                reasoningLevels: [
                    { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' },
                    // Legacy cached shape without labelKey to verify fallback localization too
                    { id: 'persistent', requestValue: 'persistent', fallbackLabel: 'persistent' },
                ],
                input: ['text'],
                contextWindow: 272_000,
                maxTokens: 32_768,
            },
        ]
        settingsState = {
            ...settingsState,
            modelId: 'gpt-6.3-astra',
            reasoningLevel: 'persistent',
        }

        try {
            await act(async () => {
                await i18n.changeLanguage('en')
            })
            const { unmount } = render(<ModelSelect />)
            const enTrigger = screen.getByRole('button', { name: 'Model' })
            expect(enTrigger).toHaveTextContent('GPT-6.3-Astra')
            expect(enTrigger).toHaveTextContent('Persistent')
            unmount()

            await act(async () => {
                await i18n.changeLanguage('zh-CN')
            })
            render(<ModelSelect />)
            const zhTrigger = screen.getByRole('button', { name: '模型' })
            expect(zhTrigger).toHaveTextContent('GPT-6.3-Astra')
            expect(zhTrigger).toHaveTextContent('持久')

            await user.click(zhTrigger)
            await user.click(screen.getByRole('menuitem', { name: '高级' }))
            await user.click(screen.getByRole('menuitem', { name: /推理强度/ }))
            expect(screen.getByRole('menuitemradio', { name: '持久' })).toHaveAttribute(
                'aria-checked',
                'true',
            )
        } finally {
            await act(async () => {
                await i18n.changeLanguage(prevLang)
            })
        }
    })
})
