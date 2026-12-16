import { describe, it, expect, beforeEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'

const { mockApp } = vi.hoisted(() => ({
    mockApp: {
        isPackaged: false,
        relaunch: vi.fn(),
    },
}))

vi.mock('electron', () => ({
    app: mockApp,
}))

import {
    MACOS_RELAUNCH_SCRIPT,
    extractRelaunchArgs,
    relaunchApp,
    resolveMacAppBundlePath,
    type RelaunchSpawnedProcess,
} from '../../../../src/main/services/update/appRelauncher.js'

function createMockChild(): EventEmitter & RelaunchSpawnedProcess {
    const emitter = new EventEmitter() as EventEmitter & RelaunchSpawnedProcess
    emitter.unref = vi.fn()
    return emitter
}

describe('appRelauncher', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mockApp.isPackaged = false
    })

    describe('resolveMacAppBundlePath', () => {
        it('resolves standard packaged macOS .app bundle path', () => {
            const existsSync = vi.fn().mockReturnValue(true)
            const result = resolveMacAppBundlePath(
                '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                existsSync,
            )
            expect(result).toBe('/Applications/Coding Professional Agent.app')
            expect(existsSync).toHaveBeenCalledWith('/Applications/Coding Professional Agent.app')
        })

        it('handles paths containing spaces and special characters', () => {
            const existsSync = vi.fn().mockReturnValue(true)
            const result = resolveMacAppBundlePath(
                '/Users/dev/My Apps/Coding Professional Agent (Beta).app/Contents/MacOS/Coding Professional Agent',
                existsSync,
            )
            expect(result).toBe('/Users/dev/My Apps/Coding Professional Agent (Beta).app')
        })

        it('returns null when bundle path does not exist', () => {
            const existsSync = vi.fn().mockReturnValue(false)
            expect(
                resolveMacAppBundlePath(
                    '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                    existsSync,
                ),
            ).toBeNull()
        })

        it('returns null for non-bundle, relative, or malformed executable paths', () => {
            const existsSync = vi.fn().mockReturnValue(true)
            expect(resolveMacAppBundlePath('', existsSync)).toBeNull()
            expect(resolveMacAppBundlePath('/usr/local/bin/cpa', existsSync)).toBeNull()
            expect(
                resolveMacAppBundlePath(
                    'Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                    existsSync,
                ),
            ).toBeNull()
            expect(
                resolveMacAppBundlePath(
                    '/Applications/Coding Professional Agent.app/Contents/MacOS/',
                    existsSync,
                ),
            ).toBeNull()
            expect(
                resolveMacAppBundlePath(
                    '/Applications/Coding Professional Agent.app/Contents/Resources/app',
                    existsSync,
                ),
            ).toBeNull()
            expect(resolveMacAppBundlePath('/.app/Contents/MacOS/App', existsSync)).toBeNull()
        })
    })

    describe('extractRelaunchArgs', () => {
        it('returns empty array when argv has no user arguments', () => {
            expect(extractRelaunchArgs([])).toEqual([])
            expect(
                extractRelaunchArgs([
                    '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                ]),
            ).toEqual([])
        })

        it('strips macOS LaunchServices -psn flags and immediate-exit flags while preserving runtime flags', () => {
            const args = extractRelaunchArgs([
                '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                '-psn_0_123456',
                '--headless',
                '--port',
                '19000',
                '--host=0.0.0.0',
                '--help',
                '-v',
                '',
            ])
            expect(args).toEqual(['--headless', '--port', '19000', '--host=0.0.0.0'])
        })
    })

    describe('MACOS_RELAUNCH_SCRIPT', () => {
        it('uses LaunchServices open without -n and waits for both PID exit and lsappinfo cleanup', () => {
            expect(MACOS_RELAUNCH_SCRIPT).toContain('kill -0 "$old_pid"')
            expect(MACOS_RELAUNCH_SCRIPT).toContain('/usr/bin/lsappinfo find "pid=$old_pid"')
            expect(MACOS_RELAUNCH_SCRIPT).toContain('/usr/bin/open "$app_path"')
            expect(MACOS_RELAUNCH_SCRIPT).not.toMatch(/\/usr\/bin\/open[^\n]*\s-n(\s|$)/)

            if (process.platform !== 'win32') {
                expect(() => {
                    execFileSync('/bin/sh', ['-n', '-c', MACOS_RELAUNCH_SCRIPT], { stdio: 'pipe' })
                }).not.toThrow()
            }
        })
    })

    describe('relaunchApp', () => {
        it('spawns detached LaunchServices relauncher on packaged macOS builds and strips CPA_HOT_PATCH_ACTIVE', async () => {
            const child = createMockChild()
            const spawnMock = vi.fn().mockImplementation(() => {
                queueMicrotask(() => child.emit('spawn'))
                return child
            })
            const fallbackRelaunch = vi.fn()
            const env: NodeJS.ProcessEnv = {
                PATH: '/usr/bin:/bin',
                CPA_HOT_PATCH_ACTIVE: '1',
            }

            await relaunchApp({
                platform: 'darwin',
                isPackaged: true,
                execPath:
                    '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                argv: [
                    '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                    '-psn_0_987654',
                ],
                pid: 41246,
                env,
                existsSync: vi.fn().mockReturnValue(true),
                spawn: spawnMock,
                fallbackRelaunch,
            })

            expect(spawnMock).toHaveBeenCalledTimes(1)
            expect(spawnMock).toHaveBeenCalledWith(
                '/bin/sh',
                [
                    '-c',
                    MACOS_RELAUNCH_SCRIPT,
                    '_',
                    '41246',
                    '/Applications/Coding Professional Agent.app',
                    '0',
                ],
                expect.objectContaining({
                    detached: true,
                    stdio: 'ignore',
                }),
            )
            const spawnOpts = spawnMock.mock.calls[0][2]
            expect(spawnOpts.env?.CPA_HOT_PATCH_ACTIVE).toBeUndefined()
            expect(spawnOpts.env?.PATH).toBe('/usr/bin:/bin')
            expect(child.unref).toHaveBeenCalledTimes(1)
            expect(fallbackRelaunch).not.toHaveBeenCalled()
            // Original process env map should not be mutated on the LaunchServices path
            expect(env.CPA_HOT_PATCH_ACTIVE).toBe('1')
        })

        it('launches in background and forwards CLI flags when running macOS headless mode', async () => {
            const child = createMockChild()
            const spawnMock = vi.fn().mockImplementation(() => {
                queueMicrotask(() => child.emit('spawn'))
                return child
            })

            await relaunchApp({
                platform: 'darwin',
                isPackaged: true,
                execPath:
                    '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                argv: [
                    '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                    '--headless',
                    '--port',
                    '19000',
                ],
                pid: 55555,
                existsSync: vi.fn().mockReturnValue(true),
                spawn: spawnMock,
                fallbackRelaunch: vi.fn(),
            })

            expect(spawnMock).toHaveBeenCalledWith(
                '/bin/sh',
                [
                    '-c',
                    MACOS_RELAUNCH_SCRIPT,
                    '_',
                    '55555',
                    '/Applications/Coding Professional Agent.app',
                    '1',
                    '--headless',
                    '--port',
                    '19000',
                ],
                expect.objectContaining({
                    detached: true,
                    stdio: 'ignore',
                }),
            )
        })

        it('falls back to electron app.relaunch() when spawning /bin/sh fails', async () => {
            const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
            try {
                const child = createMockChild()
                const spawnMock = vi.fn().mockImplementation(() => {
                    queueMicrotask(() => child.emit('error', new Error('ENOENT')))
                    return child
                })
                const fallbackRelaunch = vi.fn()
                const env: NodeJS.ProcessEnv = { CPA_HOT_PATCH_ACTIVE: '1' }

                await relaunchApp({
                    platform: 'darwin',
                    isPackaged: true,
                    execPath:
                        '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                    argv: [
                        '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                    ],
                    pid: 41246,
                    env,
                    existsSync: vi.fn().mockReturnValue(true),
                    spawn: spawnMock,
                    fallbackRelaunch,
                })

                expect(spawnMock).toHaveBeenCalledTimes(1)
                expect(fallbackRelaunch).toHaveBeenCalledTimes(1)
                expect(env.CPA_HOT_PATCH_ACTIVE).toBeUndefined()
            } finally {
                warnSpy.mockRestore()
            }
        })

        it('falls back to electron app.relaunch() on non-macOS platforms and unpackaged builds', async () => {
            const spawnMock = vi.fn()
            const fallbackWin = vi.fn()
            const envWin: NodeJS.ProcessEnv = { CPA_HOT_PATCH_ACTIVE: '1' }

            await relaunchApp({
                platform: 'win32',
                isPackaged: true,
                execPath: 'C:\\Program Files\\CPA\\Coding Professional Agent.exe',
                env: envWin,
                spawn: spawnMock,
                fallbackRelaunch: fallbackWin,
            })

            expect(spawnMock).not.toHaveBeenCalled()
            expect(fallbackWin).toHaveBeenCalledTimes(1)
            expect(envWin.CPA_HOT_PATCH_ACTIVE).toBeUndefined()

            const fallbackDev = vi.fn()
            await relaunchApp({
                platform: 'darwin',
                isPackaged: false,
                execPath:
                    '/Applications/Coding Professional Agent.app/Contents/MacOS/Coding Professional Agent',
                existsSync: vi.fn().mockReturnValue(true),
                spawn: spawnMock,
                fallbackRelaunch: fallbackDev,
            })

            expect(spawnMock).not.toHaveBeenCalled()
            expect(fallbackDev).toHaveBeenCalledTimes(1)
        })

        it('restores CPA_HOT_PATCH_ACTIVE if fallbackRelaunch throws', async () => {
            const env: NodeJS.ProcessEnv = { CPA_HOT_PATCH_ACTIVE: '1' }
            await expect(
                relaunchApp({
                    platform: 'linux',
                    isPackaged: true,
                    env,
                    fallbackRelaunch: () => {
                        expect(env.CPA_HOT_PATCH_ACTIVE).toBeUndefined()
                        throw new Error('relaunch failed')
                    },
                }),
            ).rejects.toThrow('relaunch failed')
            expect(env.CPA_HOT_PATCH_ACTIVE).toBe('1')
        })
    })
})
