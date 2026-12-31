import { FileText, RotateCw, useTranslation } from '@cpa/plugin-ui'

export function TurnActivityStatus({ kind }: { kind: 'building-system-prompt' | 'retrying' }) {
    const { t } = useTranslation()
    const retrying = kind === 'retrying'
    const Icon = retrying ? RotateCw : FileText

    return (
        <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            data-testid={retrying ? 'retry-status' : 'system-prompt-build-status'}
            className="my-2 flex w-fit max-w-full min-w-0 items-center gap-2 rounded-md py-0.5 text-left text-[13px] text-[var(--text-muted)] first:mt-0"
        >
            <Icon className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 truncate animate-text-shimmer">
                {retrying ? t('run.retrying') : t('run.buildingSystemPrompt')}
            </span>
        </div>
    )
}
