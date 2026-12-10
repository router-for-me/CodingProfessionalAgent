import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createPluginTestHarness } from '@cpa/plugin-sdk'
import { settingsMainEntry } from './index.js'
import manifest from '../manifest.json' with { type: 'json' }
import type { RpcDescriptor, ServiceDescriptor } from '@cpa/plugin-api'
import { KVStoreService } from './kvStoreService.js'

describe('settingsMainEntry', () => {
    it('registers kvStoreService and kvstore RPC descriptors on activation', async () => {
        const harness = createPluginTestHarness(settingsMainEntry, { manifest })
        await harness.activate()

        const services = harness.getRegistered('service')
        expect(services.map((s) => s.id)).toEqual(['kvStoreService'])

        const rpcs = harness.getRegistered('rpc')
        const rpcMethods = rpcs.map((r) => (r.value as RpcDescriptor).method).sort()
        expect(rpcMethods).toEqual(['kvstore:get', 'kvstore:save', 'kvstore:set'])

        const kvStoreServiceDesc = services.find((s) => s.id === 'kvStoreService')?.value as ServiceDescriptor<KVStoreService>
        expect(kvStoreServiceDesc).toBeDefined()
        const instance = kvStoreServiceDesc.create({} as any)
        expect(instance).toBeInstanceOf(KVStoreService)
    })

    it('preserves newer versioned settings.bot when another client saves an older app-state snapshot', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpa-kv-bot-rev-'))
        try {
            const kv = new KVStoreService(path.join(tmpDir, 'settings.json'))
            await kv.set('app-state', {
                settings: {
                    locale: 'zh-CN',
                    bot: {
                        revision: 2,
                        subagentRoles: [
                            {
                                id: 'bot-role-code',
                                name: '编码',
                                description: 'Web edited code role',
                                modelId: 'gpt-6.2-sol',
                                reasoningEffort: 'xhigh',
                                preset: true,
                            },
                        ],
                    },
                },
            })

            // Desktop holding an older revision=1 snapshot saves an unrelated setting (e.g. locale -> en)
            await kv.set('app-state', {
                settings: {
                    locale: 'en',
                    bot: {
                        revision: 1,
                        subagentRoles: [
                            {
                                id: 'bot-role-code',
                                name: '编码',
                                description: 'Stale desktop role',
                                modelId: '',
                                reasoningEffort: 'default',
                                preset: true,
                            },
                        ],
                    },
                },
            })

            const persisted = (await kv.get('app-state')) as any
            expect(persisted.settings.locale).toBe('en')
            expect(persisted.settings.bot.revision).toBe(2)
            expect(persisted.settings.bot.subagentRoles[0].modelId).toBe('gpt-6.2-sol')
            expect(persisted.settings.bot.subagentRoles[0].description).toBe('Web edited code role')

            // Same-revision optimistic draft with unconfirmed edits cannot overwrite committed revision=2
            await kv.set('app-state', {
                settings: {
                    locale: 'en',
                    bot: {
                        revision: 2,
                        subagentRoles: [
                            {
                                id: 'bot-role-code',
                                name: '编码',
                                description: 'Unconfirmed same-revision optimistic draft',
                                modelId: 'unconfirmed-model',
                                reasoningEffort: 'low',
                                preset: true,
                            },
                        ],
                    },
                },
            })
            const afterSameRevDraft = (await kv.get('app-state')) as any
            expect(afterSameRevDraft.settings.bot.revision).toBe(2)
            expect(afterSameRevDraft.settings.bot.subagentRoles[0].modelId).toBe('gpt-6.2-sol')
            expect(afterSameRevDraft.settings.bot.subagentRoles[0].description).toBe(
                'Web edited code role',
            )

            // Even a snapshot missing settings.bot or revision=0 cannot roll back revision=2
            await kv.set('app-state', {
                settings: {
                    locale: 'zh-CN',
                },
            })
            const afterMissing = (await kv.get('app-state')) as any
            expect(afterMissing.settings.bot.revision).toBe(2)
            expect(afterMissing.settings.bot.subagentRoles[0].modelId).toBe('gpt-6.2-sol')

            // Real disk write failure rolls back in-memory app-state and does NOT notify subscribers
            const notified: unknown[] = []
            kv.subscribe('app-state', (val) => notified.push(val))
            // Replace settings.json file with a directory to trigger a real fs.rename EISDIR failure
            const settingsFilePath = path.join(tmpDir, 'settings.json')
            fs.rmSync(settingsFilePath, { force: true })
            fs.mkdirSync(settingsFilePath)

            await expect(
                kv.set('app-state', {
                    settings: {
                        locale: 'en',
                        bot: {
                            revision: 3,
                            subagentRoles: [
                                {
                                    id: 'bot-role-code',
                                    name: '编码',
                                    description: 'Unpersisted failed write',
                                    modelId: 'failed-write-model',
                                    reasoningEffort: 'low',
                                    preset: true,
                                },
                            ],
                        },
                    },
                }),
            ).rejects.toThrow()

            // Subsequent recovery read MUST return the last persisted rev=2 snapshot, not the failed rev=3 write
            expect(notified).toHaveLength(0)
            const afterFailedDiskWrite = (await kv.get('app-state')) as any
            expect(afterFailedDiskWrite.settings.bot.revision).toBe(2)
            expect(afterFailedDiskWrite.settings.bot.subagentRoles[0].modelId).toBe('gpt-6.2-sol')

            // Concurrent failing writes (rev=3 and rev=4) MUST BOTH roll back to the last committed rev=2 (never to uncommitted rev=3)
            const [res3, res4] = await Promise.allSettled([
                kv.set('app-state', {
                    settings: {
                        locale: 'en',
                        bot: {
                            revision: 3,
                            subagentRoles: [
                                {
                                    id: 'bot-role-code',
                                    name: '编码',
                                    description: 'Concurrent failed rev 3',
                                    modelId: 'failed-rev-3',
                                    reasoningEffort: 'low',
                                    preset: true,
                                },
                            ],
                        },
                    },
                }),
                kv.set('app-state', {
                    settings: {
                        locale: 'en',
                        bot: {
                            revision: 4,
                            subagentRoles: [
                                {
                                    id: 'bot-role-code',
                                    name: '编码',
                                    description: 'Concurrent failed rev 4',
                                    modelId: 'failed-rev-4',
                                    reasoningEffort: 'low',
                                    preset: true,
                                },
                            ],
                        },
                    },
                }),
            ])
            expect(res3.status).toBe('rejected')
            expect(res4.status).toBe('rejected')
            expect(notified).toHaveLength(0)
            const afterConcurrentFailures = (await kv.get('app-state')) as any
            expect(afterConcurrentFailures.settings.bot.revision).toBe(2)
            expect(afterConcurrentFailures.settings.bot.subagentRoles[0].modelId).toBe(
                'gpt-6.2-sol',
            )
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })
})
