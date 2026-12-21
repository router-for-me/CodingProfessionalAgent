import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { HostServicesProvider, I18nextProvider } from '@cpa/plugin-ui'
import {
    BOT_PRESET_ROLE_ARCHITECT_ID,
    BOT_PRESET_ROLE_CODE_ID,
    BOT_PRESET_ROLE_DEBUG_ID,
    BOT_PRESET_ROLE_EXPLORE_ID,
    BOT_PRESET_ROLE_REVIEW_ID,
    BOT_PRESET_SUBAGENT_ROLE_IDS,
    normalizeBotSettings,
    type BotSettings,
    type HostServices,
    type PluginCapabilityClient,
    type PluginContext,
    type SettingsSectionContribution,
} from '@cpa/plugin-api'
import { BotSettingsSection } from './BotSettingsSection.js'
import { botRendererEntry } from '../index.js'

const CATALOG_MODELS = [
    {
        id: 'claude-sonnet-4-6',
        label: 'Claude Sonnet 4.6',
        input: ['text'],
        reasoningLevels: [
            { id: 'low', requestValue: 'low', fallbackLabel: 'Low' },
            { id: 'high', requestValue: 'high', fallbackLabel: 'High' },
        ],
    },
    {
        id: 'gpt-6.2-sol',
        label: 'GPT 6.2 Sol',
        input: ['text'],
        reasoningLevels: [
            { id: 'medium', requestValue: 'medium', fallbackLabel: 'Medium' },
            { id: 'xhigh', requestValue: 'xhigh', fallbackLabel: 'Extra High' },
        ],
    },
]

function makeServices(initialBot?: Partial<BotSettings>) {
    let botState: BotSettings = normalizeBotSettings(initialBot)
    const listeners = new Set<(settings: any) => void>()
    const setBotSettings = vi.fn((partial: Partial<BotSettings>) => {
        botState = normalizeBotSettings({ ...botState, ...partial })
        for (const listener of listeners) {
            listener({ bot: botState })
        }
    })

    const services = {
        settings: {
            getSnapshot: () => ({ bot: botState }),
            subscribe: (listener: (settings: any) => void) => {
                listeners.add(listener)
                return () => listeners.delete(listener)
            },
            setBotSettings,
        },
        models: {
            getModels: () => CATALOG_MODELS,
            subscribe: () => () => {},
        },
    } as unknown as HostServices

    const emitSettingsEvent = (settingsPayload: any) => {
        for (const listener of listeners) {
            listener(settingsPayload)
        }
    }

    return { services, setBotSettings, getBotState: () => botState, emitSettingsEvent }
}

describe('BotSettingsSection', () => {
    it('renders all 5 built-in presets (探索/调试/架构/审查/编码) with protected badges and no delete buttons', () => {
        const { services } = makeServices()
        render(
            <HostServicesProvider services={services}>
                <BotSettingsSection />
            </HostServicesProvider>,
        )

        expect(screen.getByTestId('bot-settings-section')).toBeTruthy()
        for (const presetId of BOT_PRESET_SUBAGENT_ROLE_IDS) {
            expect(screen.getByTestId(`bot-role-card-${presetId}`)).toBeTruthy()
            expect(screen.getByTestId(`bot-role-preset-badge-${presetId}`)).toBeTruthy()
            expect(screen.queryByTestId(`bot-role-delete-${presetId}`)).toBeNull()
        }

        const nameInputs = screen
            .getAllByLabelText('角色名称')
            .map((el) => (el as HTMLInputElement).value)
        expect(nameInputs).toEqual(['探索', '调试', '架构', '审查', '编码'])

        const debugCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_DEBUG_ID}`)
        const debugNameInput = debugCard.querySelector('input[type="text"]') as HTMLInputElement
        const debugPromptBox = debugCard.querySelector('textarea') as HTMLTextAreaElement
        expect(debugPromptBox.rows).toBe(4)
        expect(debugPromptBox.className).toContain('text-sm')
        expect(debugPromptBox.className).toContain('font-[inherit]')
        expect(debugPromptBox.className).toContain('min-h-[104px]')
        expect(debugPromptBox.className).toContain('resize-y')
        expect(debugPromptBox.className).not.toContain('text-xs')
        expect(debugPromptBox.className).not.toContain('resize-none')
        expect(debugNameInput.className).toContain('text-sm')
    })

    it('allows customizing preset model, reasoning effort, and prompt while preserving preset protection', () => {
        const { services, setBotSettings, getBotState } = makeServices()
        render(
            <HostServicesProvider services={services}>
                <BotSettingsSection />
            </HostServicesProvider>,
        )

        const codeCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_CODE_ID}`)
        const promptBox = codeCard.querySelector('textarea') as HTMLTextAreaElement
        fireEvent.change(promptBox, { target: { value: '专注后端服务编码实现与单测' } })

        expect(setBotSettings).toHaveBeenCalled()
        const updatedCode = getBotState().subagentRoles.find(
            (r) => r.id === BOT_PRESET_ROLE_CODE_ID,
        )
        expect(updatedCode?.description).toBe('专注后端服务编码实现与单测')
        expect(updatedCode?.preset).toBe(true)

        // Open model combobox on the Code preset card and pick GPT 6.2 Sol
        const modelCombobox = codeCard.querySelectorAll('[role="combobox"]')[0] as HTMLElement
        fireEvent.click(modelCombobox)
        const gptOption = screen.getByText('GPT 6.2 Sol')
        fireEvent.click(gptOption)

        const afterModel = getBotState().subagentRoles.find(
            (r) => r.id === BOT_PRESET_ROLE_CODE_ID,
        )
        expect(afterModel?.modelId).toBe('gpt-6.2-sol')
        expect(afterModel?.reasoningEffort).toBe('default')

        // Select xhigh reasoning effort on GPT 6.2 Sol
        const reasoningCombobox = codeCard.querySelectorAll('[role="combobox"]')[1] as HTMLElement
        fireEvent.click(reasoningCombobox)
        fireEvent.click(screen.getByText('Extra High'))
        expect(
            getBotState().subagentRoles.find((r) => r.id === BOT_PRESET_ROLE_CODE_ID)
                ?.reasoningEffort,
        ).toBe('xhigh')

        // Switch model to Claude Sonnet 4.6 (which does not support xhigh) -> resets reasoning to default
        fireEvent.click(codeCard.querySelectorAll('[role="combobox"]')[0] as HTMLElement)
        fireEvent.click(screen.getByText('Claude Sonnet 4.6'))
        const afterSwitch = getBotState().subagentRoles.find(
            (r) => r.id === BOT_PRESET_ROLE_CODE_ID,
        )
        expect(afterSwitch?.modelId).toBe('claude-sonnet-4-6')
        expect(afterSwitch?.reasoningEffort).toBe('default')
    })

    it('supports adding, editing, and deleting custom roles while keeping the 5 built-in presets intact', () => {
        const { services, getBotState } = makeServices()
        render(
            <HostServicesProvider services={services}>
                <BotSettingsSection />
            </HostServicesProvider>,
        )

        fireEvent.click(screen.getByTestId('bot-add-role-button'))
        expect(getBotState().subagentRoles).toHaveLength(6)

        const customRole = getBotState().subagentRoles[5]!
        expect(customRole.preset).toBeUndefined()
        const customCard = screen.getByTestId(`bot-role-card-${customRole.id}`)
        const customNameInput = customCard.querySelector('input[type="text"]') as HTMLInputElement
        fireEvent.change(customNameInput, { target: { value: '安全审计' } })
        expect(getBotState().subagentRoles[5]?.name).toBe('安全审计')

        // Custom role exposes a delete button and can be removed
        const deleteBtn = screen.getByTestId(`bot-role-delete-${customRole.id}`)
        fireEvent.click(deleteBtn)

        expect(getBotState().subagentRoles).toHaveLength(5)
        expect(getBotState().subagentRoles.map((r) => r.id)).toEqual([
            BOT_PRESET_ROLE_EXPLORE_ID,
            BOT_PRESET_ROLE_DEBUG_ID,
            BOT_PRESET_ROLE_ARCHITECT_ID,
            BOT_PRESET_ROLE_REVIEW_ID,
            BOT_PRESET_ROLE_CODE_ID,
        ])
    })

    it('hydrates remote authoritative settings from bot:getSettings when capabilityClient is provided', async () => {
        const { services } = makeServices()
        const remoteBotSettings = normalizeBotSettings({
            subagentRoles: [
                {
                    id: BOT_PRESET_ROLE_EXPLORE_ID,
                    name: '探索',
                    description: '远端同步后的探索提示词',
                    modelId: 'claude-sonnet-4-6',
                    reasoningEffort: 'low',
                },
            ],
        })
        const capabilityClient: PluginCapabilityClient = {
            has: () => true,
            invoke: vi.fn(async (method: string) => {
                if (method === 'bot:getSettings') return remoteBotSettings
                return null
            }),
            subscribe: vi.fn(() => () => {}),
        }

        render(
            <HostServicesProvider services={services}>
                <BotSettingsSection capabilityClient={capabilityClient} />
            </HostServicesProvider>,
        )

        await waitFor(() => {
            const exploreCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_EXPLORE_ID}`)
            expect((exploreCard.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
                '远端同步后的探索提示词',
            )
        })
    })

    it('registers the bot settings contribution in cpa.core.bot renderer entry', async () => {
        const registeredSettings: SettingsSectionContribution[] = []
        const ctx = {
            pluginId: 'cpa.core.bot',
            generation: 1,
            runtime: 'renderer',
            capabilities: new Set(['bot.read', 'settings.read', 'settings.write']),
            register: (reg: any) => {
                if (reg.kind === 'settings') {
                    registeredSettings.push(reg.value)
                }
                return { dispose() {} }
            },
        } as unknown as PluginContext

        await botRendererEntry.activate(ctx)
        expect(registeredSettings).toHaveLength(1)
        expect(registeredSettings[0]).toMatchObject({
            id: 'bot',
            groupId: 'code',
            labelKey: 'settings.nav.bot',
        })
        expect(registeredSettings[0]?.items?.some((item) => item.id === 'botEnabled')).toBe(true)
        expect(registeredSettings[0]?.items?.some((item) => item.id === 'botSubagentRoles')).toBe(
            true,
        )
    })

    it('rejects stale delayed bot:getSettings responses after user starts editing and persists via bot:saveSettings', async () => {
        const { services, emitSettingsEvent, getBotState } = makeServices()
        let resolveGet!: (val: unknown) => void
        const invoke = vi.fn((method: string, args: unknown[]) => {
            if (method === 'bot:getSettings') {
                return new Promise((resolve) => {
                    resolveGet = resolve
                })
            }
            if (method === 'bot:saveSettings') {
                const payload = (args?.[0] as any) ?? {}
                if (payload.op === 'upsert-role') {
                    return Promise.resolve(
                        normalizeBotSettings({
                            revision: 3,
                            subagentRoles: [
                                {
                                    id: payload.roleId,
                                    name: '编码',
                                    description: payload.patch?.description ?? '',
                                    modelId: payload.patch?.modelId ?? '',
                                    reasoningEffort: payload.patch?.reasoningEffort ?? 'default',
                                    customizedDescription: payload.patch?.customizedDescription,
                                },
                            ],
                        }),
                    )
                }
                return Promise.resolve(
                    normalizeBotSettings({
                        ...payload,
                        revision: 3,
                    }),
                )
            }
            return Promise.resolve(null)
        })
        const capabilityClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: vi.fn(() => () => {}),
        }

        render(
            <HostServicesProvider services={services}>
                <BotSettingsSection capabilityClient={capabilityClient} />
            </HostServicesProvider>,
        )

        // User edits BEFORE the delayed initial bot:getSettings resolves
        const codeCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_CODE_ID}`)
        const promptBox = codeCard.querySelector('textarea') as HTMLTextAreaElement
        fireEvent.change(promptBox, { target: { value: '用户刚输入的新编码提示词' } })

        // Delayed stale bot:getSettings now resolves with old prompt
        await act(async () => {
            resolveGet(
                normalizeBotSettings({
                    revision: 1,
                    subagentRoles: [
                        {
                            id: BOT_PRESET_ROLE_CODE_ID,
                            name: '编码',
                            description: '过期的远端旧提示词',
                            modelId: '',
                            reasoningEffort: 'default',
                        },
                    ],
                }),
            )
            await Promise.resolve()
        })

        // User's edit must stay intact and authoritative bot:saveSettings must commit revision=3
        await waitFor(() => {
            expect(promptBox.value).toBe('用户刚输入的新编码提示词')
            expect(getBotState().revision).toBe(3)
        })
        expect(invoke).toHaveBeenCalledWith('bot:saveSettings', [
            expect.objectContaining({
                op: 'upsert-role',
                roleId: BOT_PRESET_ROLE_CODE_ID,
                patch: expect.objectContaining({
                    description: '用户刚输入的新编码提示词',
                    customizedDescription: true,
                }),
            }),
        ])

        // Unrelated settings notification (same bot revision & roles) must not disturb the UI
        act(() => {
            emitSettingsEvent({ theme: 'light', bot: getBotState() })
        })
        expect(promptBox.value).toBe('用户刚输入的新编码提示词')
    })

    it('displays English preset defaults in en locale without overwriting custom user edits across locale switches', () => {
        const makeFakeI18n = (lang: string) =>
            ({
                language: lang,
                resolvedLanguage: lang,
                isInitialized: true,
                options: { react: { useSuspense: false } },
                getFixedT: () => (key: string, defaultValue?: string) => defaultValue ?? key,
                t: (key: string, defaultValue?: string) => defaultValue ?? key,
                hasResourceBundle: () => true,
                hasLoadedNamespace: () => true,
                loadNamespaces: () => Promise.resolve(),
                on: () => {},
                off: () => {},
                store: { on: () => {}, off: () => {} },
            }) as any

        const { services } = makeServices()
        const { rerender } = render(
            <I18nextProvider i18n={makeFakeI18n('en')}>
                <HostServicesProvider services={services}>
                    <BotSettingsSection />
                </HostServicesProvider>
            </I18nextProvider>,
        )

        const nameInputs = screen
            .getAllByLabelText('角色名称')
            .map((el) => (el as HTMLInputElement).value)
        expect(nameInputs).toEqual(['Explore', 'Debug', 'Architect', 'Review', 'Code'])

        // Customize the Code preset name and switch back to zh-CN -> custom edit MUST survive
        const codeCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_CODE_ID}`)
        const codeNameInput = codeCard.querySelector('input[type="text"]') as HTMLInputElement
        fireEvent.change(codeNameInput, { target: { value: 'Backend Specialist' } })
        expect(codeNameInput.value).toBe('Backend Specialist')

        rerender(
            <I18nextProvider i18n={makeFakeI18n('zh-CN')}>
                <HostServicesProvider services={services}>
                    <BotSettingsSection />
                </HostServicesProvider>
            </I18nextProvider>,
        )
        const exploreCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_EXPLORE_ID}`)
        expect((exploreCard.querySelector('input[type="text"]') as HTMLInputElement).value).toBe(
            '探索',
        )
        expect((codeCard.querySelector('input[type="text"]') as HTMLInputElement).value).toBe(
            'Backend Specialist',
        )

        // Explicitly typing the English default word "Code" while in zh-CN must remain "Code" (never snap back to "编码")
        fireEvent.change(codeNameInput, { target: { value: 'Code' } })
        expect((codeCard.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('Code')
    })

    it('surfaces an explicit error alert and reverts to authoritative Main settings when bot:saveSettings fails', async () => {
        const { services } = makeServices()
        const authoritativeSettings = normalizeBotSettings({
            revision: 4,
            subagentRoles: [
                {
                    id: BOT_PRESET_ROLE_CODE_ID,
                    name: '编码',
                    description: '已确认的权威编码提示词',
                    modelId: 'gpt-6.2-sol',
                    reasoningEffort: 'high',
                },
            ],
        })
        const invoke = vi.fn(async (method: string) => {
            if (method === 'bot:getSettings') return authoritativeSettings
            if (method === 'bot:saveSettings') throw new Error('Disk full')
            return null
        })
        const capabilityClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: vi.fn(() => () => {}),
        }

        render(
            <HostServicesProvider services={services}>
                <BotSettingsSection capabilityClient={capabilityClient} />
            </HostServicesProvider>,
        )

        const codeCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_CODE_ID}`)
        const promptBox = codeCard.querySelector('textarea') as HTMLTextAreaElement
        await waitFor(() => {
            expect(promptBox.value).toBe('已确认的权威编码提示词')
        })

        fireEvent.change(promptBox, { target: { value: '将会保存失败的编辑' } })

        await waitFor(() => {
            expect(screen.getByTestId('bot-settings-save-error')).toBeTruthy()
            expect(promptBox.value).toBe('已确认的权威编码提示词')
        })
    })

    it('renders the global Bot toggle switch (enabled by default), persists set-enabled, and preserves disabled state during role edits', async () => {
        const { services, getBotState } = makeServices()
        let rev = 1
        let serverState = normalizeBotSettings({ enabled: true, revision: rev })
        const invoke = vi.fn(async (method: string, args: unknown[] = []) => {
            if (method === 'bot:getSettings') return serverState
            if (method === 'bot:saveSettings') {
                const payload = (args[0] as any) ?? {}
                rev += 1
                if (payload.op === 'set-enabled') {
                    serverState = normalizeBotSettings({
                        enabled: payload.enabled,
                        subagentRoles: serverState.subagentRoles,
                        revision: rev,
                    })
                    return serverState
                }
                if (payload.op === 'upsert-role') {
                    serverState = normalizeBotSettings({
                        enabled: serverState.enabled,
                        subagentRoles: serverState.subagentRoles.map((r) =>
                            r.id === payload.roleId ? { ...r, ...payload.patch } : r,
                        ),
                        revision: rev,
                    })
                    return serverState
                }
                return serverState
            }
            return null
        })
        const capabilityClient: PluginCapabilityClient = {
            has: () => true,
            invoke,
            subscribe: vi.fn(() => () => {}),
        }

        render(
            <HostServicesProvider services={services}>
                <BotSettingsSection capabilityClient={capabilityClient} />
            </HostServicesProvider>,
        )

        const toggle = screen.getByRole('switch', { name: '启用 Bot' })
        expect(toggle).toHaveAttribute('aria-checked', 'true')

        // Disable Bot globally
        fireEvent.click(toggle)
        await waitFor(() => {
            expect(toggle).toHaveAttribute('aria-checked', 'false')
            expect(getBotState().enabled).toBe(false)
        })
        expect(invoke).toHaveBeenCalledWith('bot:saveSettings', [
            { op: 'set-enabled', enabled: false },
        ])

        // Subsequent role edit must preserve enabled=false
        const codeCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_CODE_ID}`)
        const promptBox = codeCard.querySelector('textarea') as HTMLTextAreaElement
        fireEvent.change(promptBox, { target: { value: 'Updated while disabled' } })
        await waitFor(() => {
            expect(promptBox.value).toBe('Updated while disabled')
            expect(getBotState().enabled).toBe(false)
            expect(toggle).toHaveAttribute('aria-checked', 'false')
        })

        // Re-enable Bot globally
        fireEvent.click(toggle)
        await waitFor(() => {
            expect(toggle).toHaveAttribute('aria-checked', 'true')
            expect(getBotState().enabled).toBe(true)
        })
        expect(invoke).toHaveBeenCalledWith('bot:saveSettings', [
            { op: 'set-enabled', enabled: true },
        ])
    })

    it('does not re-append persistent reasoningEffort when a Bot role model lacks catalog persistent support', async () => {
        const { services } = makeServices({
            revision: 2,
            subagentRoles: [
                {
                    id: BOT_PRESET_ROLE_CODE_ID,
                    name: '编码',
                    description: '编码角色',
                    modelId: 'uncataloged-model',
                    reasoningEffort: 'persistent',
                },
            ],
        })

        render(
            <HostServicesProvider services={services}>
                <BotSettingsSection />
            </HostServicesProvider>,
        )

        const codeCard = screen.getByTestId(`bot-role-card-${BOT_PRESET_ROLE_CODE_ID}`)
        const reasoningCombobox = within(codeCard).getByRole('combobox', { name: '思考量' })
        expect(reasoningCombobox).toHaveTextContent('由模型决定')
        fireEvent.click(reasoningCombobox)
        expect(screen.queryByRole('option', { name: '持久' })).toBeNull()
        expect(screen.queryByRole('option', { name: 'persistent' })).toBeNull()
    })
})
