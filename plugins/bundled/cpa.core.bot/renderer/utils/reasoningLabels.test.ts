import { describe, expect, it } from 'vitest'
import type { ModelCatalogEntry } from '@cpa/plugin-api'
import {
    formatBotReasoningEffortLabel,
    formatBotReasoningOptionLabel,
    pickDefaultBotReasoningId,
} from './reasoningLabels.js'

const zhMap: Record<string, string> = {
    'composer.reasoning.low': '低',
    'composer.reasoning.high': '高',
    'composer.reasoning.persistent': '持久',
}

const tZh = (key: string, options?: { defaultValue?: string }) =>
    zhMap[key] ?? options?.defaultValue ?? key

describe('bot reasoningLabels', () => {
    it('localizes persistent option labels even when legacy cached catalog omits labelKey', () => {
        expect(
            formatBotReasoningOptionLabel({ id: 'persistent' }, tZh),
        ).toBe('持久')
        expect(
            formatBotReasoningOptionLabel(
                { id: 'persistent', labelKey: 'composer.reasoning.persistent' },
                tZh,
            ),
        ).toBe('持久')
    })

    it('localizes titlebar reasoningEffort badge for persistent and standard levels', () => {
        const legacyModel: ModelCatalogEntry = {
            id: 'gpt-6.3-astra',
            label: 'GPT-6.3-Astra',
            supportsFast: true,
            reasoningLevels: [{ id: 'low', requestValue: 'low' }, { id: 'persistent', requestValue: 'persistent' }],
            input: ['text'],
            contextWindow: 272_000,
            maxTokens: 32_768,
        }
        expect(formatBotReasoningEffortLabel('persistent', legacyModel, tZh)).toBe('持久')
        expect(formatBotReasoningEffortLabel('persistent', undefined, tZh)).toBe('持久')
    })

    it('avoids auto-defaulting new bots to persistent when non-persistent levels exist', () => {
        expect(
            pickDefaultBotReasoningId([
                { id: 'persistent', requestValue: 'persistent' },
                { id: 'medium', requestValue: 'medium' },
            ]),
        ).toBe('medium')
        expect(
            pickDefaultBotReasoningId([{ id: 'persistent', requestValue: 'persistent' }]),
        ).toBe('persistent')
    })
})
