import { getHostBridge } from '@/application/services/hostTransport'
import type { AgentRunEvent } from '@/features/agent-runtime/agent/types'
import { isLargeHistory, visitContentBatches, visitHistoryBatches, yieldForInput } from '@/features/agent-runtime/session/historySnapshots'
import type { SessionStreamSnapshotBatch } from '../../../../src/shared/types.js'
import { isBrowserEnvironment } from '@/lib/platform'

// The mirror is best effort. Never leave a completed run (or its queued successor) waiting on a dead bridge.
async function waitForMirror(delivery: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        await Promise.race([
            delivery,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Terminal mirror timeout')), 5_000)
            }),
        ])
    } finally {
        clearTimeout(timer)
    }
}

/** Only the native bridge needs to avoid walking tens of thousands of nested objects synchronously. */
export function broadcastStreamEvent(
    sessionId: string,
    runId: string,
    event: AgentRunEvent,
    isCurrent: () => boolean,
): Promise<void> | undefined {
    const bridge = getHostBridge()
    if (!bridge) return
    if (event.type !== 'agent-end' || !event.entries || !isLargeHistory(event.entries)) {
        void bridge.SessionBroadcastStreamEvent(sessionId, runId, event)
        return
    }

    // Pack only the already sanitized authoritative event, never a database or UI approximation.
    // The caller applies and persists it immediately, but does not announce idle ahead of it.
    const { entries, ...header } = event
    const send = bridge.SessionBroadcastStreamSnapshot
    return (async () => {
        await yieldForInput()
        if (!isCurrent()) return
        if (!send || isBrowserEnvironment()) {
            await waitForMirror(bridge.SessionBroadcastStreamEvent(sessionId, runId, event))
            return
        }
        const batches: SessionStreamSnapshotBatch[] = []
        await visitHistoryBatches(entries, async (batch) => {
            const row = batch[0]
            if (batch.length !== 1 || !isLargeHistory(batch)) {
                batches.push(JSON.stringify(batch))
                return
            }
            // Keep giant strings native while grouping dense content into small, independently valid arrays.
            if (row.kind === 'compaction') {
                batches.push({ fields: row })
                return
            }
            const { content, ...fields } = row
            const parts: (string | object)[] = []
            await visitContentBatches(content, (blocks) => {
                parts.push(blocks.length === 1 ? blocks[0] : JSON.stringify(blocks))
            }, isCurrent)
            batches.push({ fields, content: parts })
        }, isCurrent)
        if (!isCurrent()) return
        try {
            await waitForMirror(send.call(bridge, sessionId, runId, header, batches))
        } catch (error) {
            if (!/Unknown (?:RPC|capability) method/i.test(String(error))) throw error
            if (isCurrent()) await waitForMirror(bridge.SessionBroadcastStreamEvent(sessionId, runId, event))
        }
    })().catch(() => {
        // A mirror transport failure must not fail a completed local run or leak event content.
        console.warn('[AgentStream] Failed to broadcast terminal snapshot')
    })
}
