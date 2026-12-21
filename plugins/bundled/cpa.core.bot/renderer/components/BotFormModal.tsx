import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import type { BotItem, ModelCatalogEntry, PluginCapabilityClient } from '@cpa/plugin-api'
import {
    CustomSelect,
    X,
    cn,
    useHostServices,
    useModelCatalog,
    useSettings,
    useTranslation,
    useWorkspaceVisible,
} from '@cpa/plugin-ui'
import { useBotStore } from '../stores/botStore.js'
import {
    formatBotReasoningOptionLabel,
    pickDefaultBotReasoningId,
} from '../utils/reasoningLabels.js'

export interface BotFormModalProps {
    capabilityClient?: PluginCapabilityClient
}

function getEnabledModels(
    models: readonly ModelCatalogEntry[],
    modelSettings: { enableAll?: boolean; models?: Record<string, { enabled?: boolean }> } | undefined,
): ModelCatalogEntry[] {
    if (!modelSettings || modelSettings.enableAll !== false) {
        return [...models]
    }
    const map = modelSettings.models ?? {}
    const filtered = models.filter((m) => map[m.id]?.enabled !== false)
    return filtered.length > 0 ? filtered : [...models]
}

export function BotFormModal({ capabilityClient }: BotFormModalProps) {
    const { t } = useTranslation()
    const workspaceVisible = useWorkspaceVisible()
    const titleId = useId()
    const nameInputId = useId()
    const promptInputId = useId()
    const nameInputRef = useRef<HTMLInputElement>(null)
    const services = useHostServices()
    const settings = useSettings()
    const { models: catalogModels } = useModelCatalog()

    const modalOpen = useBotStore((s) => s.modalOpen)
    const editingBot = useBotStore((s) => s.editingBot)
    const closeModal = useBotStore((s) => s.closeModal)
    const upsertBot = useBotStore((s) => s.upsertBot)

    const availableModels = useMemo(
        () => getEnabledModels(catalogModels, settings?.modelSettings),
        [catalogModels, settings?.modelSettings],
    )

    const defaultModelId = useMemo(() => {
        if (editingBot?.modelId) return editingBot.modelId
        const configured = settings?.modelId
        if (configured && availableModels.some((m) => m.id === configured)) {
            return configured
        }
        return availableModels[0]?.id ?? configured ?? ''
    }, [editingBot?.modelId, settings?.modelId, availableModels])

    const [name, setName] = useState('')
    const [modelId, setModelId] = useState('')
    const [reasoningEffort, setReasoningEffort] = useState('')
    const [systemPrompt, setSystemPrompt] = useState('')
    const [submitting, setSubmitting] = useState(false)
    const [errorText, setErrorText] = useState<string | null>(null)

    useEffect(() => {
        if (!modalOpen) return
        setErrorText(null)
        setSubmitting(false)
        if (editingBot) {
            setName(editingBot.name)
            setModelId(editingBot.modelId)
            setReasoningEffort(editingBot.reasoningEffort ?? '')
            setSystemPrompt(editingBot.systemPrompt ?? '')
        } else {
            setName('')
            setModelId(defaultModelId)
            const defaultModel = availableModels.find((m) => m.id === defaultModelId)
            const levels = defaultModel?.reasoningLevels ?? []
            const preferredGlobal =
                settings?.reasoningLevel &&
                levels.some((lvl) => lvl.id === settings.reasoningLevel)
                    ? settings.reasoningLevel
                    : ''
            setReasoningEffort(preferredGlobal || pickDefaultBotReasoningId(levels))
            setSystemPrompt('')
        }
    }, [modalOpen, editingBot, defaultModelId, availableModels, settings?.reasoningLevel])

    useEffect(() => {
        if (!modalOpen || !workspaceVisible) return
        nameInputRef.current?.focus()
        if (editingBot) {
            nameInputRef.current?.select()
        }
    }, [modalOpen, workspaceVisible, editingBot])

    useEffect(() => {
        if (!modalOpen || !workspaceVisible) return
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !submitting) {
                closeModal()
            }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
    }, [modalOpen, workspaceVisible, submitting, closeModal])

    const selectedModel = useMemo(
        () => availableModels.find((m) => m.id === modelId) ?? catalogModels.find((m) => m.id === modelId),
        [availableModels, catalogModels, modelId],
    )

    const modelOptions = useMemo(() => {
        const opts = availableModels.map((m) => ({
            value: m.id,
            label: m.label || m.id,
        }))
        if (modelId && !opts.some((o) => o.value === modelId)) {
            opts.unshift({ value: modelId, label: modelId })
        }
        return opts
    }, [availableModels, modelId])

    const reasoningOptions = useMemo(() => {
        const levels = selectedModel?.reasoningLevels ?? []
        return levels.map((lvl) => ({
            value: lvl.id,
            label: formatBotReasoningOptionLabel(lvl, t),
        }))
    }, [selectedModel, t])

    const handleModelChange = (nextModelId: string) => {
        setModelId(nextModelId)
        const nextModel = availableModels.find((m) => m.id === nextModelId)
        const levels = nextModel?.reasoningLevels ?? []
        if (levels.length === 0) {
            setReasoningEffort('')
        } else if (!levels.some((l) => l.id === reasoningEffort)) {
            setReasoningEffort(pickDefaultBotReasoningId(levels))
        }
    }

    const handleSubmit = async (event: FormEvent) => {
        event.preventDefault()
        const trimmedName = name.trim()
        const trimmedModelId = modelId.trim()
        if (!trimmedName) {
            setErrorText(t('bot.form.nameRequired', { defaultValue: 'Bot name is required.' }))
            return
        }
        if (!trimmedModelId) {
            setErrorText(t('bot.form.modelRequired', { defaultValue: 'Please select a model.' }))
            return
        }
        if (!capabilityClient) {
            setErrorText(t('bot.form.serviceUnavailable', { defaultValue: 'Bot service is unavailable.' }))
            return
        }

        setSubmitting(true)
        setErrorText(null)
        try {
            const normalizedReasoning =
                reasoningOptions.length > 0 && reasoningEffort.trim()
                    ? reasoningEffort.trim()
                    : undefined

            if (editingBot) {
                const updated = (await capabilityClient.invoke('bot:update', [
                    editingBot.id,
                    {
                        name: trimmedName,
                        modelId: trimmedModelId,
                        reasoningEffort: normalizedReasoning ?? null,
                        systemPrompt,
                    },
                ])) as BotItem | null
                if (updated) {
                    upsertBot(updated)
                }
                closeModal()
            } else {
                const created = (await capabilityClient.invoke('bot:create', [
                    {
                        name: trimmedName,
                        modelId: trimmedModelId,
                        ...(normalizedReasoning ? { reasoningEffort: normalizedReasoning } : {}),
                        systemPrompt,
                    },
                ])) as BotItem | null
                if (created) {
                    upsertBot(created)
                    closeModal()
                    services?.sessions?.setCurrentSessionId?.(created.sessionId)
                    void services?.navigation?.navigate?.(`/chat/${created.sessionId}`)
                } else {
                    closeModal()
                }
            }
        } catch (error) {
            setErrorText(error instanceof Error ? error.message : String(error))
        } finally {
            setSubmitting(false)
        }
    }

    if (!modalOpen || typeof document === 'undefined') {
        return null
    }

    return createPortal(
        <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-5 font-[inherit]"
            style={workspaceVisible ? undefined : { display: 'none' }}
            inert={!workspaceVisible}
            aria-hidden={!workspaceVisible}
            role="presentation"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget && !submitting) {
                    closeModal()
                }
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="w-full max-w-[544px] rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-5 text-[var(--text-primary)] shadow-2xl"
            >
                <div className="mb-3 flex items-center gap-3">
                    <h2 id={titleId} className="min-w-0 flex-1 text-[20px] font-semibold">
                        {editingBot
                            ? t('bot.form.editTitle', { defaultValue: 'Edit Bot' })
                            : t('bot.form.createTitle', { defaultValue: 'New Bot' })}
                    </h2>
                    <button
                        type="button"
                        onClick={closeModal}
                        disabled={submitting}
                        aria-label={t('common.close', { defaultValue: 'Close' })}
                        className="flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                    >
                        <X className="size-4" aria-hidden />
                    </button>
                </div>

                <form onSubmit={(e) => void handleSubmit(e)}>
                    <div className="mb-4">
                        <label
                            htmlFor={nameInputId}
                            className="mb-2 block text-[13px] font-medium"
                        >
                            {t('bot.form.nameLabel', { defaultValue: 'Bot Name' })}
                        </label>
                        <div className="flex h-11 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] focus-within:border-[var(--accent-blue)] focus-within:ring-1 focus-within:ring-[var(--accent-blue)]/35">
                            <input
                                ref={nameInputRef}
                                id={nameInputId}
                                data-testid="bot-form-name"
                                type="text"
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                                placeholder={t('bot.form.namePlaceholder', {
                                    defaultValue: 'e.g. Service Health Watcher',
                                })}
                                disabled={submitting}
                                className="min-w-0 flex-1 bg-transparent px-3 text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none disabled:opacity-50"
                            />
                        </div>
                    </div>

                    <div
                        className={cn(
                            'mb-4 grid grid-cols-1 gap-3',
                            reasoningOptions.length > 0 && 'sm:grid-cols-2',
                        )}
                    >
                        <div>
                            <div className="mb-2 text-[13px] font-medium">
                                {t('bot.form.modelLabel', { defaultValue: 'Model' })}
                            </div>
                            <CustomSelect
                                value={modelId}
                                options={modelOptions}
                                onChange={handleModelChange}
                                ariaLabel={t('bot.form.modelLabel', { defaultValue: 'Model' })}
                                fullWidth
                                searchable
                                disabled={submitting}
                                triggerClassName="h-11 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-0 text-[14px] text-[var(--text-primary)] hover:bg-[var(--bg-sidebar-hover)] focus-visible:border-[var(--accent-blue)] focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)]/35"
                            />
                        </div>

                        {reasoningOptions.length > 0 ? (
                            <div>
                                <div className="mb-2 text-[13px] font-medium">
                                    {t('bot.form.reasoningLabel', { defaultValue: 'Reasoning Effort' })}
                                </div>
                                <CustomSelect
                                    value={reasoningEffort || reasoningOptions[0]!.value}
                                    options={reasoningOptions}
                                    onChange={setReasoningEffort}
                                    ariaLabel={t('bot.form.reasoningLabel', {
                                        defaultValue: 'Reasoning Effort',
                                    })}
                                    fullWidth
                                    disabled={submitting}
                                    triggerClassName="h-11 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-0 text-[14px] text-[var(--text-primary)] hover:bg-[var(--bg-sidebar-hover)] focus-visible:border-[var(--accent-blue)] focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)]/35"
                                />
                            </div>
                        ) : null}
                    </div>

                    <div className="mb-5">
                        <label
                            htmlFor={promptInputId}
                            className="mb-2 block text-[13px] font-medium"
                        >
                            {t('bot.form.systemPromptLabel', {
                                defaultValue: 'Independent System Prompt',
                            })}
                        </label>
                        <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] focus-within:border-[var(--accent-blue)] focus-within:ring-1 focus-within:ring-[var(--accent-blue)]/35">
                            <textarea
                                id={promptInputId}
                                data-testid="bot-form-prompt"
                                rows={6}
                                value={systemPrompt}
                                onChange={(e) => setSystemPrompt(e.target.value)}
                                placeholder={t('bot.form.systemPromptPlaceholder', {
                                    defaultValue:
                                        'Describe this Bot responsibilities, inspection frequency, and when it should notify you...',
                                })}
                                disabled={submitting}
                                className="block w-full resize-y bg-transparent px-3 py-2.5 text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none disabled:opacity-50"
                            />
                        </div>
                    </div>

                    {errorText ? (
                        <div className="mb-4 rounded-xl border border-red-500/20 bg-red-500/10 px-3 py-2.5 text-[13px] text-red-400">
                            {errorText}
                        </div>
                    ) : null}

                    <div className="flex items-center gap-2">
                        <div className="flex-1" />
                        <button
                            type="button"
                            onClick={closeModal}
                            disabled={submitting}
                            className="rounded-lg px-4 py-2 text-[13px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-sidebar-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                        >
                            {t('common.cancel', { defaultValue: 'Cancel' })}
                        </button>
                        <button
                            type="submit"
                            data-testid="bot-form-submit"
                            disabled={submitting}
                            className={cn(
                                'rounded-lg px-4 py-2 text-[13px] font-medium transition-colors',
                                'bg-[var(--text-primary)] text-[var(--bg-app)] hover:opacity-90',
                                'disabled:cursor-not-allowed disabled:opacity-40',
                            )}
                        >
                            {editingBot
                                ? t('bot.form.saveButton', { defaultValue: 'Save Changes' })
                                : t('bot.form.createButton', { defaultValue: 'Create Bot' })}
                        </button>
                    </div>
                </form>
            </div>
        </div>,
        document.body,
    )
}
