import { memo } from 'react'
import { cn, useTranslation } from '@cpa/plugin-ui'

export interface BotProcessingIndicatorProps {
    className?: string
}

/**
 * Three-dot gradient wave indicator shown inside a Bot message bubble while
 * waiting for the first visible background response.
 */
export const BotProcessingIndicator = memo(function BotProcessingIndicator({
    className,
}: BotProcessingIndicatorProps) {
    const { t } = useTranslation()
    const label = t('turn.backgroundProcessing', {
        defaultValue: 'Processing in background',
    })

    return (
        <div
            role="status"
            aria-live="polite"
            aria-label={label}
            title={label}
            data-testid="bot-processing-indicator"
            className={cn('inline-flex h-[22px] items-center gap-1.5 select-none', className)}
        >
            <span
                aria-hidden="true"
                data-testid="bot-processing-dot"
                className="bot-processing-dot bot-processing-dot-1"
            />
            <span
                aria-hidden="true"
                data-testid="bot-processing-dot"
                className="bot-processing-dot bot-processing-dot-2"
            />
            <span
                aria-hidden="true"
                data-testid="bot-processing-dot"
                className="bot-processing-dot bot-processing-dot-3"
            />
            <span className="sr-only">{label}</span>
        </div>
    )
})
