import type { ContentBlock, ConversationEntry } from './types'

// Object.isFrozen alone cannot distinguish a shallowly frozen caller value from an owned snapshot.
const ownedEntries = new WeakSet<ConversationEntry>()

// Only freeze store-owned copies. Freeze before descending to tolerate cyclic tool arguments.
function freezeOwned<T>(value: T): T {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value)
        for (const child of Object.values(value)) freezeOwned(child)
    }
    return value
}

export function freezeOwnedEntry(entry: ConversationEntry): ConversationEntry {
    freezeOwned(entry)
    ownedEntries.add(entry)
    return entry
}

export function isHistorySnapshotEntry(entry: ConversationEntry): boolean {
    return ownedEntries.has(entry)
}

const BATCH_UNITS = 1024 * 1024
const MAX_BLOCKS = 1024

// A single entry may contain thousands of tool blocks or several large attachments.
// This is a scheduling estimate, not a size limit; no content is truncated.
function blockWork(block: ContentBlock): number {
    switch (block?.type) {
        case 'image': return 128 + (block.data?.length ?? 0)
        case 'text': return 128 + (block.text?.length ?? 0) + (block.signature?.length ?? 0)
        case 'thinking': return 128 + (block.thinking?.length ?? 0) + (block.signature?.length ?? 0)
        default: return 128
    }
}

function entryWork(entry: ConversationEntry): number {
    if (entry.kind === 'compaction') return 128 + (entry.summary?.length ?? 0)
    if (!Array.isArray(entry.content)) return 128
    if (entry.content.length > MAX_BLOCKS) return BATCH_UNITS
    let units = 128
    for (const block of entry.content) units += blockWork(block)
    return units
}

export function isLargeHistory(entries: readonly ConversationEntry[]): boolean {
    if (entries.length >= 512) return true
    let units = 0
    for (const entry of entries) {
        units += entryWork(entry)
        if (units >= BATCH_UNITS) return true
    }
    return false
}

export function hasLargeContent(entry: ConversationEntry): entry is Exclude<ConversationEntry, { kind: 'compaction' }> {
    return entry.kind !== 'compaction' && Array.isArray(entry.content) && entry.content.length > 1 && entryWork(entry) >= BATCH_UNITS
}

// A posted task lets input and timers run between batches without nested timeout clamping.
export function yieldForInput(): Promise<void> {
    return new Promise((resolve) => {
        if (typeof MessageChannel === 'undefined') {
            setTimeout(resolve, 0)
            return
        }
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = () => {
            port1.close()
            port2.close()
            resolve()
        }
        port2.postMessage(null)
    })
}

type BatchVisitor<T> = (batch: readonly T[]) => void | Promise<void>

async function visitBatches<T>(
    items: readonly T[], maxLength: number, work: (item: T) => number,
    visit: BatchVisitor<T>, isCurrent: () => boolean,
): Promise<void> {
    let start = performance.now()
    for (let i = 0; i < items.length;) {
        if (!isCurrent()) return
        let units = 0
        let end = i
        while (end < items.length && end < i + maxLength) {
            const weight = work(items[end])
            if (end > i && units + weight > BATCH_UNITS) break
            units += weight
            end++
        }
        const pending = visit(items.slice(i, end))
        if (pending) await pending
        i = end
        if (performance.now() - start >= 5) {
            await yieldForInput()
            start = performance.now()
        }
    }
}

export function visitHistoryBatches(
    entries: readonly ConversationEntry[], visit: BatchVisitor<ConversationEntry>, isCurrent: () => boolean,
): Promise<void> {
    return visitBatches(entries, 128, entryWork, visit, isCurrent)
}

export function visitContentBatches(
    blocks: readonly ContentBlock[], visit: BatchVisitor<ContentBlock>, isCurrent: () => boolean,
): Promise<void> {
    return visitBatches(blocks, MAX_BLOCKS, blockWork, visit, isCurrent)
}
