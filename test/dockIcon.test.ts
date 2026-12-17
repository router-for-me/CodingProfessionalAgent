import { describe, expect, it, vi } from 'vitest'
import {
    applyMacDockIconIfNeeded,
    shouldOverrideMacDockIcon,
} from '../src/main/utils/dockIcon.js'

describe('macOS Dock icon runtime override policy', () => {
    it('does not override Dock icon for packaged production macOS apps', () => {
        expect(
            shouldOverrideMacDockIcon({
                platform: 'darwin',
                isPackaged: true,
                isDev: false,
            }),
        ).toBe(false)
    })

    it('overrides Dock icon for unpackaged or dev macOS runs', () => {
        expect(
            shouldOverrideMacDockIcon({
                platform: 'darwin',
                isPackaged: false,
                isDev: true,
            }),
        ).toBe(true)

        expect(
            shouldOverrideMacDockIcon({
                platform: 'darwin',
                isPackaged: false,
                isDev: false,
            }),
        ).toBe(true)

        expect(
            shouldOverrideMacDockIcon({
                platform: 'darwin',
                isPackaged: true,
                isDev: true,
            }),
        ).toBe(true)
    })

    it('never overrides Dock icon on non-macOS platforms', () => {
        expect(
            shouldOverrideMacDockIcon({
                platform: 'win32',
                isPackaged: false,
                isDev: true,
            }),
        ).toBe(false)

        expect(
            shouldOverrideMacDockIcon({
                platform: 'linux',
                isPackaged: false,
                isDev: true,
            }),
        ).toBe(false)
    })

    it('skips loading and setting Dock icon for packaged macOS apps', () => {
        const dock = { setIcon: vi.fn() }
        const getIcon = vi.fn(() => ({ isEmpty: () => false }) as any)

        const applied = applyMacDockIconIfNeeded(dock, getIcon, {
            platform: 'darwin',
            isPackaged: true,
            isDev: false,
        })

        expect(applied).toBe(false)
        expect(getIcon).not.toHaveBeenCalled()
        expect(dock.setIcon).not.toHaveBeenCalled()
    })

    it('applies Dock icon in unpackaged macOS dev mode when icon is non-empty', () => {
        const mockIcon = { isEmpty: () => false } as any
        const dock = { setIcon: vi.fn() }
        const getIcon = vi.fn(() => mockIcon)

        const applied = applyMacDockIconIfNeeded(dock, getIcon, {
            platform: 'darwin',
            isPackaged: false,
            isDev: true,
        })

        expect(applied).toBe(true)
        expect(getIcon).toHaveBeenCalledTimes(1)
        expect(dock.setIcon).toHaveBeenCalledWith(mockIcon)
    })

    it('does not invoke dock.setIcon when icon is empty or undefined', () => {
        const dock = { setIcon: vi.fn() }

        expect(
            applyMacDockIconIfNeeded(dock, () => undefined, {
                platform: 'darwin',
                isPackaged: false,
                isDev: true,
            }),
        ).toBe(false)

        expect(
            applyMacDockIconIfNeeded(dock, () => ({ isEmpty: () => true }) as any, {
                platform: 'darwin',
                isPackaged: false,
                isDev: true,
            }),
        ).toBe(false)

        expect(dock.setIcon).not.toHaveBeenCalled()
    })
})
