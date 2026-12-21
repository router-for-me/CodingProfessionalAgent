import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HostServicesProvider, I18nextProvider } from '@cpa/plugin-ui'
import type { HostServices, ModelCatalogEntry, ModelCatalogService, SettingsService } from '@cpa/plugin-api'
import { ModelsSection, DEFAULT_MODEL_SETTINGS } from './ModelsSection.js'

const testModels: readonly ModelCatalogEntry[] = [
    {
        id: 'test-model-pro',
        label: 'Test Model Pro',
        description: 'Pro model description',
        supportsFast: false,
        reasoningLevels: [
            { id: 'medium', requestValue: 'medium', labelKey: 'composer.reasoning.medium', fallbackLabel: 'Medium' },
        ],
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16_384,
    },
    {
        id: 'test-model-fast',
        label: 'Test Model Fast',
        description: 'Fast model description',
        supportsFast: true,
        reasoningLevels: [],
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16_384,
    },
    {
        id: 'test-model-reason',
        label: 'Test Model Reason',
        description: 'Reason model description',
        supportsFast: false,
        reasoningLevels: [
            { id: 'off', requestValue: 'off', labelKey: 'composer.reasoning.off', fallbackLabel: 'Off' },
            { id: 'low', requestValue: 'low', labelKey: 'composer.reasoning.low', fallbackLabel: 'Low' },
            { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high', fallbackLabel: 'High' },
            { id: 'ultra', requestValue: 'ultra', labelKey: 'composer.reasoning.ultra', fallbackLabel: 'Ultra' },
        ],
        input: ['text'],
        contextWindow: 128_000,
        maxTokens: 16_384,
    },
]

describe('ModelsSection', () => {
    let mockSettings: any
    let mockSettingsService: SettingsService
    let mockModelsService: ModelCatalogService
    let mockPushToast: ReturnType<typeof vi.fn>
    let currentModels: readonly ModelCatalogEntry[]
    let currentModelStatus: 'idle' | 'loading' | 'ready' | 'error'
    let currentModelError: string | null
    let listeners: Array<() => void>
    let modelListeners: Array<() => void>

    beforeEach(() => {
        listeners = []
        modelListeners = []
        currentModels = testModels
        currentModelStatus = 'ready'
        currentModelError = null
        mockPushToast = vi.fn()
        mockSettings = {
            modelSettings: {
                ...DEFAULT_MODEL_SETTINGS,
                enableAll: true,
                models: {},
            },
        }

        mockSettingsService = {
            getSnapshot: () => mockSettings,
            update: vi.fn().mockImplementation(async (partial) => {
                Object.assign(mockSettings, partial)
                listeners.forEach((l) => l())
            }),
            subscribe: vi.fn().mockImplementation((listener) => {
                listeners.push(listener)
                return () => {
                    listeners = listeners.filter((l) => l !== listener)
                }
            }),
        } as unknown as SettingsService

        mockModelsService = {
            getModels: () => currentModels,
            getStatus: () => currentModelStatus,
            getError: () => currentModelError,
            subscribe: vi.fn().mockImplementation((listener) => {
                modelListeners.push(listener)
                return () => {
                    modelListeners = modelListeners.filter((l) => l !== listener)
                }
            }),
            refresh: vi.fn().mockResolvedValue(undefined),
        } as unknown as ModelCatalogService
    })

    function renderWithServices(ui: React.ReactElement) {
        const services = {
            settings: mockSettingsService,
            models: mockModelsService,
            modelCatalog: mockModelsService,
            ui: {
                pushToast: mockPushToast,
            },
        } as unknown as HostServices

        return render(
            <HostServicesProvider services={services}>
                {ui}
            </HostServicesProvider>,
        )
    }

    it('renders section title and master switch', () => {
        renderWithServices(<ModelsSection />)

        expect(screen.getByRole('heading', { level: 1, name: /Models/i })).toBeInTheDocument()
        const masterSwitch = screen.getByRole('switch', {
            name: /Enable all models/i,
        })
        expect(masterSwitch).toBeInTheDocument()
        expect(masterSwitch).toHaveAttribute('aria-checked', 'true')
    })

    it('hides model list when master switch is enabled', () => {
        renderWithServices(<ModelsSection />)

        expect(screen.queryByText(/Model List/i)).not.toBeInTheDocument()
        expect(screen.queryByText('Test Model Pro')).not.toBeInTheDocument()
    })

    it('shows full model list with name, id, description, reasoning buttons, and toggle switch when master switch is disabled', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        expect(screen.getByText(/Model List/i)).toBeInTheDocument()
        // Model name and ID
        expect(screen.getByText('Test Model Pro')).toBeInTheDocument()
        expect(screen.getByText('test-model-pro')).toBeInTheDocument()
        expect(screen.getByText('Test Model Fast')).toBeInTheDocument()
        expect(screen.getByText('test-model-fast')).toBeInTheDocument()
        expect(screen.getByText('Test Model Reason')).toBeInTheDocument()
        expect(screen.getByText('test-model-reason')).toBeInTheDocument()

        // Descriptions
        expect(screen.getByText('Pro model description')).toBeInTheDocument()

        // Model enable toggle switches
        const proToggle = screen.getByRole('switch', { name: /Test Model Pro/i })
        expect(proToggle).toBeInTheDocument()
        expect(proToggle).toHaveAttribute('aria-checked', 'true')
    })

    it('toggles master switch to show and hide model list', () => {
        renderWithServices(<ModelsSection />)

        const masterSwitch = screen.getByRole('switch', {
            name: /Enable all models/i,
        })
        expect(masterSwitch).toHaveAttribute('aria-checked', 'true')

        fireEvent.click(masterSwitch)

        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({ enableAll: false }),
            }),
        )
    })

    it('toggles model enabled state when clicking model switch', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        const proToggle = screen.getByRole('switch', { name: /Test Model Pro/i })
        expect(proToggle).toHaveAttribute('aria-checked', 'true')

        fireEvent.click(proToggle)

        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({
                    models: expect.objectContaining({
                        'test-model-pro': expect.objectContaining({ enabled: false }),
                    }),
                }),
            }),
        )
    })

    it('hides ultra reasoning levels while showing every other catalog level', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        expect(screen.getByRole('checkbox', { name: /Off/i })).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: /Low/i })).toBeInTheDocument()
        expect(screen.getByRole('checkbox', { name: /High/i })).toBeInTheDocument()
        expect(screen.queryByRole('checkbox', { name: /^Ultra$/i })).not.toBeInTheDocument()
        expect(screen.queryByText('Ultra')).not.toBeInTheDocument()
    })

    it('toggles reasoning level when clicking reasoning checkbox button', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        const lowButtons = screen.getAllByRole('checkbox', { name: /Low/i })
        expect(lowButtons[0]).toBeInTheDocument()

        fireEvent.click(lowButtons[0]!)

        expect(mockSettingsService.update).toHaveBeenCalled()
    })

    it('disables reasoning buttons when model is toggled off', () => {
        mockSettings.modelSettings.enableAll = false
        mockSettings.modelSettings.models = {
            'test-model-reason': { enabled: false },
        }

        renderWithServices(<ModelsSection />)

        const lowButtons = screen.getAllByRole('checkbox', { name: /Low/i })
        expect(lowButtons[0]).toBeDisabled()
    })

    it('reorders models when dragging and dropping a model row', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        const rowFast = screen.getByTestId('model-row-test-model-fast')
        const rowPro = screen.getByTestId('model-row-test-model-pro')

        const mockDataTransfer = {
            setData: () => undefined,
            getData: () => 'test-model-fast',
            effectAllowed: 'none',
            dropEffect: 'none',
        }

        fireEvent.dragStart(rowFast, { dataTransfer: mockDataTransfer })
        fireEvent.dragOver(rowPro, { dataTransfer: mockDataTransfer })
        fireEvent.drop(rowPro, { dataTransfer: mockDataTransfer })
        fireEvent.dragEnd(rowFast)

        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({
                    modelOrder: ['test-model-fast', 'test-model-pro', 'test-model-reason'],
                }),
            }),
        )
    })

    it('renders default model cache warming TTL input and updates on change', () => {
        renderWithServices(<ModelsSection />)

        const defaultTtlInput = screen.getByLabelText(/Default Model Cache Warming TTL/i)
        expect(defaultTtlInput).toBeInTheDocument()
        expect(defaultTtlInput).toHaveValue(300)
        expect(defaultTtlInput.parentElement).toHaveTextContent('s')
        expect(defaultTtlInput.className).toContain('[appearance:textfield]')
        expect(defaultTtlInput.className).toContain('[&::-webkit-inner-spin-button]:appearance-none')

        fireEvent.change(defaultTtlInput, { target: { value: '450' } })

        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({
                    defaultTtl: 450,
                }),
            }),
        )
    })

    it('renders model warming section with warming mode, and hides max warming duration when not idle', () => {
        renderWithServices(<ModelsSection />)

        expect(screen.getByText(/Model Warming \(Cache Warming\)/i)).toBeInTheDocument()
        expect(screen.getByLabelText(/Warming Mode/i)).toBeInTheDocument()
        expect(screen.queryByLabelText(/Max Warming Duration/i)).not.toBeInTheDocument()
    })

    it('shows max warming duration when warming mode is idle', () => {
        mockSettings.modelSettings.cacheWarming = {
            mode: 'idle',
            maxWarmingTime: 3600,
        }
        renderWithServices(<ModelsSection />)

        expect(screen.getByLabelText(/Max Warming Duration/i)).toBeInTheDocument()
    })

    it('shows custom max warming duration input with spin buttons hidden when custom value is set', () => {
        mockSettings.modelSettings.cacheWarming = {
            mode: 'idle',
            maxWarmingTime: 5000,
        }
        renderWithServices(<ModelsSection />)

        const customInput = screen.getByLabelText(/Custom Seconds/i)
        expect(customInput).toBeInTheDocument()
        expect(customInput).toHaveValue(5000)
        expect(customInput.className).toContain('[appearance:textfield]')
        expect(customInput.className).toContain('[&::-webkit-inner-spin-button]:appearance-none')
    })

    it('hides max warming duration when warming mode is streaming', () => {
        mockSettings.modelSettings.cacheWarming = {
            mode: 'streaming',
            maxWarmingTime: 3600,
        }
        renderWithServices(<ModelsSection />)

        expect(screen.queryByLabelText(/Max Warming Duration/i)).not.toBeInTheDocument()
    })

    it('shows max warming duration after switching mode to idle and preserves duration', () => {
        const { rerender } = renderWithServices(<ModelsSection />)

        expect(screen.queryByLabelText(/Max Warming Duration/i)).not.toBeInTheDocument()

        // Switch to idle
        mockSettings.modelSettings.cacheWarming = {
            mode: 'idle',
            maxWarmingTime: 1800,
        }
        rerender(
            <HostServicesProvider services={{ settings: mockSettingsService, models: mockModelsService, modelCatalog: mockModelsService } as any}>
                <ModelsSection />
            </HostServicesProvider>,
        )

        expect(screen.getByLabelText(/Max Warming Duration/i)).toBeInTheDocument()

        // Switch back to streaming
        mockSettings.modelSettings.cacheWarming = {
            mode: 'streaming',
            maxWarmingTime: 1800,
        }
        rerender(
            <HostServicesProvider services={{ settings: mockSettingsService, models: mockModelsService, modelCatalog: mockModelsService } as any}>
                <ModelsSection />
            </HostServicesProvider>,
        )

        expect(screen.queryByLabelText(/Max Warming Duration/i)).not.toBeInTheDocument()
        expect(mockSettings.modelSettings.cacheWarming.maxWarmingTime).toBe(1800)
    })

    it('updates warming mode when selecting streaming or idle', () => {
        renderWithServices(<ModelsSection />)

        const warmingModeSelect = screen.getByLabelText(/Warming Mode/i)
        fireEvent.click(warmingModeSelect)

        const streamingOption = screen.getByRole('option', { name: /Active Streaming/i })
        fireEvent.click(streamingOption)

        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({
                    cacheWarming: expect.objectContaining({
                        mode: 'streaming',
                    }),
                }),
            }),
        )
    })

    it('renders per-model TTL input in model list and updates on change when master switch is disabled', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        const modelTtlInputs = screen.getAllByLabelText(/Cache TTL/i)
        expect(modelTtlInputs.length).toBeGreaterThan(0)
        expect(modelTtlInputs[0]).toBeInTheDocument()
        expect(modelTtlInputs[0]!.className).toContain('[appearance:textfield]')
        expect(modelTtlInputs[0]!.className).toContain('[&::-webkit-inner-spin-button]:appearance-none')
        expect(modelTtlInputs[0]!.parentElement).toHaveTextContent('Cache TTL:')
        expect(modelTtlInputs[0]!.parentElement).toHaveTextContent('s')
        expect(modelTtlInputs[0]!.parentElement?.textContent).not.toContain('(s)')

        fireEvent.change(modelTtlInputs[0]!, { target: { value: '250' } })

        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({
                    models: expect.objectContaining({
                        'test-model-pro': expect.objectContaining({
                            ttl: 250,
                        }),
                    }),
                }),
            }),
        )
    })

    it('ensures TTL input height matches reasoning level button height exactly', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        const ttlInput = screen.getAllByLabelText(/Cache TTL/i)[0]!
        const reasoningButton = screen.getAllByRole('checkbox', { name: /Medium/i })[0]!

        expect(ttlInput.className).toContain('h-[26px]')
        expect(reasoningButton.className).toContain('h-[26px]')
    })

    it('renders reasoning levels, TTL, and context inputs on separate rows', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        const ttlInput = screen.getAllByLabelText(/Cache TTL/i)[0]!
        const reasoningButton = screen.getAllByRole('checkbox', { name: /Medium/i })[0]!
        const contextInput = screen.getAllByLabelText(/Max Context/i)[0]!

        // Reasoning, TTL, and Context inputs must be in distinct row containers
        const reasoningRowContainer = reasoningButton.parentElement!
        const ttlRowContainer = ttlInput.parentElement!
        const contextRowContainer = contextInput.parentElement!

        expect(reasoningRowContainer).not.toBe(ttlRowContainer)
        expect(ttlRowContainer).not.toBe(contextRowContainer)
        expect(reasoningRowContainer).not.toBe(contextRowContainer)

        expect(reasoningRowContainer.contains(ttlInput)).toBe(false)
        expect(reasoningRowContainer.contains(contextInput)).toBe(false)
        expect(ttlRowContainer.contains(reasoningButton)).toBe(false)
        expect(ttlRowContainer.contains(contextInput)).toBe(false)
        expect(contextRowContainer.contains(ttlInput)).toBe(false)
        expect(contextRowContainer.contains(reasoningButton)).toBe(false)
    })

    it('renders per-model max context window input with default placeholder and allows manual override', () => {
        mockSettings.modelSettings.enableAll = false

        renderWithServices(<ModelsSection />)

        const contextInputs = screen.getAllByLabelText(/Max Context/i)
        expect(contextInputs.length).toBeGreaterThan(0)
        const proContextInput = contextInputs[0]!
        expect(proContextInput).toBeInTheDocument()
        expect(proContextInput).toHaveAttribute('placeholder', '128000')
        expect(proContextInput).toHaveValue(null)
        expect(proContextInput.className).toContain('h-[26px]')
        expect(proContextInput.className).toContain('[appearance:textfield]')
        expect(proContextInput.className).toContain('[&::-webkit-inner-spin-button]:appearance-none')

        // Manual override
        fireEvent.change(proContextInput, { target: { value: '256000' } })

        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({
                    models: expect.objectContaining({
                        'test-model-pro': expect.objectContaining({
                            contextWindow: 256000,
                        }),
                    }),
                }),
            }),
        )
    })

    it('clears manual override to restore default when context input is emptied', () => {
        mockSettings.modelSettings.enableAll = false
        mockSettings.modelSettings.models = {
            'test-model-pro': { contextWindow: 256000 },
        }

        renderWithServices(<ModelsSection />)

        const proContextInput = screen.getAllByLabelText(/Max Context/i)[0]!
        expect(proContextInput).toHaveValue(256000)

        fireEvent.change(proContextInput, { target: { value: '' } })

        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({
                    models: expect.objectContaining({
                        'test-model-pro': expect.objectContaining({
                            contextWindow: undefined,
                        }),
                    }),
                }),
            }),
        )
    })

    it('disables max context input when model is toggled off', () => {
        mockSettings.modelSettings.enableAll = false
        mockSettings.modelSettings.models = {
            'test-model-pro': { enabled: false },
        }

        renderWithServices(<ModelsSection />)

        const contextInputs = screen.getAllByLabelText(/Max Context/i)
        expect(contextInputs[0]).toBeDisabled()
    })

    it('renders Gemini 4 periodic table switch enabled by default and toggles gemini4PeriodicTable setting', () => {
        renderWithServices(<ModelsSection />)

        const periodicSwitch = screen.getByRole('switch', {
            name: /Gemini 4 periodic table selector/i,
        })
        expect(periodicSwitch).toBeInTheDocument()
        expect(periodicSwitch).toHaveAttribute('aria-checked', 'true')

        fireEvent.click(periodicSwitch)
        expect(mockSettingsService.update).toHaveBeenCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({ gemini4PeriodicTable: false }),
            }),
        )

        // Re-render with explicit false persisted to verify toggling back on
        mockSettings = { modelSettings: { ...mockSettings.modelSettings, gemini4PeriodicTable: false } }
        renderWithServices(<ModelsSection />)
        const switches = screen.getAllByRole('switch', {
            name: /Gemini 4 periodic table selector/i,
        })
        const disabledSwitch = switches[switches.length - 1]!
        expect(disabledSwitch).toHaveAttribute('aria-checked', 'false')

        fireEvent.click(disabledSwitch)
        expect(mockSettingsService.update).toHaveBeenLastCalledWith(
            expect.objectContaining({
                modelSettings: expect.objectContaining({ gemini4PeriodicTable: true }),
            }),
        )
    })

    it('renders search input and refresh models button side-by-side and refreshes global model catalog on click', async () => {
        mockSettings.modelSettings.enableAll = false

        let resolveRefresh!: () => void
        const refreshedModel: ModelCatalogEntry = {
            id: 'test-model-latest',
            label: 'Test Model Latest',
            description: 'Freshly loaded from CLIProxyAPI',
            supportsFast: true,
            reasoningLevels: [],
            input: ['text'],
            contextWindow: 200_000,
            maxTokens: 32_768,
        }

        ;(mockModelsService.refresh as ReturnType<typeof vi.fn>).mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    currentModelStatus = 'loading'
                    modelListeners.forEach((l) => l())
                    resolveRefresh = () => {
                        currentModels = [...testModels, refreshedModel]
                        currentModelStatus = 'ready'
                        currentModelError = null
                        modelListeners.forEach((l) => l())
                        resolve()
                    }
                }),
        )

        renderWithServices(<ModelsSection />)

        const searchInput = screen.getByRole('searchbox', { name: /Search models/i })
        const refreshButton = screen.getByRole('button', { name: /Refresh models/i })
        expect(searchInput).toBeInTheDocument()
        expect(refreshButton).toBeInTheDocument()
        expect(searchInput.closest('div')).toBe(refreshButton.parentElement)
        expect(refreshButton).not.toBeDisabled()

        fireEvent.click(refreshButton)

        expect(mockModelsService.refresh).toHaveBeenCalledTimes(1)
        expect(refreshButton).toBeDisabled()
        expect(refreshButton).toHaveAttribute('aria-busy', 'true')
        expect(refreshButton).toHaveTextContent(/Refreshing/i)

        await act(async () => {
            resolveRefresh()
        })

        await waitFor(() => {
            expect(refreshButton).not.toBeDisabled()
        })
        expect(refreshButton).toHaveAttribute('aria-busy', 'false')
        expect(screen.getByText('Test Model Latest')).toBeInTheDocument()
        expect(mockPushToast).toHaveBeenCalledWith('Model list refreshed', 'success')
    })

    it('shows error toast and restores refresh button when model refresh fails', async () => {
        mockSettings.modelSettings.enableAll = false

        ;(mockModelsService.refresh as ReturnType<typeof vi.fn>).mockImplementation(async () => {
            currentModelStatus = 'error'
            currentModelError = 'Model catalog request failed with status 502'
            modelListeners.forEach((l) => l())
        })

        renderWithServices(<ModelsSection />)

        const refreshButton = screen.getByRole('button', { name: /Refresh models/i })
        fireEvent.click(refreshButton)

        await waitFor(() => {
            expect(mockPushToast).toHaveBeenCalledWith(
                'Failed to refresh model list: Model catalog request failed with status 502',
                'error',
            )
        })
        expect(refreshButton).not.toBeDisabled()
    })

    it('shows error toast and restores refresh button when refresh throws an error', async () => {
        mockSettings.modelSettings.enableAll = false

        ;(mockModelsService.refresh as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
            new Error('Network timeout'),
        )

        renderWithServices(<ModelsSection />)

        const refreshButton = screen.getByRole('button', { name: /Refresh models/i })
        fireEvent.click(refreshButton)

        await waitFor(() => {
            expect(mockPushToast).toHaveBeenCalledWith(
                'Failed to refresh model list: Network timeout',
                'error',
            )
        })
        expect(refreshButton).not.toBeDisabled()
    })

    it('localizes persistent reasoning effort in the model list across English and Simplified Chinese (including legacy cached entries without labelKey)', async () => {
        mockSettings.modelSettings.enableAll = false
        currentModels = [
            {
                id: 'gpt-6.3-astra',
                label: 'GPT-6.3-Astra',
                supportsFast: true,
                reasoningLevels: [
                    { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high', fallbackLabel: 'High' },
                    // Simulate legacy cached_models.json entry without labelKey
                    { id: 'persistent', requestValue: 'persistent', fallbackLabel: 'persistent' },
                ],
                input: ['text', 'image'],
                contextWindow: 272_000,
                maxTokens: 32_768,
            },
        ]

        const { default: appI18n } = await import('@/i18n')
        const localI18n = appI18n.cloneInstance({ lng: 'en' })
        try {
            await appI18n.changeLanguage('en')
            await localI18n.changeLanguage('en')

            const { unmount } = renderWithServices(
                <I18nextProvider i18n={localI18n}>
                    <ModelsSection />
                </I18nextProvider>,
            )
            expect(screen.getByRole('checkbox', { name: 'Persistent' })).toBeInTheDocument()
            unmount()

            await act(async () => {
                await localI18n.changeLanguage('zh-CN')
            })
            renderWithServices(
                <I18nextProvider i18n={localI18n}>
                    <ModelsSection />
                </I18nextProvider>,
            )
            expect(screen.getByRole('checkbox', { name: '持久' })).toBeInTheDocument()
        } finally {
            await appI18n.changeLanguage('en')
        }
    })
})
