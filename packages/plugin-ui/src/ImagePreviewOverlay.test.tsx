import { StrictMode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ImagePreviewOverlay } from './ImagePreviewOverlay.js'
import { WorkspaceVisibilityProvider } from './WorkspaceVisibility.js'

describe('ImagePreviewOverlay', () => {
    it('renders into document.body, focuses close button, and closes on Escape or backdrop mousedown', () => {
        const onClose = vi.fn()
        render(
            <ImagePreviewOverlay
                src="data:image/png;base64,aW1nMQ=="
                alt="diagram.png"
                onClose={onClose}
                testId="custom-preview"
            />,
        )

        const dialog = screen.getByTestId('custom-preview')
        expect(dialog.parentElement).toBe(document.body)
        expect(dialog.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,aW1nMQ==')

        const closeButton = screen.getByRole('button', { name: 'Close preview' })
        expect(closeButton).toHaveFocus()

        fireEvent.keyDown(window, { key: 'Escape' })
        expect(onClose).toHaveBeenCalledTimes(1)

        fireEvent.mouseDown(dialog)
        expect(onClose).toHaveBeenCalledTimes(2)
    })

    it('supports zoom controls, wheel zoom, double-click zoom toggle, and keyboard shortcuts', () => {
        render(
            <ImagePreviewOverlay
                src="data:image/png;base64,aW1nMQ=="
                alt="photo.png"
                onClose={() => undefined}
            />,
        )

        const resetBtn = screen.getByTestId('image-preview-zoom-reset')
        const zoomInBtn = screen.getByTestId('image-preview-zoom-in')
        const zoomOutBtn = screen.getByTestId('image-preview-zoom-out')
        const img = screen.getByAltText('photo.png')

        expect(resetBtn).toHaveTextContent('100%')

        fireEvent.click(zoomInBtn)
        expect(resetBtn).toHaveTextContent('125%')
        expect(img.style.transform).toContain('scale(1.25)')

        fireEvent.wheel(screen.getByTestId('image-preview-overlay'), { deltaY: -100 })
        expect(resetBtn).toHaveTextContent('150%')

        fireEvent.keyDown(window, { key: '-' })
        expect(resetBtn).toHaveTextContent('125%')

        fireEvent.click(resetBtn)
        expect(resetBtn).toHaveTextContent('100%')
        expect(img.style.transform).toBe('')

        fireEvent.doubleClick(img)
        expect(resetBtn).toHaveTextContent('200%')

        fireEvent.doubleClick(img)
        expect(resetBtn).toHaveTextContent('100%')

        fireEvent.click(zoomOutBtn)
        expect(resetBtn).toHaveTextContent('75%')

        fireEvent.keyDown(window, { key: '0' })
        expect(resetBtn).toHaveTextContent('100%')
    })

    it('navigates across multiple images with buttons and arrow keys while resetting zoom', () => {
        const onIndexChange = vi.fn()
        render(
            <ImagePreviewOverlay
                images={[
                    { src: 'data:image/png;base64,MQ==', alt: 'Image 1' },
                    { src: 'data:image/jpeg;base64,Mg==', alt: 'Image 2' },
                    { src: 'data:image/webp;base64,Mw==', alt: 'Image 3' },
                ]}
                initialIndex={1}
                onIndexChange={onIndexChange}
                onClose={() => undefined}
            />,
        )

        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 3')
        expect(screen.getByRole('img', { name: 'Image 2' })).toHaveAttribute(
            'src',
            'data:image/jpeg;base64,Mg==',
        )

        fireEvent.click(screen.getByTestId('image-preview-zoom-in'))
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('125%')

        fireEvent.click(screen.getByTestId('image-preview-next'))
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('3 / 3')
        expect(screen.getByRole('img', { name: 'Image 3' })).toBeInTheDocument()
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('100%')
        expect(onIndexChange).toHaveBeenCalledWith(2)

        fireEvent.keyDown(window, { key: 'ArrowRight' })
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('1 / 3')
        expect(screen.getByRole('img', { name: 'Image 1' })).toBeInTheDocument()

        fireEvent.keyDown(window, { key: 'ArrowLeft' })
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('3 / 3')
    })

    it('traps Tab and Shift+Tab inside the dialog and closes when workspace becomes hidden', () => {
        const onClose = vi.fn()
        const outsideButton = document.createElement('button')
        outsideButton.textContent = 'outside'
        document.body.appendChild(outsideButton)

        try {
            const { rerender } = render(
                <WorkspaceVisibilityProvider visible={true}>
                    <ImagePreviewOverlay
                        src="data:image/png;base64,aW1nMQ=="
                        alt="trapped.png"
                        onClose={onClose}
                    />
                </WorkspaceVisibilityProvider>,
            )

            const dialog = screen.getByTestId('image-preview-overlay')
            outsideButton.focus()
            // focusin listener immediately redirects out-of-dialog focus back inside the modal.
            expect(dialog.contains(document.activeElement)).toBe(true)
            expect(document.activeElement).not.toBe(outsideButton)

            fireEvent.keyDown(window, { key: 'Tab' })
            expect(dialog.contains(document.activeElement)).toBe(true)

            fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
            expect(dialog.contains(document.activeElement)).toBe(true)

            rerender(
                <WorkspaceVisibilityProvider visible={false}>
                    <ImagePreviewOverlay
                        src="data:image/png;base64,aW1nMQ=="
                        alt="trapped.png"
                        onClose={onClose}
                    />
                </WorkspaceVisibilityProvider>,
            )
            expect(onClose).toHaveBeenCalledTimes(1)
            expect(screen.queryByTestId('image-preview-overlay')).not.toBeInTheDocument()
        } finally {
            outsideButton.remove()
        }
    })

    it('preserves active image when gallery appends items and resets transform when replaced', () => {
        const { rerender } = render(
            <ImagePreviewOverlay
                images={[
                    { id: 'a', src: 'data:image/png;base64,QQ==', alt: 'A' },
                    { id: 'b', src: 'data:image/png;base64,Qg==', alt: 'B' },
                ]}
                initialIndex={0}
                onClose={() => undefined}
            />,
        )

        fireEvent.click(screen.getByTestId('image-preview-next'))
        expect(screen.getByRole('img', { name: 'B' })).toBeInTheDocument()

        // Appending a third image must keep B active instead of jumping back to A.
        rerender(
            <ImagePreviewOverlay
                images={[
                    { id: 'a', src: 'data:image/png;base64,QQ==', alt: 'A' },
                    { id: 'b', src: 'data:image/png;base64,Qg==', alt: 'B' },
                    { id: 'c', src: 'data:image/png;base64,Qw==', alt: 'C' },
                ]}
                initialIndex={0}
                onClose={() => undefined}
            />,
        )
        expect(screen.getByRole('img', { name: 'B' })).toBeInTheDocument()
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 3')

        // Zoom in on B, apply touch-none, then replace B with a different image at the same count.
        fireEvent.click(screen.getByTestId('image-preview-zoom-in'))
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('125%')
        expect(screen.getByRole('img', { name: 'B' })).toHaveClass('touch-none')

        rerender(
            <ImagePreviewOverlay
                images={[
                    { id: 'a', src: 'data:image/png;base64,QQ==', alt: 'A' },
                    { id: 'd', src: 'data:image/png;base64,RA==', alt: 'D' },
                    { id: 'c', src: 'data:image/png;base64,Qw==', alt: 'C' },
                ]}
                initialIndex={0}
                onClose={() => undefined}
            />,
        )
        expect(screen.getByRole('img', { name: 'D' })).toBeInTheDocument()
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('100%')
        expect(screen.getByRole('img', { name: 'D' })).not.toHaveClass('touch-none')
    })

    it('does not intercept browser modifier shortcuts like Ctrl+0, Meta+0, or Alt+Arrow', () => {
        render(
            <ImagePreviewOverlay
                images={[
                    { src: 'data:image/png;base64,MQ==', alt: 'Image 1' },
                    { src: 'data:image/png;base64,Mg==', alt: 'Image 2' },
                ]}
                initialIndex={0}
                onClose={() => undefined}
            />,
        )

        fireEvent.click(screen.getByTestId('image-preview-zoom-in'))
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('125%')

        const ctrlZero = new KeyboardEvent('keydown', { key: '0', ctrlKey: true, cancelable: true })
        window.dispatchEvent(ctrlZero)
        expect(ctrlZero.defaultPrevented).toBe(false)
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('125%')

        const metaPlus = new KeyboardEvent('keydown', { key: '=', metaKey: true, cancelable: true })
        window.dispatchEvent(metaPlus)
        expect(metaPlus.defaultPrevented).toBe(false)
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('125%')

        const altRight = new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, cancelable: true })
        window.dispatchEvent(altRight)
        expect(altRight.defaultPrevented).toBe(false)
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('1 / 2')
    })

    it('preserves zoom level when gallery items reorder while keeping the same image active', () => {
        const { rerender } = render(
            <ImagePreviewOverlay
                images={[
                    { id: 'a', src: 'data:image/png;base64,QQ==', alt: 'A' },
                    { id: 'b', src: 'data:image/png;base64,Qg==', alt: 'B' },
                    { id: 'c', src: 'data:image/png;base64,Qw==', alt: 'C' },
                ]}
                initialIndex={1}
                onClose={() => undefined}
            />,
        )

        fireEvent.click(screen.getByTestId('image-preview-zoom-in'))
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('125%')
        expect(screen.getByRole('img', { name: 'B' })).toBeInTheDocument()

        rerender(
            <ImagePreviewOverlay
                images={[
                    { id: 'c', src: 'data:image/png;base64,Qw==', alt: 'C' },
                    { id: 'a', src: 'data:image/png;base64,QQ==', alt: 'A' },
                    { id: 'b', src: 'data:image/png;base64,Qg==', alt: 'B' },
                ]}
                initialIndex={1}
                onClose={() => undefined}
            />,
        )
        expect(screen.getByRole('img', { name: 'B' })).toBeInTheDocument()
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('3 / 3')
        expect(screen.getByTestId('image-preview-zoom-reset')).toHaveTextContent('125%')
    })

    it('keeps the selected slot for duplicate src items without ids and notifies onIndexChange once in StrictMode', () => {
        const onIndexChange = vi.fn()
        render(
            <StrictMode>
                <ImagePreviewOverlay
                    images={[
                        { src: 'data:image/png;base64,RFVQ', alt: 'Dup 1' },
                        { src: 'data:image/png;base64,RFVQ', alt: 'Dup 2' },
                    ]}
                    initialIndex={1}
                    onIndexChange={onIndexChange}
                    onClose={() => undefined}
                />
            </StrictMode>,
        )

        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 2')
        expect(screen.getByRole('img', { name: 'Dup 2' })).toBeInTheDocument()

        fireEvent.click(screen.getByTestId('image-preview-next'))
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('1 / 2')
        expect(onIndexChange).toHaveBeenCalledTimes(1)
        expect(onIndexChange).toHaveBeenCalledWith(0)
    })

    it('handles NaN initialIndex safely and notifies onIndexChange when gallery shrinks below initialIndex', () => {
        const onIndexChange = vi.fn()
        const { rerender } = render(
            <ImagePreviewOverlay
                images={[
                    { id: 'a', src: 'data:image/png;base64,QQ==', alt: 'A' },
                    { id: 'b', src: 'data:image/png;base64,Qg==', alt: 'B' },
                    { id: 'c', src: 'data:image/png;base64,Qw==', alt: 'C' },
                ]}
                initialIndex={Number.NaN}
                onIndexChange={onIndexChange}
                onClose={() => undefined}
            />,
        )
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('1 / 3')

        rerender(
            <ImagePreviewOverlay
                images={[
                    { id: 'a', src: 'data:image/png;base64,QQ==', alt: 'A' },
                    { id: 'b', src: 'data:image/png;base64,Qg==', alt: 'B' },
                    { id: 'c', src: 'data:image/png;base64,Qw==', alt: 'C' },
                ]}
                initialIndex={2}
                onIndexChange={onIndexChange}
                onClose={() => undefined}
            />,
        )
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('3 / 3')
        expect(onIndexChange).not.toHaveBeenCalled()

        // Shrinking from [A, B, C] to [A, B] while initialIndex remains 2 must clamp to B and notify onIndexChange(1).
        rerender(
            <ImagePreviewOverlay
                images={[
                    { id: 'a', src: 'data:image/png;base64,QQ==', alt: 'A' },
                    { id: 'b', src: 'data:image/png;base64,Qg==', alt: 'B' },
                ]}
                initialIndex={2}
                onIndexChange={onIndexChange}
                onClose={() => undefined}
            />,
        )
        expect(screen.getByRole('img', { name: 'B' })).toBeInTheDocument()
        expect(screen.getByTestId('image-preview-counter')).toHaveTextContent('2 / 2')
        expect(onIndexChange).toHaveBeenCalledTimes(1)
        expect(onIndexChange).toHaveBeenCalledWith(1)
    })
})
