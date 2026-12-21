import { useEffect, useMemo, useRef, useState } from 'react'
import {
    CustomSelect,
    type CustomSelectOption,
    Lock,
    Plus,
    SettingsCard,
    SettingsRow,
    ToggleSwitch,
    Trash2,
    cn,
    useHostServices,
    useTranslation,
} from '@cpa/plugin-ui'
import {
    getBotPresetRoleDefault,
    isBotPresetSubagentRoleId,
    isDefaultBotPresetRoleDescription,
    isDefaultBotPresetRoleName,
    normalizeBotSettings,
    type BotSettings,
    type BotSettingsPatchInput,
    type ModelCatalogEntry,
    type PluginCapabilityClient,
    type SubagentRole,
} from '@cpa/plugin-api'
import { trackBotSettingsSave } from '../../shared/botSettingsSync.js'

const DEFAULT_FALLBACK_MODELS: CustomSelectOption<string>[] = [
    { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { value: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
    { value: 'gpt-5.5', label: 'GPT 5.5' },
    { value: 'gemini-3.7-flash', label: 'Gemini 3.7 Flash' },
    { value: 'grok-4.6', label: 'Grok 4.6' },
    { value: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
]

function botSettingsSignature(settings: BotSettings): string {
    return JSON.stringify({
        enabled: settings.enabled !== false,
        revision: settings.revision ?? 0,
        subagentRoles: settings.subagentRoles,
    })
}

export function getBotRoleReasoningOptions(
    modelId: string,
    rawCatalogModels: readonly ModelCatalogEntry[],
    t: any,
): CustomSelectOption<string>[] {
    const defaultOption: CustomSelectOption<string> = {
        value: 'default',
        label: t('settings.subagents.roles.reasoningDefault', '由模型决定'),
    }

    const matchedModel = modelId ? rawCatalogModels.find((m) => m.id === modelId) : undefined
    if (matchedModel) {
        if (!matchedModel.reasoningLevels || matchedModel.reasoningLevels.length === 0) {
            return [
                defaultOption,
                { value: 'off', label: t('composer.reasoning.off', '关闭') },
            ]
        }

        const mapped: CustomSelectOption<string>[] = matchedModel.reasoningLevels
            .filter((lvl) => lvl.id.trim().toLowerCase() !== 'ultra')
            .map((lvl) => {
                const normalizedId = lvl.id.trim().toLowerCase()
                let label = lvl.fallbackLabel || (normalizedId === 'persistent' ? 'Persistent' : lvl.id)
                if (lvl.labelKey) {
                    const tr = t(lvl.labelKey)
                    if (tr && tr !== lvl.labelKey) label = tr
                } else {
                    const tr = t(`composer.reasoning.${normalizedId}`, label)
                    if (tr && tr !== `composer.reasoning.${normalizedId}`) label = tr
                }
                return {
                    value: lvl.id,
                    label,
                }
            })

        return [defaultOption, ...mapped]
    }

    return [
        defaultOption,
        { value: 'off', label: t('composer.reasoning.off', '关闭') },
        { value: 'low', label: t('composer.reasoning.low', '低') },
        { value: 'medium', label: t('composer.reasoning.medium', '中') },
        { value: 'high', label: t('composer.reasoning.high', '高') },
        { value: 'xhigh', label: t('composer.reasoning.xhigh', '极高') },
    ]
}

interface BotSubagentRoleCardProps {
    role: SubagentRole
    isPreset: boolean
    locale?: string
    modelOptions: CustomSelectOption<string>[]
    rawCatalogModels: readonly ModelCatalogEntry[]
    onUpdate: (patch: Partial<SubagentRole>) => void
    onDelete?: () => void
}

function BotSubagentRoleCard({
    role,
    isPreset,
    locale,
    modelOptions,
    rawCatalogModels,
    onUpdate,
    onDelete,
}: BotSubagentRoleCardProps) {
    const { t } = useTranslation()

    // Display localized defaults ONLY for uncustomized built-in presets; explicit user edits
    // (including intentionally typing "Code" in zh-CN) are always preserved verbatim.
    const localizedDefaults = isPreset ? getBotPresetRoleDefault(role.id, locale) : undefined
    const displayedName =
        isPreset &&
        !role.customizedName &&
        localizedDefaults &&
        isDefaultBotPresetRoleName(role.id, role.name)
            ? localizedDefaults.name
            : role.name
    const displayedDescription =
        isPreset &&
        !role.customizedDescription &&
        localizedDefaults &&
        isDefaultBotPresetRoleDescription(role.id, role.description)
            ? localizedDefaults.description
            : role.description

    const roleReasoningOptions = useMemo(() => {
        const opts = getBotRoleReasoningOptions(role.modelId, rawCatalogModels, t)
        if (
            role.reasoningEffort &&
            role.reasoningEffort.trim().toLowerCase() !== 'persistent' &&
            !opts.some((opt) => opt.value === role.reasoningEffort)
        ) {
            opts.push({
                value: role.reasoningEffort,
                label: t(`composer.reasoning.${role.reasoningEffort}`, role.reasoningEffort),
            })
        }
        return opts
    }, [role.modelId, role.reasoningEffort, rawCatalogModels, t])

    const effectiveReasoningEffort = roleReasoningOptions.some(
        (opt) => opt.value === role.reasoningEffort,
    )
        ? role.reasoningEffort
        : 'default'

    const handleModelChange = (nextModelId: string) => {
        const nextReasoningOptions = getBotRoleReasoningOptions(nextModelId, rawCatalogModels, t)
        const isValid = nextReasoningOptions.some((opt) => opt.value === role.reasoningEffort)
        const nextReasoningEffort = isValid ? role.reasoningEffort : 'default'

        onUpdate({
            modelId: nextModelId,
            reasoningEffort: nextReasoningEffort,
        })
    }

    return (
        <div
            data-testid={`bot-role-card-${role.id}`}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 shadow-sm transition-all"
        >
            {/* Role Name and Preset Badge / Delete Action Row */}
            <div className="flex items-center gap-2.5">
                <div className="min-w-0 flex-1">
                    <input
                        type="text"
                        value={displayedName}
                        onChange={(e) =>
                            onUpdate({
                                name: e.target.value,
                                ...(isPreset ? { customizedName: true } : {}),
                            })
                        }
                        placeholder={t(
                            'settings.subagents.roles.namePlaceholder',
                            '角色名称，如：代码审查员',
                        )}
                        aria-label={t('settings.subagents.roles.roleName', '角色名称')}
                        className={cn(
                            'w-full rounded-lg border border-[var(--border-subtle)]',
                            'bg-[var(--bg-sidebar-hover)] px-3 py-1.5 text-sm',
                            'text-[var(--text-primary)] font-[inherit]',
                            'outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                        )}
                    />
                </div>
                {isPreset ? (
                    <span
                        data-testid={`bot-role-preset-badge-${role.id}`}
                        title={t(
                            'settings.bot.subagentRoles.presetProtectedHint',
                            '内置预设不可删除',
                        )}
                        className={cn(
                            'inline-flex h-8 shrink-0 items-center gap-1 rounded-lg',
                            'border border-[var(--border-subtle)] bg-[var(--bg-elevated)]',
                            'px-2.5 text-xs text-[var(--text-muted)] font-[inherit]',
                        )}
                    >
                        <Lock className="size-3 shrink-0" aria-hidden />
                        <span>{t('settings.bot.subagentRoles.presetBadge', '预设')}</span>
                    </span>
                ) : (
                    <button
                        type="button"
                        data-testid={`bot-role-delete-${role.id}`}
                        onClick={onDelete}
                        aria-label={t('settings.subagents.roles.deleteRole', '删除角色')}
                        title={t('settings.subagents.roles.deleteRole', '删除角色')}
                        className={cn(
                            'flex size-8 shrink-0 items-center justify-center rounded-lg',
                            'text-[var(--text-muted)] hover:bg-[var(--accent-red)]/10 hover:text-[var(--accent-red)]',
                            'transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-red)]/30',
                        )}
                    >
                        <Trash2 className="size-4" />
                    </button>
                )}
            </div>

            {/* Role Prompt Row */}
            <div className="mt-3">
                <label className="mb-1 block text-xs text-[var(--text-muted)] font-[inherit]">
                    {t('settings.subagents.roles.prompt', '角色提示词')}
                </label>
                <textarea
                    rows={4}
                    value={displayedDescription}
                    onChange={(e) =>
                        onUpdate({
                            description: e.target.value,
                            ...(isPreset ? { customizedDescription: true } : {}),
                        })
                    }
                    placeholder={t(
                        'settings.subagents.roles.promptPlaceholder',
                        '输入该角色的专属提示词或任务指令...',
                    )}
                    aria-label={t('settings.subagents.roles.prompt', '角色提示词')}
                    className={cn(
                        'block min-h-[104px] w-full resize-y rounded-lg border border-[var(--border-subtle)]',
                        'bg-[var(--bg-sidebar-hover)] px-3 py-2 text-sm leading-relaxed',
                        'text-[var(--text-primary)] placeholder:text-[var(--text-muted)] font-[inherit]',
                        'outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                    )}
                />
            </div>

            {/* Model and Reasoning Effort Row */}
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                    <label className="mb-1 block text-xs text-[var(--text-muted)] font-[inherit]">
                        {t('settings.subagents.roles.model', '模型')}
                    </label>
                    <CustomSelect<string>
                        value={role.modelId}
                        options={modelOptions}
                        onChange={handleModelChange}
                        ariaLabel={t('settings.subagents.roles.model', '模型')}
                        searchable
                        searchPlaceholder={t('settings.subagents.roles.searchModel', '搜索模型...')}
                        fullWidth
                    />
                </div>
                <div>
                    <label className="mb-1 block text-xs text-[var(--text-muted)] font-[inherit]">
                        {t('settings.subagents.roles.reasoning', '思考量')}
                    </label>
                    <CustomSelect<string>
                        value={effectiveReasoningEffort}
                        options={roleReasoningOptions}
                        onChange={(val) => onUpdate({ reasoningEffort: val })}
                        ariaLabel={t('settings.subagents.roles.reasoning', '思考量')}
                        fullWidth
                    />
                </div>
            </div>
        </div>
    )
}

/**
 * Bot settings section: configures Bot-specific subagent model presets
 * (Explore, Debug, Architect, Review, Code) plus custom roles.
 */
export interface BotSettingsSectionProps {
    capabilityClient?: PluginCapabilityClient
}

export function BotSettingsSection({ capabilityClient }: BotSettingsSectionProps = {}) {
    const { t, i18n } = useTranslation()
    const services = useHostServices()
    const currentLocale = i18n?.language

    const initialBotSettings = useMemo(
        () => normalizeBotSettings(services?.settings?.getSnapshot?.()?.bot),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [],
    )
    const [botSettings, setBotSettings] = useState<BotSettings>(initialBotSettings)
    const [saveError, setSaveError] = useState<string | null>(null)
    const botSettingsRef = useRef<BotSettings>(initialBotSettings)
    const lastStoreBotSignatureRef = useRef<string>(botSettingsSignature(initialBotSettings))
    const editGenerationRef = useRef<number>(0)
    const inFlightSavesRef = useRef<number>(0)
    const mountedRef = useRef<boolean>(true)

    const [rawCatalogModels, setRawCatalogModels] = useState<readonly ModelCatalogEntry[]>(
        () => (services?.models?.getModels?.() ?? []) as readonly ModelCatalogEntry[],
    )

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
        }
    }, [])

    const applySettingsState = (next: BotSettings, syncStore: boolean) => {
        botSettingsRef.current = next
        setBotSettings((prev) =>
            botSettingsSignature(prev) === botSettingsSignature(next) ? prev : next,
        )
        if (syncStore) {
            const nextSig = botSettingsSignature(next)
            lastStoreBotSignatureRef.current = nextSig
            if (services?.settings?.setBotSettings) {
                services.settings.setBotSettings(next)
            } else if (services?.settings?.update) {
                void services.settings.update({ bot: next } as any)
            }
        }
    }

    useEffect(() => {
        if (!services?.settings?.subscribe) return
        return services.settings.subscribe((appSettings) => {
            const incoming = normalizeBotSettings(appSettings?.bot)
            const incomingSig = botSettingsSignature(incoming)
            // Ignore unrelated appSettings notifications (e.g. theme/font edits) that did not change Bot settings.
            if (incomingSig === lastStoreBotSignatureRef.current) {
                return
            }
            // Do not interrupt active local edits while an authoritative save is still in flight.
            if (inFlightSavesRef.current > 0) {
                return
            }
            const currentRev = botSettingsRef.current.revision ?? 0
            const incomingRev = incoming.revision ?? 0
            if (incomingRev < currentRev) {
                return
            }
            lastStoreBotSignatureRef.current = incomingSig
            botSettingsRef.current = incoming
            setBotSettings((prev) =>
                botSettingsSignature(prev) === incomingSig ? prev : incoming,
            )
        })
    }, [services])

    useEffect(() => {
        if (!capabilityClient || typeof capabilityClient.invoke !== 'function') return
        let cancelled = false
        const fetchGen = editGenerationRef.current
        void capabilityClient
            .invoke('bot:getSettings', [])
            .then((remote) => {
                if (cancelled || !remote || typeof remote !== 'object') return
                // Reject stale initial read if the user has already started editing locally.
                if (editGenerationRef.current !== fetchGen) return
                const normalized = normalizeBotSettings(remote)
                const localRev = botSettingsRef.current.revision ?? 0
                const remoteRev = normalized.revision ?? 0
                if (remoteRev < localRev) return
                applySettingsState(normalized, true)
            })
            .catch(() => {
                // Keep local snapshot when main settings lookup is unavailable.
            })
        return () => {
            cancelled = true
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [capabilityClient])

    useEffect(() => {
        if (!services?.models?.subscribe) return
        return services.models.subscribe(() => {
            const next = (services.models?.getModels?.() ?? []) as readonly ModelCatalogEntry[]
            setRawCatalogModels(next)
        })
    }, [services])

    const botEnabled = botSettings.enabled !== false
    const roles = botSettings.subagentRoles

    const modelOptions = useMemo<CustomSelectOption<string>[]>(() => {
        const list: CustomSelectOption<string>[] = [
            {
                value: '',
                label: t('settings.bot.subagentRoles.modelDefault', '跟随 Bot 默认模型'),
            },
        ]
        if (rawCatalogModels.length > 0) {
            for (const entry of rawCatalogModels) {
                if (entry && entry.id) {
                    list.push({
                        value: entry.id,
                        label: entry.label || entry.id,
                    })
                }
            }
        } else {
            list.push(...DEFAULT_FALLBACK_MODELS)
        }

        for (const role of roles) {
            if (role.modelId && !list.some((opt) => opt.value === role.modelId)) {
                list.push({ value: role.modelId, label: role.modelId })
            }
        }
        return list
    }, [rawCatalogModels, roles, t])

    const commitMutation = (
        nextDraft: { enabled: boolean; subagentRoles: SubagentRole[] },
        patchPayload: BotSettingsPatchInput,
    ) => {
        const currentRev = botSettingsRef.current.revision
        const normalized = normalizeBotSettings({
            enabled: nextDraft.enabled,
            subagentRoles: nextDraft.subagentRoles,
            ...(currentRev !== undefined ? { revision: currentRev } : {}),
        })
        const saveGen = ++editGenerationRef.current
        setSaveError(null)

        if (capabilityClient && typeof capabilityClient.invoke === 'function') {
            // Update local view optimistically without clobbering global app-state persistence;
            // authoritative Main persistence runs immediately via role-scoped bot:saveSettings.
            applySettingsState(normalized, false)
            inFlightSavesRef.current += 1
            const saveOp = (async () => {
                try {
                    const saved = (await capabilityClient.invoke('bot:saveSettings', [
                        patchPayload,
                    ])) as BotSettings | null | undefined
                    if (saved && typeof saved === 'object') {
                        const authoritative = normalizeBotSettings(saved)
                        if (mountedRef.current && editGenerationRef.current === saveGen) {
                            applySettingsState(authoritative, true)
                        } else {
                            // Keep store synced to latest committed revision even after unmount or newer edits.
                            if (services?.settings?.setBotSettings) {
                                services.settings.setBotSettings(authoritative)
                            }
                        }
                    }
                } catch {
                    if (mountedRef.current) {
                        setSaveError(
                            t(
                                'settings.bot.saveFailed',
                                '保存 Bot 设置失败，已恢复为已保存的配置。',
                            ),
                        )
                    }
                    // Recover authoritative settings from Main on save failure so UI never displays stale unpersisted state.
                    try {
                        const latest = (await capabilityClient.invoke('bot:getSettings', [])) as
                            | BotSettings
                            | null
                            | undefined
                        if (
                            mountedRef.current &&
                            editGenerationRef.current === saveGen &&
                            latest &&
                            typeof latest === 'object'
                        ) {
                            applySettingsState(normalizeBotSettings(latest), true)
                        }
                    } catch {
                        // Fall back to last confirmed store snapshot if remote recovery also fails.
                        if (mountedRef.current && editGenerationRef.current === saveGen) {
                            const fallback = normalizeBotSettings(
                                services?.settings?.getSnapshot?.()?.bot,
                            )
                            applySettingsState(fallback, false)
                        }
                    }
                } finally {
                    inFlightSavesRef.current = Math.max(0, inFlightSavesRef.current - 1)
                }
            })()
            void trackBotSettingsSave(saveOp)
            services?.settings?.registerPendingSave?.(saveOp)
            return
        }

        // Fallback when rendered without capabilityClient (e.g. isolated unit tests).
        applySettingsState(normalized, true)
    }

    const handleToggleEnabled = (enabled: boolean) => {
        commitMutation(
            {
                enabled,
                subagentRoles: botSettingsRef.current.subagentRoles,
            },
            { op: 'set-enabled', enabled },
        )
    }

    const handleAddRole = () => {
        const newRole: SubagentRole = {
            id: `bot-role-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: '',
            description: '',
            modelId: '',
            reasoningEffort: 'default',
        }
        commitMutation(
            {
                enabled: botSettingsRef.current.enabled !== false,
                subagentRoles: [...botSettingsRef.current.subagentRoles, newRole],
            },
            {
                op: 'add-role',
                role: newRole,
            },
        )
    }

    const handleDeleteRole = (id: string) => {
        // Built-in preset roles can never be deleted.
        if (isBotPresetSubagentRoleId(id)) {
            return
        }
        commitMutation(
            {
                enabled: botSettingsRef.current.enabled !== false,
                subagentRoles: botSettingsRef.current.subagentRoles.filter((r) => r.id !== id),
            },
            { op: 'delete-role', roleId: id },
        )
    }

    const handleUpdateRole = (id: string, patch: Partial<SubagentRole>) => {
        commitMutation(
            {
                enabled: botSettingsRef.current.enabled !== false,
                subagentRoles: botSettingsRef.current.subagentRoles.map((r) => {
                    if (r.id !== id) return r
                    return { ...r, ...patch }
                }),
            },
            { op: 'upsert-role', roleId: id, patch },
        )
    }

    return (
        <div className="flex w-full flex-col font-[inherit]" data-testid="bot-settings-section">
            <div className="mx-auto flex w-full max-w-[760px] flex-col px-8 pt-8 pb-16">
                <div className="mb-6">
                    <h1 className="text-xl tracking-tight text-[var(--text-primary)] font-[inherit]">
                        {t('settings.bot.title', 'Bot')}
                    </h1>
                    <p className="mt-1 text-sm text-[var(--text-muted)] font-[inherit]">
                        {t(
                            'settings.bot.subtitle',
                            '控制 Bot 功能的全局开关，并配置 Bot 专属的子智能体模型与角色预设。Bot 系统提示词中的子智能体独立使用此设置，不继承全局子智能体配置。',
                        )}
                    </p>
                </div>

                <div className="mb-6" data-testid="bot-global-toggle-card">
                    <SettingsCard>
                        <SettingsRow
                            id="botEnabled"
                            last
                            title={t('settings.bot.enabled', '启用 Bot')}
                            description={t(
                                'settings.bot.enabledDesc',
                                '开启后在主界面侧边栏显示 Bot 区域并允许 Bot 自动运行；关闭后主界面将彻底隐藏 Bot 区域并停止后台自动触发。',
                            )}
                            control={
                                <ToggleSwitch
                                    checked={botEnabled}
                                    onChange={handleToggleEnabled}
                                    label={t('settings.bot.enabled', '启用 Bot')}
                                />
                            }
                        />
                    </SettingsCard>
                </div>

                {saveError && (
                    <div
                        role="alert"
                        data-testid="bot-settings-save-error"
                        className="mb-4 rounded-lg border border-[var(--accent-red)]/30 bg-[var(--accent-red)]/10 px-3 py-2 text-xs text-[var(--accent-red)] font-[inherit]"
                    >
                        {saveError}
                    </div>
                )}

                <div
                    id="botSubagentRoles"
                    className="flex flex-col space-y-3"
                    data-testid="bot-subagent-roles-section"
                >
                    <div className="flex items-center justify-between gap-3 px-0.5">
                        <div>
                            <h2 className="text-sm text-[var(--text-primary)] font-[inherit]">
                                {t('settings.bot.subagentRoles.title', '子智能体模型设置')}
                            </h2>
                            <p className="mt-0.5 text-xs text-[var(--text-muted)] font-[inherit]">
                                {t(
                                    'settings.bot.subagentRoles.subtitle',
                                    '预设包含探索、调试、架构、审查与编码（不可删除），你可修改其模型、思考量与提示词，或额外添加自定义角色。',
                                )}
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={handleAddRole}
                            data-testid="bot-add-role-button"
                            aria-label={t('settings.subagents.roles.addRole', '添加角色')}
                            className={cn(
                                'inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)]',
                                'bg-[var(--bg-card)] hover:bg-[var(--bg-sidebar-hover)] px-3 py-1.5',
                                'text-xs text-[var(--text-primary)] font-[inherit]',
                                'transition-colors shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                            )}
                        >
                            <Plus className="size-3.5" />
                            <span>{t('settings.subagents.roles.addRole', '添加角色')}</span>
                        </button>
                    </div>

                    <div className="space-y-3" data-testid="bot-roles-list">
                        {roles.map((role) => {
                            const isPreset = isBotPresetSubagentRoleId(role.id)
                            return (
                                <BotSubagentRoleCard
                                    key={role.id}
                                    role={role}
                                    isPreset={isPreset}
                                    locale={currentLocale}
                                    modelOptions={modelOptions}
                                    rawCatalogModels={rawCatalogModels}
                                    onUpdate={(patch) => handleUpdateRole(role.id, patch)}
                                    onDelete={isPreset ? undefined : () => handleDeleteRole(role.id)}
                                />
                            )
                        })}
                    </div>
                </div>
            </div>
        </div>
    )
}
