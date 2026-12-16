import * as electron from 'electron'
import * as child_process from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface RelaunchSpawnedProcess {
    on(event: 'error', listener: (err: Error) => void): unknown
    on(event: 'spawn', listener: () => void): unknown
    on(event: string, listener: (...args: any[]) => void): unknown
    unref(): void
}

export interface RelaunchAppOptions {
    platform?: NodeJS.Platform
    isPackaged?: boolean
    execPath?: string
    argv?: readonly string[]
    pid?: number
    env?: NodeJS.ProcessEnv
    existsSync?: (targetPath: string) => boolean
    spawn?: (
        command: string,
        args: readonly string[],
        options: child_process.SpawnOptions,
    ) => RelaunchSpawnedProcess
    fallbackRelaunch?: () => void
}

/**
 * Shell script executed by a detached macOS helper process to wait until both
 * the OS process and LaunchServices registration of the exiting instance have
 * been cleaned up, then relaunch the .app bundle via LaunchServices (/usr/bin/open).
 *
 * Positional arguments:
 *   $1 - Exiting process PID
 *   $2 - Absolute path to the .app bundle
 *   $3 - "1" to launch in background (-g), "0" for foreground
 *   $4.. - Optional CLI arguments forwarded via --args
 */
export const MACOS_RELAUNCH_SCRIPT = [
    'old_pid="$1"',
    'app_path="$2"',
    'background="$3"',
    'shift 3',
    'i=0',
    'while kill -0 "$old_pid" 2>/dev/null; do',
    '    i=$((i + 1))',
    '    if [ "$i" -ge 200 ]; then break; fi',
    '    /bin/sleep 0.05',
    'done',
    'if [ -x /usr/bin/lsappinfo ]; then',
    '    j=0',
    '    while [ -n "$(/usr/bin/lsappinfo find "pid=$old_pid" 2>/dev/null)" ]; do',
    '        j=$((j + 1))',
    '        if [ "$j" -ge 60 ]; then break; fi',
    '        /bin/sleep 0.05',
    '    done',
    'fi',
    '/bin/sleep 0.2',
    'if [ "$background" = "1" ]; then',
    '    if [ "$#" -gt 0 ]; then',
    '        /usr/bin/open -g "$app_path" --args "$@"',
    '    else',
    '        /usr/bin/open -g "$app_path"',
    '    fi',
    'else',
    '    if [ "$#" -gt 0 ]; then',
    '        /usr/bin/open "$app_path" --args "$@"',
    '    else',
    '        /usr/bin/open "$app_path"',
    '    fi',
    'fi',
].join('\n')

/**
 * Resolves the enclosing macOS .app bundle path from an executable path
 * of the form "<bundle>.app/Contents/MacOS/<executable>".
 */
export function resolveMacAppBundlePath(
    execPath: string,
    existsSyncFn: (targetPath: string) => boolean = fs.existsSync,
): string | null {
    if (!execPath || typeof execPath !== 'string' || execPath.endsWith('/')) {
        return null
    }
    const normalized = path.posix.normalize(execPath)
    if (!path.posix.isAbsolute(normalized)) {
        return null
    }
    const macOsDir = path.posix.dirname(normalized)
    if (path.posix.basename(macOsDir) !== 'MacOS') {
        return null
    }
    const contentsDir = path.posix.dirname(macOsDir)
    if (path.posix.basename(contentsDir) !== 'Contents') {
        return null
    }
    const bundlePath = path.posix.dirname(contentsDir)
    if (!bundlePath.endsWith('.app') || path.posix.basename(bundlePath) === '.app') {
        return null
    }
    try {
        if (!existsSyncFn(bundlePath)) {
            return null
        }
    } catch {
        return null
    }
    return bundlePath
}

/**
 * Filters process argv (excluding argv[0]) to keep user CLI flags while
 * stripping macOS LaunchServices process serial number flags and immediate-exit flags.
 */
export function extractRelaunchArgs(argv: readonly string[]): string[] {
    if (!Array.isArray(argv) || argv.length <= 1) {
        return []
    }
    const filtered: string[] = []
    for (const arg of argv.slice(1)) {
        if (typeof arg !== 'string' || arg.length === 0) {
            continue
        }
        if (
            arg.startsWith('-psn_') ||
            arg === '--help' ||
            arg === '-h' ||
            arg === '-help' ||
            arg === '--version' ||
            arg === '-v' ||
            arg === '-version'
        ) {
            continue
        }
        filtered.push(arg)
    }
    return filtered
}

function invokeFallbackRelaunch(
    fallbackRelaunch: () => void,
    env: NodeJS.ProcessEnv,
): void {
    const previousHotPatchActive = env.CPA_HOT_PATCH_ACTIVE
    if (previousHotPatchActive !== undefined) {
        delete env.CPA_HOT_PATCH_ACTIVE
    }
    try {
        fallbackRelaunch()
    } catch (err) {
        if (previousHotPatchActive !== undefined) {
            env.CPA_HOT_PATCH_ACTIVE = previousHotPatchActive
        }
        throw err
    }
}

/**
 * Relaunches the application after a hot update.
 *
 * On packaged macOS builds, Electron's built-in app.relaunch() spawns the raw binary
 * directly via POSIX exec as soon as kqueue reports NOTE_EXIT, bypassing LaunchServices
 * and racing ahead of launchservicesd's asynchronous QUITTING cleanup — causing macOS Dock
 * to open a duplicate temporary tile instead of reusing the pinned Dock icon.
 *
 * Launching the .app bundle via /usr/bin/open after the exiting PID is gone from both the OS
 * and LaunchServices ensures LaunchServices/launchd manages the new instance and Dock reuses
 * the original icon cleanly.
 */
export async function relaunchApp(options?: RelaunchAppOptions): Promise<void> {
    const platform = options?.platform ?? process.platform
    const isPackaged =
        options?.isPackaged !== undefined
            ? options.isPackaged
            : Boolean((electron as any)?.app?.isPackaged)
    const env = options?.env ?? process.env
    const fallbackRelaunch =
        options?.fallbackRelaunch ?? (() => (electron as any)?.app?.relaunch?.())

    if (platform === 'darwin' && isPackaged) {
        const execPath = options?.execPath ?? process.execPath
        const existsSyncFn = options?.existsSync ?? fs.existsSync
        const appBundlePath = resolveMacAppBundlePath(execPath, existsSyncFn)

        const pid = options?.pid ?? process.pid
        if (appBundlePath && Number.isInteger(pid) && pid > 0) {
            const relaunchArgs = extractRelaunchArgs(options?.argv ?? process.argv)
            const launchInBackground = relaunchArgs.some(
                (arg) => arg === '--headless' || arg === '-H',
            )
            const spawnFn =
                options?.spawn ??
                ((cmd, args, opts) => child_process.spawn(cmd, args, opts))
            const childEnv: NodeJS.ProcessEnv = { ...env }
            delete childEnv.CPA_HOT_PATCH_ACTIVE

            const spawnArgs = [
                '-c',
                MACOS_RELAUNCH_SCRIPT,
                '_',
                String(pid),
                appBundlePath,
                launchInBackground ? '1' : '0',
                ...relaunchArgs,
            ]

            try {
                await new Promise<void>((resolve, reject) => {
                    const child = spawnFn('/bin/sh', spawnArgs, {
                        detached: true,
                        stdio: 'ignore',
                        env: childEnv,
                    })
                    child.on('error', (err: Error) => {
                        reject(err)
                    })
                    child.on('spawn', () => {
                        try {
                            child.unref()
                            resolve()
                        } catch (unrefErr) {
                            reject(unrefErr)
                        }
                    })
                })
                return
            } catch (err) {
                console.warn(
                    '[UpdateService] Failed to schedule macOS LaunchServices relaunch, falling back to app.relaunch():',
                    err,
                )
            }
        }
    }

    invokeFallbackRelaunch(fallbackRelaunch, env)
}
