import { describe, expect, it } from 'vitest'
import type { ConversationEntry, SubAgentRecord } from '@cpa/plugin-api'
import {
    getClearablePreCompactionSubAgentIds,
    selectClearablePreCompactionSubAgents,
} from './subAgentClear'

function makeAgent(overrides: Partial<SubAgentRecord> = {}): SubAgentRecord {
    return {
        id: 'ag-1',
        name: 'Worker',
        color: '#9b7dff',
        icon: 'sparkle',
        parentSessionId: 'bot-sess-1',
        sessionId: 'ag-1',
        modelId: 'gpt-6.3-astra',
        status: 'completed',
        createdAt: 1000,
        updatedAt: 2000,
        ...overrides,
    }
}

function makeSpawnAssistant(
    id: string,
    toolCallId: string,
    createdAt: number,
    toolName = 'spawn_agent',
): ConversationEntry {
    return {
        id,
        sessionId: 'bot-sess-1',
        createdAt,
        kind: 'assistant',
        status: 'done',
        stopReason: 'toolUse',
        content: [
            {
                type: 'toolCall',
                id: toolCallId,
                name: toolName,
                arguments: { name: 'Worker', prompt: 'run' },
            },
        ],
    }
}

function makeCompaction(id: string, createdAt: number, firstKeptEntryId = ''): ConversationEntry {
    return {
        id,
        sessionId: 'bot-sess-1',
        createdAt,
        kind: 'compaction',
        visibility: 'internal',
        summary: 'summary',
        firstKeptEntryId,
    }
}

describe('selectClearablePreCompactionSubAgents', () => {
    it('returns empty when the session has never been compacted', () => {
        const entries: ConversationEntry[] = [
            makeSpawnAssistant('a-1', 'call_1', 1000),
        ]
        const agents = [
            makeAgent({ id: 'ag-1', parentToolCallId: 'call_1', status: 'completed', createdAt: 1000 }),
        ]

        expect(selectClearablePreCompactionSubAgents(agents, entries, { parentSessionId: 'bot-sess-1' })).toEqual([])
    })

    it('selects only terminal, not-cleared subagents dispatched before the latest compaction', () => {
        const entries: ConversationEntry[] = [
            makeSpawnAssistant('a-1', 'call_pre_done', 1000),
            makeSpawnAssistant('a-2', 'call_pre_err', 1100),
            makeSpawnAssistant('a-3', 'call_pre_aborted', 1200),
            makeSpawnAssistant('a-4', 'call_pre_running', 1300),
            makeSpawnAssistant('a-5', 'call_pre_queued', 1400),
            makeSpawnAssistant('a-6', 'call_pre_already_cleared', 1500),
            makeCompaction('cmp-1', 2000, 'a-5'),
            makeSpawnAssistant('a-7', 'call_post_done', 3000),
        ]

        const agents = [
            makeAgent({ id: 'ag-pre-done', parentToolCallId: 'call_pre_done', status: 'completed', createdAt: 1000 }),
            makeAgent({ id: 'ag-pre-err', parentToolCallId: 'call_pre_err', status: 'error', createdAt: 1100 }),
            makeAgent({ id: 'ag-pre-aborted', parentToolCallId: 'call_pre_aborted', status: 'aborted', createdAt: 1200 }),
            makeAgent({ id: 'ag-pre-running', parentToolCallId: 'call_pre_running', status: 'running', createdAt: 1300 }),
            makeAgent({ id: 'ag-pre-queued', parentToolCallId: 'call_pre_queued', status: 'queued', createdAt: 1400 }),
            makeAgent({
                id: 'ag-pre-cleared',
                parentToolCallId: 'call_pre_already_cleared',
                status: 'completed',
                createdAt: 1500,
                clearedAt: 2500,
            }),
            makeAgent({ id: 'ag-post-done', parentToolCallId: 'call_post_done', status: 'completed', createdAt: 3000 }),
            makeAgent({
                id: 'ag-other-session',
                parentSessionId: 'bot-sess-2',
                parentToolCallId: 'call_pre_done',
                status: 'completed',
                createdAt: 1000,
            }),
        ]

        const ids = getClearablePreCompactionSubAgentIds(agents, entries, {
            parentSessionId: 'bot-sess-1',
        })
        expect(ids).toEqual(['ag-pre-done', 'ag-pre-err', 'ag-pre-aborted'])
    })

    it('uses the latest compaction boundary when compacted multiple times', () => {
        const entries: ConversationEntry[] = [
            makeSpawnAssistant('a-1', 'call_1', 1000),
            makeCompaction('cmp-1', 2000),
            makeSpawnAssistant('a-2', 'call_2', 3000),
            makeCompaction('cmp-2', 4000),
            makeSpawnAssistant('a-3', 'call_3', 5000),
        ]
        const agents = [
            makeAgent({ id: 'ag-1', parentToolCallId: 'call_1', status: 'completed', createdAt: 1000 }),
            makeAgent({ id: 'ag-2', parentToolCallId: 'call_2', status: 'completed', createdAt: 3000 }),
            makeAgent({ id: 'ag-3', parentToolCallId: 'call_3', status: 'completed', createdAt: 5000 }),
        ]

        expect(
            getClearablePreCompactionSubAgentIds(agents, entries, { parentSessionId: 'bot-sess-1' }),
        ).toEqual(['ag-1', 'ag-2'])
    })

    it('matches normalized toolCallIds, nested child ancestors, timestamp fallback, and respects isLive', () => {
        const entries: ConversationEntry[] = [
            makeSpawnAssistant('a-1', 'call_norm|item_1', 1000),
            makeCompaction('cmp-1', 2000),
            makeSpawnAssistant('a-2', 'call_post|item_2', 3000),
        ]
        const agents = [
            makeAgent({ id: 'ag-norm', parentToolCallId: 'call_norm', status: 'completed', createdAt: 5000 }),
            makeAgent({
                id: 'ag-nested',
                parentAgentId: 'ag-norm',
                parentToolCallId: 'child_only_call',
                status: 'completed',
                createdAt: 5500,
            }),
            makeAgent({ id: 'ag-fallback-pre', status: 'completed', createdAt: 1500 }),
            makeAgent({ id: 'ag-fallback-post', status: 'completed', createdAt: 2500 }),
            makeAgent({ id: 'ag-live-guard', parentToolCallId: 'call_norm', status: 'completed', createdAt: 1000 }),
        ]

        expect(
            getClearablePreCompactionSubAgentIds(agents, entries, {
                parentSessionId: 'bot-sess-1',
                isLive: (id) => id === 'ag-live-guard',
            }),
        ).toEqual(['ag-norm', 'ag-nested', 'ag-fallback-pre'])
    })
})
