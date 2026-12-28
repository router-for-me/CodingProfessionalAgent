import { describe, expect, it, vi } from 'vitest'
import { normalizeToolCallId } from '@cpa/plugin-api'
import { createToolOverlayLookup, findToolOverlay } from './toolOverlayLookup.js'

describe('tool overlay lookup', () => {
    it('prefers raw, primary and call-prefixed keys in order without enumerating a direct hit', () => {
        const ownKeys = vi.fn(Reflect.ownKeys)
        const overlays = new Proxy({
            legacy: { toolCallId: 'job|old' },
            'job|exact': { toolCallId: 'raw' },
            job: { toolCallId: 'primary' },
            call_job: { toolCallId: 'prefixed' },
            call_other: { toolCallId: 'other' },
        }, { ownKeys })

        expect(findToolOverlay(overlays, 'job|exact')).toBe(overlays['job|exact'])
        expect(findToolOverlay(overlays, 'job|new')).toBe(overlays.job)
        expect(findToolOverlay(overlays, 'other|new')).toBe(overlays.call_other)
        expect(findToolOverlay(overlays, '')).toBeUndefined()
        expect(findToolOverlay(undefined, 'job')).toBeUndefined()
        expect(ownKeys).not.toHaveBeenCalled()
    })

    it('indexes a snapshot once for all misses and preserves the first matching value', () => {
        const ownKeys = vi.fn(Reflect.ownKeys)
        const first = { toolCallId: 'job|first' }
        const snapshot = new Proxy(Object.freeze({
            a: first,
            b: { toolCallId: 'job|second' },
            c: { toolCallId: 'other' },
        }), { ownKeys })

        for (let i = 0; i < 128; i++) {
            expect(findToolOverlay(snapshot, 'history-' + i)).toBeUndefined()
        }
        expect(findToolOverlay(snapshot, 'job|new')).toBe(first)
        expect(findToolOverlay(snapshot, 'other')).toBe(snapshot.c)
        expect(ownKeys).toHaveBeenCalledTimes(1)
    })

    it('isolates cached matches and misses across replacement and interleaved snapshots', () => {
        const previous = { alias: { toolCallId: 'job|old' } }
        const next = { alias: { toolCallId: 'new' } }
        expect(findToolOverlay(previous, 'job')).toBe(previous.alias)
        expect(findToolOverlay(previous, 'new')).toBeUndefined()
        expect(findToolOverlay(next, 'job')).toBeUndefined()
        expect(findToolOverlay(next, 'new')).toBe(next.alias)
        expect(findToolOverlay(previous, 'job')).toBe(previous.alias)
    })

    it('keeps subagent trimming separate from verbatim chat IDs on the same snapshot', () => {
        const lookup = createToolOverlayLookup(normalizeToolCallId)
        const snapshot = { legacy: { toolCallId: ' job|old ' } }
        expect(findToolOverlay(snapshot, 'job')).toBeUndefined()
        expect(lookup(snapshot, ' job ')).toBe(snapshot.legacy)
        expect(findToolOverlay(snapshot, ' job|new')).toBe(snapshot.legacy)
    })
})
