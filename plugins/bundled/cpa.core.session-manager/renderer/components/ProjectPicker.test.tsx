import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { useProjectStore } from '@/stores/projectStore'
import { useUiStore } from '@/stores/uiStore'
import { getHostServices } from '@/application/services/createHostServices'
import { WorkspaceVisibilityProvider, setDefaultHostServices } from '@cpa/plugin-ui'
import { ProjectPicker, computeProjectMenuPosition } from './ProjectPicker'

const originalUserAgent = navigator.userAgent

describe('ProjectPicker', () => {
    beforeEach(async () => {
        getHostServices()
        await i18n.changeLanguage('en')
        useProjectStore.setState({ projects: [] })
        useUiStore.setState({ toasts: [] })
    })

    afterEach(() => {
        Object.defineProperty(navigator, 'userAgent', {
            value: originalUserAgent,
            configurable: true,
        })
    })

    it('adds project via native directoryPicker when custom picker is provided', async () => {
        const user = userEvent.setup()
        const onChange = vi.fn()
        const directoryPicker = vi.fn(async () => ({
            name: 'sample-project',
            path: '/workspace/sample-project',
        }))

        render(
            <ProjectPicker
                value={null}
                onChange={onChange}
                directoryPicker={directoryPicker}
            />,
        )

        await user.click(screen.getByRole('button', { name: /Select project/i }))
        await user.click(screen.getByRole('button', { name: /Add project/i }))

        await waitFor(() => {
            expect(useProjectStore.getState().projects).toHaveLength(1)
        })
        const project = useProjectStore.getState().projects[0]!
        expect(directoryPicker).toHaveBeenCalledWith('Select project directory')
        expect(project).toMatchObject({
            name: 'sample-project',
            path: '/workspace/sample-project',
        })
        expect(onChange).toHaveBeenCalledWith(project.id)
    })

    it('does not add project when directory selection is cancelled', async () => {
        const user = userEvent.setup()
        const onChange = vi.fn()

        render(
            <ProjectPicker
                value={null}
                onChange={onChange}
                directoryPicker={async () => null}
            />,
        )

        await user.click(screen.getByRole('button', { name: /Select project/i }))
        await user.click(screen.getByRole('button', { name: /Add project/i }))

        await waitFor(() => {
            expect(screen.getByRole('button', { name: /Select project/i })).toBeEnabled()
        })
        expect(useProjectStore.getState().projects).toEqual([])
        expect(onChange).not.toHaveBeenCalled()
    })

    it('shows error toast when custom directory picker throws', async () => {
        const user = userEvent.setup()

        render(
            <ProjectPicker
                value={null}
                onChange={() => undefined}
                directoryPicker={async () => {
                    throw new Error('dialog error')
                }}
            />,
        )

        await user.click(screen.getByRole('button', { name: /Select project/i }))
        await user.click(screen.getByRole('button', { name: /Add project/i }))

        await waitFor(() => {
            const toasts = useUiStore.getState().toasts
            expect(toasts[toasts.length - 1]?.message).toBe('Could not select project directory')
        })
    })

    it('opens web DirectoryBrowserModal in browser environment and adds selected directory', async () => {
        Object.defineProperty(navigator, 'userAgent', {
            value: 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36',
            configurable: true,
        })

        const mockFileSystem = {
            getRuntimeInfo: vi.fn(async () => ({
                homeDir: '/home/user',
                platform: 'linux',
            })),
            readDir: vi.fn(async () => [
                { name: 'my-web-project', isDirectory: true, isFile: false, isSymlink: false, size: 0, mtime: 0 },
            ]),
        }

        const hostServices = getHostServices()
        setDefaultHostServices({
            ...hostServices,
            fileSystem: {
                ...hostServices.fileSystem,
                ...mockFileSystem,
            },
        } as any)

        const user = userEvent.setup()
        const onChange = vi.fn()

        render(<ProjectPicker value={null} onChange={onChange} />)

        await user.click(screen.getByRole('button', { name: /Select project/i }))
        await user.click(screen.getByRole('button', { name: /Add project/i }))

        // DirectoryBrowserModal should be open in web mode
        expect(await screen.findByRole('dialog')).toBeInTheDocument()
        expect(screen.getByText('my-web-project')).toBeInTheDocument()

        // Select the folder and confirm
        await user.click(screen.getByText('my-web-project'))
        await user.click(screen.getByRole('button', { name: /Select This Directory/i }))

        await waitFor(() => {
            expect(useProjectStore.getState().projects).toHaveLength(1)
        })
        const project = useProjectStore.getState().projects[0]!
        expect(project.name).toBe('my-web-project')
        expect(project.path).toBe('/home/user/my-web-project')
        expect(onChange).toHaveBeenCalledWith(project.id)
    })

    it('opens web DirectoryBrowserModal in browser environment and closes on cancel without adding project', async () => {
        Object.defineProperty(navigator, 'userAgent', {
            value: 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36',
            configurable: true,
        })

        const mockFileSystem = {
            getRuntimeInfo: vi.fn(async () => ({
                homeDir: '/home/user',
                platform: 'linux',
            })),
            readDir: vi.fn(async () => [
                { name: 'my-web-project', isDirectory: true, isFile: false, isSymlink: false, size: 0, mtime: 0 },
            ]),
        }

        const hostServices = getHostServices()
        setDefaultHostServices({
            ...hostServices,
            fileSystem: {
                ...hostServices.fileSystem,
                ...mockFileSystem,
            },
        } as any)

        const user = userEvent.setup()
        const onChange = vi.fn()

        render(<ProjectPicker value={null} onChange={onChange} />)

        await user.click(screen.getByRole('button', { name: /Select project/i }))
        await user.click(screen.getByRole('button', { name: /Add project/i }))

        expect(await screen.findByRole('dialog')).toBeInTheDocument()

        await user.click(screen.getByRole('button', { name: /Cancel/i }))

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(useProjectStore.getState().projects).toHaveLength(0)
        expect(onChange).not.toHaveBeenCalled()
    })

    it('uses leading-normal instead of leading-none to prevent text descenders from being clipped', () => {
        render(<ProjectPicker value={null} onChange={() => undefined} />)
        const trigger = screen.getByRole('button', { name: /Select project/i })
        expect(trigger.className).toContain('leading-normal')
        expect(trigger.className).not.toContain('leading-none')
    })

    it('portals the menu to document.body with z-[70], viewport maxHeight clamping, and scrollable project list', async () => {
        const originalInnerWidth = window.innerWidth
        const originalInnerHeight = window.innerHeight
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 })

        const manyProjects = Array.from({ length: 40 }, (_, index) => ({
            id: `proj-${index + 1}`,
            name: `Project ${index + 1}`,
            path: `/workspace/project-${index + 1}`,
            paths: [`/workspace/project-${index + 1}`],
            pinned: false,
            createdAt: 1000 + index,
            updatedAt: 1000 + index,
        }))
        useProjectStore.setState({ projects: manyProjects })

        const rectSpy = vi
            .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockImplementation(function (this: HTMLElement) {
                if (this.getAttribute('aria-haspopup') === 'listbox') {
                    return {
                        left: 120,
                        right: 260,
                        top: 520,
                        bottom: 548,
                        width: 140,
                        height: 28,
                        x: 120,
                        y: 520,
                        toJSON: () => ({}),
                    } as DOMRect
                }
                return {
                    left: 0,
                    right: 0,
                    top: 0,
                    bottom: 0,
                    width: 0,
                    height: 0,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                } as DOMRect
            })

        try {
            const user = userEvent.setup()
            const onChange = vi.fn()
            const { container } = render(<ProjectPicker value="proj-1" onChange={onChange} />)

            await user.click(screen.getByRole('button', { name: /Select project/i }))

            const listbox = screen.getByRole('listbox')
            expect(listbox.parentElement).toBe(document.body)
            expect(container.contains(listbox)).toBe(false)
            expect(listbox).toHaveClass('fixed', 'z-[70]', 'flex', 'flex-col', 'overflow-hidden')
            expect(listbox.style.left).toBe('120px')
            expect(listbox.style.bottom).toBe('88px')
            // 520 (trigger.top) - 8 (gap) - 8 (viewport gutter) = 504px
            expect(listbox.style.maxHeight).toBe('504px')
            expect(parseInt(listbox.style.maxHeight, 10)).toBeLessThanOrEqual(600 - 16)

            const scrollList = listbox.querySelector('[data-project-picker-list]') as HTMLElement
            expect(scrollList).toBeInTheDocument()
            expect(scrollList).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto')

            const addButton = screen.getByRole('button', { name: /Add project/i })
            expect(scrollList.contains(addButton)).toBe(false)
            expect(listbox.contains(addButton)).toBe(true)

            // Updating viewport height shrinks maxHeight so it never exceeds the main window.
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 360 })
            fireEvent(window, new Event('resize'))
            await waitFor(() => {
                expect(parseInt(listbox.style.maxHeight, 10)).toBeLessThanOrEqual(360 - 16)
            })

            // Selecting an option inside the portaled listbox still works.
            await user.click(screen.getByRole('option', { name: 'Project 40' }))
            expect(onChange).toHaveBeenCalledWith('proj-40')
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
        } finally {
            rectSpy.mockRestore()
            Object.defineProperty(window, 'innerWidth', {
                configurable: true,
                value: originalInnerWidth,
            })
            Object.defineProperty(window, 'innerHeight', {
                configurable: true,
                value: originalInnerHeight,
            })
        }
    })

    it('keeps menu open when interacting with macOS overlay scrollbar host and closes on outside mousedown', async () => {
        useProjectStore.setState({
            projects: [
                {
                    id: 'proj-1',
                    name: 'Alpha',
                    path: '/workspace/alpha',
                    paths: ['/workspace/alpha'],
                    pinned: false,
                    createdAt: 1000,
                    updatedAt: 1000,
                },
            ],
        })

        const scrollbarHost = document.createElement('div')
        scrollbarHost.id = 'cpa-mac-scrollbars-host'
        const scrollbarThumb = document.createElement('div')
        scrollbarHost.appendChild(scrollbarThumb)
        document.body.appendChild(scrollbarHost)

        try {
            const user = userEvent.setup()
            render(<ProjectPicker value={null} onChange={() => undefined} />)

            await user.click(screen.getByRole('button', { name: /Select project/i }))
            expect(screen.getByRole('listbox')).toBeInTheDocument()

            fireEvent.mouseDown(scrollbarThumb)
            expect(screen.getByRole('listbox')).toBeInTheDocument()

            fireEvent.mouseDown(document.body)
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
        } finally {
            scrollbarHost.remove()
        }
    })

    it('hides the portaled menu when workspace is hidden and restores it when visible again', async () => {
        const user = userEvent.setup()
        const { rerender } = render(
            <WorkspaceVisibilityProvider visible={true}>
                <ProjectPicker value={null} onChange={() => undefined} />
            </WorkspaceVisibilityProvider>,
        )

        await user.click(screen.getByRole('button', { name: /Select project/i }))
        expect(screen.getByRole('listbox')).toBeInTheDocument()

        rerender(
            <WorkspaceVisibilityProvider visible={false}>
                <ProjectPicker value={null} onChange={() => undefined} />
            </WorkspaceVisibilityProvider>,
        )
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument()

        rerender(
            <WorkspaceVisibilityProvider visible={true}>
                <ProjectPicker value={null} onChange={() => undefined} />
            </WorkspaceVisibilityProvider>,
        )
        expect(screen.getByRole('listbox')).toBeInTheDocument()
    })
})

describe('computeProjectMenuPosition', () => {
    it('places above trigger and clamps maxHeight within viewport height', () => {
        const pos = computeProjectMenuPosition(
            { left: 200, right: 340, top: 640, bottom: 668, width: 140, height: 28 },
            { innerWidth: 1280, innerHeight: 800 },
        )
        expect(pos.left).toBe(200)
        expect(pos.bottom).toBe(168)
        expect(pos.top).toBeUndefined()
        expect(pos.maxHeight).toBe(624)
        expect(pos.minWidth).toBe(220)
        expect(pos.maxWidth).toBe(1072)
    })

    it('flips below trigger when space above is too small and clamps to viewport height', () => {
        const pos = computeProjectMenuPosition(
            { left: 100, right: 240, top: 60, bottom: 88, width: 140, height: 28 },
            { innerWidth: 1024, innerHeight: 600 },
        )
        expect(pos.top).toBe(96)
        expect(pos.bottom).toBeUndefined()
        expect(pos.maxHeight).toBe(496)
    })

    it('clamps horizontally inside narrow viewports and vertically on very short viewports', () => {
        const pos = computeProjectMenuPosition(
            { left: 180, right: 220, top: 70, bottom: 98, width: 40, height: 28 },
            { innerWidth: 200, innerHeight: 160 },
        )
        expect(pos.left).toBe(8)
        expect(pos.minWidth).toBe(184)
        expect(pos.maxWidth).toBe(184)
        expect(pos.top).toBe(8)
        expect(pos.maxHeight).toBe(144)
    })
})
