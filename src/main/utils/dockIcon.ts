import type { NativeImage } from 'electron'

export interface MacDockIconPolicyOptions {
    platform?: NodeJS.Platform
    isPackaged?: boolean
    isDev?: boolean
}

export interface DockIconTarget {
    setIcon?: (image: NativeImage) => void
}

/**
 * Determines whether the application should override the macOS Dock icon at runtime
 * via `app.dock.setIcon(...)`.
 *
 * Packaged macOS `.app` bundles already provide their native icon via `Info.plist`
 * (`CFBundleIconFile` -> `icon.icns`), rendered by macOS IconServices with native
 * sizing, shadows, Liquid Glass styling, and system appearance adaptation.
 * Calling `app.dock.setIcon(...)` in a packaged app replaces that bundle icon with
 * a raw bitmap (`NSApp.applicationIconImage`), causing the running Dock icon to
 * differ from the unlaunched Dock icon.
 *
 * Runtime overrides should only run in unpackaged / development sessions where the
 * host executable is the generic `Electron.app` binary.
 */
export function shouldOverrideMacDockIcon(options?: MacDockIconPolicyOptions): boolean {
    const platform = options?.platform ?? process.platform
    if (platform !== 'darwin') {
        return false
    }
    const isPackaged = options?.isPackaged ?? false
    const isDev = options?.isDev ?? !isPackaged
    return !isPackaged || isDev
}

/**
 * Applies a runtime macOS Dock icon only when permitted by the Dock icon policy.
 * Returns true if `dock.setIcon` was invoked.
 */
export function applyMacDockIconIfNeeded(
    dock: DockIconTarget | null | undefined,
    getIcon: () => NativeImage | undefined,
    options?: MacDockIconPolicyOptions,
): boolean {
    if (!dock || typeof dock.setIcon !== 'function') {
        return false
    }
    if (!shouldOverrideMacDockIcon(options)) {
        return false
    }
    const icon = getIcon()
    if (!icon || icon.isEmpty?.()) {
        return false
    }
    dock.setIcon(icon)
    return true
}
