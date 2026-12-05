import { useEffect, useMemo, useState } from 'react'
import { cn, ImagePreviewOverlay, useHostServices, useTranslation, PluginSurface, type PreviewImageItem } from '@cpa/plugin-ui'

const SAFE_EXEC_IMAGE_MIME = /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i
const SAFE_EXEC_IMAGE_DATA_URL = /^data:image\/(png|jpe?g|gif|webp|bmp|avif);base64,/i

function isRenderableExecImage(image: any): boolean {
    if (!image || typeof image.data !== 'string' || image.data.length === 0) return false
    if (image.data.startsWith('data:')) {
        return SAFE_EXEC_IMAGE_DATA_URL.test(image.data)
    }
    return typeof image.mimeType === 'string' && SAFE_EXEC_IMAGE_MIME.test(image.mimeType)
}

function toExecImageSrc(image: { mimeType: string; data: string }): string {
    if (image.data.startsWith('data:')) return image.data
    return `data:${image.mimeType};base64,${image.data}`
}

function normalizeToolCallId(id?: string): string {
    if (!id) return ''
    return id.split('|', 1)[0] ?? id
}

function findOverlay(toolOverlays: Readonly<Record<string, any>> | undefined, id?: string): any {
    if (!toolOverlays || !id) return undefined
    const normalized = normalizeToolCallId(id)
    return (
        toolOverlays[id] ??
        toolOverlays[normalized] ??
        toolOverlays['call_' + normalized] ??
        Object.values(toolOverlays).find((item: any) => normalizeToolCallId(item?.toolCallId || '') === normalized)
    )
}

function mergeDetails(canonical: Record<string, any> | undefined, live: Record<string, any> | undefined): Record<string, any> {
    const base = canonical ?? {}
    const current = live ?? {}
    return {
        ...base,
        ...current,
        nestedTools: Array.isArray(current.nestedTools) ? current.nestedTools : base.nestedTools,
    }
}

export function ExecToolCard(props: any) {
    const services = useHostServices()
    const { t } = useTranslation()
    const [previewImageId, setPreviewImageId] = useState<string | null>(null)
    const part = props.part ?? props.value ?? {}
    const overlay = findOverlay(props.toolOverlays, part.id)
    const details = mergeDetails(props.details ?? part.details, overlay?.details)
    const result = part.result ?? overlay?.partialOutput ?? props.partialOutput ?? ''
    const status = details.status ?? (/\bterminated\b/.test(result) ? 'terminated' : /\byielded\b/.test(result) ? 'yielded' : /\bmissing\b|\bfailed\b/.test(result) ? 'failed' : part.status === 'done' ? 'completed' : part.status === 'error' ? 'failed' : 'running')
    const nested = Array.isArray(details.nestedTools) ? details.nestedTools : []
    const images = props.resultImages ?? part.resultImages ?? overlay?.resultImages ?? []
    const previewItems = useMemo<PreviewImageItem[]>(() => {
        const seen = new Map<string, number>()
        return (Array.isArray(images) ? images : [])
            .filter((image: any) => isRenderableExecImage(image))
            .map((image: any) => {
                const src = toExecImageSrc(image)
                const label = image.alt ?? t('codeMode.image')
                const baseKey = `${src}|${label}`
                const count = seen.get(baseKey) ?? 0
                seen.set(baseKey, count + 1)
                return {
                    id: `${baseKey}#${count}`,
                    src,
                    alt: label,
                    caption: label,
                }
            })
    }, [images, t])
    const previewIndex = previewImageId
        ? previewItems.findIndex((item) => item.id === previewImageId)
        : -1
    useEffect(() => {
        if (previewImageId !== null && previewIndex === -1) {
            setPreviewImageId(null)
        }
    }, [previewImageId, previewIndex])
    return <article className="space-y-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 font-[inherit] text-[var(--text-primary)]">
        <header className="flex gap-2"><span>{t(part.name === 'wait' ? 'codeMode.waitTitle' : 'codeMode.execTitle')}</span><span className="text-[var(--text-muted)]">{t(`codeMode.status.${status}`)}</span></header>
        {part.name === 'wait' ? <p>{part.args?.cell_id} {part.args?.terminate ? t('codeMode.terminate') : ''}</p> : <pre className="overflow-auto whitespace-pre-wrap font-mono">{part.args?.source ?? ''}</pre>}
        {details.cellId && <p className="text-[var(--text-secondary)]">cell_id: {details.cellId}</p>}
        {result && <pre className="overflow-auto whitespace-pre-wrap font-mono">{result}</pre>}
        {previewItems.length > 0 && (
            <div className="flex flex-wrap gap-2" data-testid="exec-result-images">
                {previewItems.map((item, index) => (
                    <button
                        key={index}
                        type="button"
                        title={t('message.previewImage', { defaultValue: 'View image' })}
                        aria-label={t('message.previewImage', { defaultValue: 'View image' })}
                        onClick={() => setPreviewImageId(item.id ?? null)}
                        data-testid="exec-result-image"
                        className={cn(
                            'block max-w-full shrink-0 cursor-zoom-in overflow-hidden rounded-md',
                            'border border-[var(--border-subtle)] bg-[var(--bg-elevated)]',
                            'transition-opacity hover:opacity-90',
                            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                        )}
                    >
                        <img className="block max-h-40 max-w-full object-contain select-none" draggable={false} src={item.src} alt={item.alt} />
                    </button>
                ))}
            </div>
        )}
        {previewIndex >= 0 && (
            <ImagePreviewOverlay
                images={previewItems}
                initialIndex={previewIndex}
                onIndexChange={(nextIndex) => setPreviewImageId(previewItems[nextIndex]?.id ?? null)}
                onClose={() => setPreviewImageId(null)}
                testId="tool-image-preview"
            />
        )}
        {nested.length > 0 && <details open={nested.some((item: any) => item.status === 'awaiting_approval')}>
            <summary>{t('codeMode.nestedTools')} ({nested.length})</summary>
            <div className="ml-4 space-y-2 border-l border-[var(--border-subtle)] pl-3">
                {nested.map((value: any) => {
                    const renderer = services?.rendererContributions?.selectChatRenderer?.(value, { target: 'part' })
                    if (!renderer) return <pre key={value.id} className="whitespace-pre-wrap font-mono">{value.name}: {value.result ?? value.status}</pre>
                    const Component = renderer.component
                    return <PluginSurface key={value.id} pluginId={renderer.pluginId ?? 'unknown'} contributionId={renderer.id}>
                        <Component {...props} part={value} value={value} details={value.details} resultImages={value.resultImages} partialOutput={undefined} statusOverride={value.status} />
                    </PluginSurface>
                })}
            </div>
        </details>}
        {details.nestedToolsTruncated && <p className="text-[var(--text-muted)]">{t('codeMode.nestedToolsTruncated')}</p>}
    </article>
}
