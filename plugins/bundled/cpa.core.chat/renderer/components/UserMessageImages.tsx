import { memo, useEffect, useMemo, useState } from 'react'
import { cn, ImagePreviewOverlay, useTranslation, type PreviewImageItem } from '@cpa/plugin-ui'
import type { DisplayMessageImage } from '../types.js'

/** Image formats the composer sends to the model; anything else is not rendered. */
const PREVIEWABLE_IMAGE_MIME = /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i

/** Keeps the images of a user prompt that can be shown as data: URLs (bare base64 data). */
export function previewableUserImages(images: unknown): DisplayMessageImage[] {
    if (!Array.isArray(images)) return []
    return images.filter(
        (image): image is DisplayMessageImage =>
            Boolean(image) &&
            typeof image.data === 'string' &&
            image.data.length > 0 &&
            !image.data.startsWith('data:') &&
            typeof image.mimeType === 'string' &&
            PREVIEWABLE_IMAGE_MIME.test(image.mimeType),
    )
}

function toImageSrc(image: DisplayMessageImage): string {
    return 'data:' + image.mimeType + ';base64,' + image.data
}

/** Projections recreate the image objects; the (immutable) base64 data decides whether they changed. */
function sameImages(
    previous: readonly DisplayMessageImage[],
    next: readonly DisplayMessageImage[],
): boolean {
    if (previous === next) return true
    if (previous.length !== next.length) return false
    return previous.every(
        (image, index) =>
            image.mimeType === next[index]?.mimeType && image.data === next[index]?.data,
    )
}

/**
 * Thumbnails of the images sent with a user prompt. A single image keeps its aspect ratio;
 * several images are shown as square tiles. Clicking a thumbnail opens an enlarged lightbox preview.
 */
export const UserMessageImages = memo(
    function UserMessageImages(props: {
        images: readonly DisplayMessageImage[]
        className?: string
    }) {
        const { images, className } = props
        const { t } = useTranslation()
        const [previewImageId, setPreviewImageId] = useState<string | null>(null)
        // Built once per image set, so re-renders do not copy the base64 data again.
        const sources = useMemo(() => images.map(toImageSrc), [images])
        const single = images.length === 1
        const imageAlt = (index: number) =>
            t('message.imageAlt', { index: index + 1, defaultValue: 'Image ' + (index + 1) })
        const previewItems = useMemo<PreviewImageItem[]>(() => {
            const seen = new Map<string, number>()
            return sources.map((src, index) => {
                const count = seen.get(src) ?? 0
                seen.set(src, count + 1)
                return {
                    id: `${src}#${count}`,
                    src,
                    alt: t('message.imageAlt', {
                        index: index + 1,
                        defaultValue: 'Image ' + (index + 1),
                    }),
                }
            })
        }, [sources, t])

        const previewIndex = previewImageId
            ? previewItems.findIndex((item) => item.id === previewImageId)
            : -1
        useEffect(() => {
            if (previewImageId !== null && previewIndex === -1) {
                setPreviewImageId(null)
            }
        }, [previewImageId, previewIndex])

        return (
            <>
                <div
                    className={cn('flex max-w-full flex-wrap justify-end gap-2', className)}
                    data-testid="user-message-images"
                >
                    {previewItems.map((item, index) => (
                        <button
                            key={item.id ?? index}
                            type="button"
                            title={t('message.previewImage', { defaultValue: 'View image' })}
                            aria-label={t('message.previewImage', { defaultValue: 'View image' })}
                            onClick={() => setPreviewImageId(item.id ?? null)}
                            className={cn(
                                'block max-w-full shrink-0 cursor-zoom-in overflow-hidden rounded-[var(--radius-card)]',
                                'border border-[var(--border-subtle)] bg-[var(--bg-card)]',
                                'transition-opacity hover:opacity-90',
                                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]/40',
                            )}
                            data-testid="user-message-image"
                        >
                            <img
                                src={item.src}
                                alt={imageAlt(index)}
                                draggable={false}
                                className={cn(
                                    'block select-none',
                                    single
                                        ? 'max-h-64 max-w-full object-contain'
                                        : 'size-28 object-cover object-center',
                                )}
                            />
                        </button>
                    ))}
                </div>
                {previewIndex >= 0 ? (
                    <ImagePreviewOverlay
                        images={previewItems}
                        initialIndex={previewIndex}
                        onIndexChange={(nextIndex) =>
                            setPreviewImageId(previewItems[nextIndex]?.id ?? null)
                        }
                        onClose={() => setPreviewImageId(null)}
                        testId="user-image-preview"
                    />
                ) : null}
            </>
        )
    },
    (previous, next) =>
        previous.className === next.className && sameImages(previous.images, next.images),
)
