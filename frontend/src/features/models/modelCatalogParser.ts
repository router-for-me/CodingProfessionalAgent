import {
    CANONICAL_REASONING_ORDER,
    ModelCatalogFormatError,
    isHiddenReasoningLevel,
    type ModelCatalogEntry,
    type ModelInputModality,
    type ModelPersistentConfig,
    type ModelPersistentTurnBudget,
    type ModelReasoningOption,
} from './types'

export { ModelCatalogFormatError } from './types'

/** Remove endpoint/auth-scoped flags and developer instructions from an unscoped persisted catalog. */
export function invalidateCachedModelCapabilities(
    models: readonly ModelCatalogEntry[],
): readonly ModelCatalogEntry[] {
    return models.map(
        ({
            cpaCapabilities: _capabilities,
            persistentConfig: _persistentConfig,
            ...model
        }) => ({
            ...model,
            ...(model.reasoningLevels
                ? {
                      reasoningLevels: model.reasoningLevels.filter(
                          (lvl) =>
                              lvl.id.trim().toLowerCase() !== 'persistent' &&
                              lvl.requestValue.trim().toLowerCase() !== 'persistent',
                      ),
                  }
                : {}),
        }),
    )
}

const REASONING_LABEL_KEYS = new Map<string, string>([
    ['off', 'composer.reasoning.off'],
    ['minimal', 'composer.reasoning.minimal'],
    ['low', 'composer.reasoning.low'],
    ['medium', 'composer.reasoning.medium'],
    ['high', 'composer.reasoning.high'],
    ['xhigh', 'composer.reasoning.xhigh'],
    ['max', 'composer.reasoning.max'],
    ['ultra', 'composer.reasoning.ultra'],
    ['persistent', 'composer.reasoning.persistent'],
])

const CANONICAL_EFFORT_ALIASES = new Map<string, string>([
    ['none', 'off'],
])

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstNonBlankString(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return undefined
}

function parseInputModalities(value: unknown): readonly ModelInputModality[] {
    const result: ModelInputModality[] = []
    if (Array.isArray(value)) {
        for (const item of value) {
            if ((item === 'text' || item === 'image') && !result.includes(item)) {
                result.push(item)
            }
        }
    }
    if (!result.includes('text')) result.unshift('text')
    return result
}

function positiveNumber(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0
        ? value
        : fallback
}

function parseCpaCapabilities(value: unknown): ModelCatalogEntry['cpaCapabilities'] {
    if (!isRecord(value) || typeof value.web_search !== 'boolean') return undefined
    return { webSearch: value.web_search }
}

function parsePersistentTurnBudget(value: unknown): ModelPersistentTurnBudget | undefined {
    if (!isRecord(value)) return undefined
    const instructions = typeof value.instructions === 'string' ? value.instructions.trim() : ''
    const deadlineTemplate =
        typeof value.deadline_template === 'string' ? value.deadline_template.trim() : ''
    const maxU32Seconds = 0xffff_ffff
    const budgetSeconds =
        typeof value.budget_seconds === 'number' &&
        Number.isInteger(value.budget_seconds) &&
        value.budget_seconds > 0 &&
        value.budget_seconds <= maxU32Seconds
            ? value.budget_seconds
            : 0
    const rawRefresh = value.refresh_interval_seconds
    const refreshValid =
        rawRefresh === undefined ||
        rawRefresh === null ||
        (typeof rawRefresh === 'number' &&
            Number.isInteger(rawRefresh) &&
            rawRefresh >= 0 &&
            rawRefresh <= maxU32Seconds)
    const refreshIntervalSeconds =
        typeof rawRefresh === 'number' &&
        Number.isInteger(rawRefresh) &&
        rawRefresh >= 0 &&
        rawRefresh <= maxU32Seconds
            ? rawRefresh
            : 0

    if (
        !instructions ||
        !deadlineTemplate ||
        !/\{\{\s*deadline\s*\}\}/.test(deadlineTemplate) ||
        budgetSeconds <= 0 ||
        !refreshValid
    ) {
        return undefined
    }

    return {
        instructions,
        deadlineTemplate,
        budgetSeconds,
        refreshIntervalSeconds,
    }
}

function parsePersistentConfig(
    modelMessages: unknown,
    hasPersistentLevel: boolean,
): ModelPersistentConfig | undefined {
    if (!isRecord(modelMessages)) {
        return hasPersistentLevel ? { turnBudget: null } : undefined
    }
    const instructions =
        typeof modelMessages.persistent_instructions === 'string'
            ? modelMessages.persistent_instructions
            : undefined
    const hasTurnBudgetField = Object.prototype.hasOwnProperty.call(
        modelMessages,
        'persistent_turn_budget',
    )
    let turnBudget: ModelPersistentTurnBudget | null | undefined
    if (hasTurnBudgetField) {
        turnBudget = parsePersistentTurnBudget(modelMessages.persistent_turn_budget) ?? null
    } else if (hasPersistentLevel || instructions !== undefined) {
        turnBudget = null
    }
    if (instructions === undefined && turnBudget === undefined) {
        return undefined
    }
    return {
        ...(instructions !== undefined ? { instructions } : {}),
        ...(turnBudget !== undefined ? { turnBudget } : {}),
    }
}

function reasoningOptions(value: unknown): readonly ModelReasoningOption[] {
    if (!Array.isArray(value)) return []

    const options = new Map<string, ModelReasoningOption>()
    for (const item of value) {
        const rawEffort = typeof item === 'string'
            ? item
            : isRecord(item) && typeof item.effort === 'string'
                ? item.effort
                : undefined
        const effort = rawEffort?.trim()
        if (!effort) continue

        const normalizedEffort = effort.toLowerCase()
        const id = CANONICAL_EFFORT_ALIASES.get(normalizedEffort) ?? normalizedEffort
        if (isHiddenReasoningLevel(id) || options.has(id)) continue

        const option: ModelReasoningOption = {
            id,
            requestValue: effort,
        }
        const labelKey = REASONING_LABEL_KEYS.get(id)
        if (labelKey) {
            option.labelKey = labelKey
        } else {
            option.fallbackLabel = effort
        }
        if (isRecord(item) && typeof item.description === 'string' && item.description.trim()) {
            option.description = item.description.trim()
        }
        options.set(id, option)
    }

    return [...options.values()].sort((left, right) => {
        const leftIndex = CANONICAL_REASONING_ORDER.indexOf(
            left.id as (typeof CANONICAL_REASONING_ORDER)[number],
        )
        const rightIndex = CANONICAL_REASONING_ORDER.indexOf(
            right.id as (typeof CANONICAL_REASONING_ORDER)[number],
        )
        const leftRank = leftIndex === -1 ? CANONICAL_REASONING_ORDER.length : leftIndex
        const rightRank = rightIndex === -1 ? CANONICAL_REASONING_ORDER.length : rightIndex
        return leftRank - rightRank
    })
}

export function normalizeModelsUrl(baseUrl: string): string {
    const candidate = /^\w[\w+.-]*:\/\//i.test(baseUrl.trim())
        ? baseUrl.trim()
        : `http://${baseUrl.trim()}`
    const url = new URL(candidate)
    let rootPath = url.pathname.replace(/\/+$/, '')
    for (const suffix of ['/backend-api', '/v1']) {
        if (rootPath === suffix || rootPath.endsWith(suffix)) {
            rootPath = rootPath.slice(0, -suffix.length)
            break
        }
    }
    url.pathname = `${rootPath}/v1/models`.replace(/^\/\//, '/')
    url.search = ''
    url.searchParams.set('client_version', 'cpa')
    url.hash = ''
    return url.toString()
}

export function parseModelCatalog(payload: unknown): readonly ModelCatalogEntry[] {
    let rawModels: unknown[]
    if (Array.isArray(payload)) {
        rawModels = payload
    } else if (isRecord(payload) && Array.isArray(payload.models)) {
        rawModels = payload.models
    } else if (isRecord(payload) && Array.isArray(payload.data)) {
        rawModels = payload.data
    } else {
        throw new ModelCatalogFormatError('Invalid model catalog format')
    }

    return rawModels.flatMap((rawModel): ModelCatalogEntry[] => {
        if (!isRecord(rawModel) || rawModel.visibility === 'hide') return []
        const id = firstNonBlankString(rawModel.slug, rawModel.id)
        if (!id) return []
        const label = firstNonBlankString(rawModel.display_name, rawModel.name) ?? id
        const description = firstNonBlankString(rawModel.description, rawModel.summary)
        const cpaCapabilities = parseCpaCapabilities(rawModel.cpa_capabilities)
        const parsedReasoningLevels = reasoningOptions(rawModel.supported_reasoning_levels)
        const hasPersistentLevel = parsedReasoningLevels.some(
            (level) => level.id === 'persistent' || level.requestValue === 'persistent',
        )
        const persistentConfig = parsePersistentConfig(rawModel.model_messages, hasPersistentLevel)
        return [{
            id,
            label,
            ...(description ? { description } : {}),
            ...(cpaCapabilities ? { cpaCapabilities } : {}),
            ...(persistentConfig ? { persistentConfig } : {}),
            supportsFast: Array.isArray(rawModel.service_tiers) && rawModel.service_tiers.length > 0,
            reasoningLevels: parsedReasoningLevels,
            input: parseInputModalities(rawModel.input_modalities),
            contextWindow: positiveNumber(
                rawModel.context_window,
                positiveNumber(rawModel.max_context_window, 128_000),
            ),
            maxTokens: positiveNumber(rawModel.max_tokens, 16_384),
        }]
    })
}
