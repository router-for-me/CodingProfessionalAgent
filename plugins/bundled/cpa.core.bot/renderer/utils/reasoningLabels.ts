import type { ModelCatalogEntry, ModelReasoningOption } from '@cpa/plugin-api'

const REASONING_LABEL_KEYS: Record<string, string> = {
    off: 'composer.reasoning.off',
    none: 'composer.reasoning.off',
    minimal: 'composer.reasoning.minimal',
    low: 'composer.reasoning.low',
    medium: 'composer.reasoning.medium',
    high: 'composer.reasoning.high',
    xhigh: 'composer.reasoning.xhigh',
    'extra-high': 'composer.reasoning.xhigh',
    max: 'composer.reasoning.max',
    persistent: 'composer.reasoning.persistent',
    auto: 'composer.reasoning.auto',
    default: 'composer.reasoning.default',
}

const DEFAULT_REASONING_LABELS: Record<string, string> = {
    off: 'Off',
    none: 'Off',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Very High',
    'extra-high': 'Very High',
    max: 'Max',
    persistent: 'Persistent',
    auto: 'Auto',
    default: 'Default',
}

export type BotTranslateFn = (key: string, options?: any) => string

export function formatBotReasoningOptionLabel(
    option: Pick<ModelReasoningOption, 'id' | 'labelKey' | 'fallbackLabel'>,
    t: BotTranslateFn,
): string {
    const rawId = String(option.id ?? '')
    const normalizedId = rawId.trim().toLowerCase()
    const hasCustomFallback =
        Boolean(option.fallbackLabel) && option.fallbackLabel!.trim().toLowerCase() !== normalizedId
    const knownDefault = Object.prototype.hasOwnProperty.call(
        DEFAULT_REASONING_LABELS,
        normalizedId,
    )
        ? DEFAULT_REASONING_LABELS[normalizedId]
        : undefined
    const knownLabelKey = Object.prototype.hasOwnProperty.call(REASONING_LABEL_KEYS, normalizedId)
        ? REASONING_LABEL_KEYS[normalizedId]
        : undefined
    const defaultLabel = hasCustomFallback
        ? option.fallbackLabel!
        : knownDefault ?? option.fallbackLabel ?? rawId
    const labelKey = option.labelKey ?? (!hasCustomFallback ? knownLabelKey : undefined)
    if (!labelKey) return defaultLabel
    const translated = t(labelKey, { defaultValue: defaultLabel })
    return translated && translated !== labelKey ? translated : defaultLabel
}

export function formatBotReasoningEffortLabel(
    effort: string,
    model: ModelCatalogEntry | undefined,
    t: BotTranslateFn,
): string {
    const trimmed = effort.trim()
    if (!trimmed) return ''
    const normalized = trimmed.toLowerCase()
    const matched = model?.reasoningLevels?.find(
        (lvl) =>
            lvl.id.trim().toLowerCase() === normalized ||
            lvl.requestValue.trim().toLowerCase() === normalized,
    )
    if (matched) {
        return formatBotReasoningOptionLabel(matched, t)
    }
    return formatBotReasoningOptionLabel({ id: trimmed }, t)
}

export function pickDefaultBotReasoningId(
    levels: readonly ModelReasoningOption[] | undefined,
): string {
    if (!levels || levels.length === 0) return ''
    const nonPersistent = levels.find(
        (lvl) =>
            lvl.id.trim().toLowerCase() !== 'persistent' &&
            lvl.requestValue.trim().toLowerCase() !== 'persistent',
    )
    return (nonPersistent ?? levels[0])!.id
}
