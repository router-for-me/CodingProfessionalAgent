import { describe, expect, it } from 'vitest'
import type { ConversationEntry } from '@cpa/plugin-api'
import {
    CONSECUTIVE_TOOL_ERRORS_THRESHOLD,
    SLOW_STEP_THRESHOLD_MS,
    detectSubAgentAnomalies,
} from './anomalies.js'

describe('detectSubAgentAnomalies', () => {
    it('returns empty anomaly summary for empty history', () => {
        expect(detectSubAgentAnomalies([], 'running', 500_000)).toEqual({
            hasSlowStep: false,
            slowStepMs: null,
            liveSlowStepMs: null,
            historicalSlowStepMs: null,
            isLiveSlowStep: false,
            hasConsecutiveToolErrors: false,
            consecutiveToolErrors: 0,
            trailingToolErrors: 0,
        })
    })

    it('detects a completed assistant step >= 3 minutes from canonical entries', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'u1',
                sessionId: 'ag-1',
                createdAt: 1_000,
                kind: 'user',
                content: [{ type: 'text', text: 'Analyze logs' }],
            },
            {
                id: 'a1',
                sessionId: 'ag-1',
                createdAt: 1_000,
                completedAt: 1_000 + SLOW_STEP_THRESHOLD_MS + 15_000,
                kind: 'assistant',
                content: [{ type: 'text', text: 'Done' }],
                status: 'done',
                stopReason: 'stop',
            },
        ]

        const result = detectSubAgentAnomalies(entries, 'completed', 500_000)
        expect(result).toEqual({
            hasSlowStep: true,
            slowStepMs: SLOW_STEP_THRESHOLD_MS + 15_000,
            liveSlowStepMs: null,
            historicalSlowStepMs: SLOW_STEP_THRESHOLD_MS + 15_000,
            isLiveSlowStep: false,
            hasConsecutiveToolErrors: false,
            consecutiveToolErrors: 0,
            trailingToolErrors: 0,
        })
    })

    it('detects a completed slow toolResult using persisted durationMs', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'a1',
                sessionId: 'ag-1',
                createdAt: 1_000,
                completedAt: 3_000,
                kind: 'assistant',
                content: [
                    {
                        type: 'toolCall',
                        id: 'call_1',
                        name: 'bash',
                        arguments: { command: 'pnpm test' },
                    },
                ],
                status: 'done',
                stopReason: 'toolUse',
            },
            {
                id: 'tr1',
                sessionId: 'ag-1',
                createdAt: 213_000,
                kind: 'toolResult',
                toolCallId: 'call_1',
                toolName: 'bash',
                content: [{ type: 'text', text: 'ok' }],
                isError: false,
                durationMs: 210_000,
            },
            {
                id: 'a2',
                sessionId: 'ag-1',
                createdAt: 213_000,
                completedAt: 215_000,
                kind: 'assistant',
                content: [{ type: 'text', text: 'Tests passed' }],
                status: 'done',
                stopReason: 'stop',
            },
        ]

        const result = detectSubAgentAnomalies(entries, 'completed', 300_000)
        expect(result.hasSlowStep).toBe(true)
        expect(result.slowStepMs).toBe(210_000)
        expect(result.isLiveSlowStep).toBe(false)
    })

    it('does not flag fast steps across a long idle gap between turns', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'u1',
                sessionId: 'ag-1',
                createdAt: 1_000,
                kind: 'user',
                content: [{ type: 'text', text: 'Turn 1' }],
            },
            {
                id: 'a1',
                sessionId: 'ag-1',
                createdAt: 1_000,
                completedAt: 5_000,
                kind: 'assistant',
                content: [{ type: 'text', text: 'Done 1' }],
                status: 'done',
                stopReason: 'stop',
            },
            {
                id: 'u2',
                sessionId: 'ag-1',
                createdAt: 1_000_000,
                kind: 'user',
                content: [{ type: 'text', text: 'Turn 2' }],
            },
            {
                id: 'a2',
                sessionId: 'ag-1',
                createdAt: 1_000_000,
                completedAt: 1_008_000,
                kind: 'assistant',
                content: [{ type: 'text', text: 'Done 2' }],
                status: 'done',
                stopReason: 'stop',
            },
        ]

        const result = detectSubAgentAnomalies(entries, 'completed', 2_000_000)
        expect(result.hasSlowStep).toBe(false)
        expect(result.slowStepMs).toBeNull()
    })

    it('detects a live slow step while running (streaming assistant and in-flight tool)', () => {
        const streamingEntries: ConversationEntry[] = [
            {
                id: 'u1',
                sessionId: 'ag-1',
                createdAt: 10_000,
                kind: 'user',
                content: [{ type: 'text', text: 'Work' }],
            },
            {
                id: 'a1',
                sessionId: 'ag-1',
                createdAt: 12_000,
                kind: 'assistant',
                content: [{ type: 'text', text: 'Thinking...' }],
                status: 'streaming',
                stopReason: 'pending',
            },
        ]

        const beforeThreshold = detectSubAgentAnomalies(
            streamingEntries,
            'running',
            12_000 + SLOW_STEP_THRESHOLD_MS - 1,
        )
        expect(beforeThreshold.hasSlowStep).toBe(false)
        expect(beforeThreshold.isLiveSlowStep).toBe(false)

        const atThreshold = detectSubAgentAnomalies(
            streamingEntries,
            'running',
            12_000 + SLOW_STEP_THRESHOLD_MS,
        )
        expect(atThreshold.hasSlowStep).toBe(true)
        expect(atThreshold.isLiveSlowStep).toBe(true)
        expect(atThreshold.slowStepMs).toBe(SLOW_STEP_THRESHOLD_MS)

        // When no longer running, a dangling streaming entry is not treated as a live slow step.
        const aborted = detectSubAgentAnomalies(
            streamingEntries,
            'aborted',
            12_000 + SLOW_STEP_THRESHOLD_MS + 60_000,
        )
        expect(aborted.hasSlowStep).toBe(false)
        expect(aborted.isLiveSlowStep).toBe(false)

        // In-flight tool execution after completed toolUse assistant
        const runningToolEntries: ConversationEntry[] = [
            {
                id: 'a1',
                sessionId: 'ag-1',
                createdAt: 10_000,
                completedAt: 15_000,
                kind: 'assistant',
                content: [
                    {
                        type: 'toolCall',
                        id: 'call_slow',
                        name: 'bash',
                        arguments: { command: 'sleep 200' },
                    },
                ],
                status: 'done',
                stopReason: 'toolUse',
            },
        ]
        const liveTool = detectSubAgentAnomalies(
            runningToolEntries,
            'running',
            15_000 + SLOW_STEP_THRESHOLD_MS + 5_000,
        )
        expect(liveTool.hasSlowStep).toBe(true)
        expect(liveTool.isLiveSlowStep).toBe(true)
        expect(liveTool.slowStepMs).toBe(SLOW_STEP_THRESHOLD_MS + 5_000)
    })

    it('tracks consecutive tool errors across assistant steps and resets on success', () => {
        const makeToolErr = (id: string): ConversationEntry => ({
            id: `tr-${id}`,
            sessionId: 'ag-1',
            createdAt: 1_000,
            kind: 'toolResult',
            toolCallId: id,
            toolName: 'bash',
            content: [{ type: 'text', text: 'failed' }],
            isError: true,
            durationMs: 100,
        })
        const makeToolOk = (id: string): ConversationEntry => ({
            id: `tr-${id}`,
            sessionId: 'ag-1',
            createdAt: 1_000,
            kind: 'toolResult',
            toolCallId: id,
            toolName: 'bash',
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            durationMs: 100,
        })
        const makeAssistant = (id: string): ConversationEntry => ({
            id,
            sessionId: 'ag-1',
            createdAt: 900,
            completedAt: 950,
            kind: 'assistant',
            content: [{ type: 'text', text: 'retrying' }],
            status: 'done',
            stopReason: 'toolUse',
        })

        // 2 consecutive errors -> below threshold
        const twoErrors = detectSubAgentAnomalies(
            [makeToolErr('1'), makeAssistant('a1'), makeToolErr('2')],
            'running',
            2_000,
        )
        expect(twoErrors.hasConsecutiveToolErrors).toBe(false)
        expect(twoErrors.consecutiveToolErrors).toBe(2)

        // 2 errors, then 1 success, then 2 errors -> still below threshold (max streak = 2)
        const brokenStreak = detectSubAgentAnomalies(
            [
                makeToolErr('1'),
                makeToolErr('2'),
                makeToolOk('3'),
                makeToolErr('4'),
                makeToolErr('5'),
            ],
            'completed',
            2_000,
        )
        expect(brokenStreak.hasConsecutiveToolErrors).toBe(false)
        expect(brokenStreak.consecutiveToolErrors).toBe(2)
        expect(brokenStreak.trailingToolErrors).toBe(2)

        // 3 consecutive errors across steps, followed by a success -> flagged with max streak = 3
        const threeStreak = detectSubAgentAnomalies(
            [
                makeToolErr('1'),
                makeAssistant('a1'),
                makeToolErr('2'),
                makeAssistant('a2'),
                makeToolErr('3'),
                makeAssistant('a3'),
                makeToolOk('4'),
            ],
            'completed',
            2_000,
        )
        expect(threeStreak.hasConsecutiveToolErrors).toBe(true)
        expect(threeStreak.consecutiveToolErrors).toBe(CONSECUTIVE_TOOL_ERRORS_THRESHOLD)
        expect(threeStreak.trailingToolErrors).toBe(0)
    })

    it('detects both slow steps and consecutive tool errors from projected DisplayMessage[]', () => {
        const displayMessages = [
            {
                kind: 'message',
                id: 'u1',
                sessionId: 'ag-1',
                role: 'user',
                content: 'Fix build',
                createdAt: 1_000,
            },
            {
                kind: 'message',
                id: 'a1',
                sessionId: 'ag-1',
                role: 'assistant',
                content: '',
                status: 'done',
                createdAt: 2_000,
                completedAt: 10_000,
                parts: [
                    {
                        type: 'tool_call',
                        id: 't1',
                        name: 'bash',
                        args: {},
                        status: 'error',
                        isError: true,
                        durationMs: 500,
                    },
                    {
                        type: 'tool_call',
                        id: 't2',
                        name: 'bash',
                        args: {},
                        status: 'error',
                        isError: true,
                        durationMs: 195_000,
                    },
                    {
                        type: 'tool_call',
                        id: 't3',
                        name: 'bash',
                        args: {},
                        status: 'error',
                        isError: true,
                        durationMs: 400,
                    },
                ],
            },
        ]

        const result = detectSubAgentAnomalies(displayMessages, 'completed', 500_000)
        expect(result).toEqual({
            hasSlowStep: true,
            slowStepMs: 195_000,
            liveSlowStepMs: null,
            historicalSlowStepMs: 195_000,
            isLiveSlowStep: false,
            hasConsecutiveToolErrors: true,
            consecutiveToolErrors: 3,
            trailingToolErrors: 3,
        })
    })

    it('does not falsely flag a DisplayMessage combining 2m LLM generation and 2m tool execution as a 3m slow step', () => {
        // Projected DisplayMessage with unaggregated assistantCompletedAt (2m) + tool (2m) -> aggregated completedAt = 4m.
        const projectedWithAssistantCompletedAt = [
            {
                kind: 'message',
                id: 'a1',
                sessionId: 'ag-1',
                role: 'assistant',
                content: '',
                status: 'done',
                createdAt: 1_000,
                assistantCompletedAt: 121_000,
                completedAt: 241_000,
                parts: [
                    {
                        type: 'tool_call',
                        id: 't1',
                        name: 'bash',
                        args: {},
                        status: 'done',
                        durationMs: 120_000,
                    },
                ],
            },
        ]
        const resultWithTs = detectSubAgentAnomalies(
            projectedWithAssistantCompletedAt,
            'completed',
            300_000,
        )
        expect(resultWithTs.hasSlowStep).toBe(false)
        expect(resultWithTs.slowStepMs).toBeNull()

        // Legacy DisplayMessage without assistantCompletedAt but with tool_call parts also avoids false positive.
        const legacyWithToolCalls = [
            {
                kind: 'message',
                id: 'a2',
                sessionId: 'ag-1',
                role: 'assistant',
                content: '',
                status: 'done',
                createdAt: 1_000,
                completedAt: 241_000,
                parts: [
                    {
                        type: 'tool_call',
                        id: 't2',
                        name: 'bash',
                        args: {},
                        status: 'done',
                        durationMs: 120_000,
                    },
                ],
            },
        ]
        const legacyResult = detectSubAgentAnomalies(
            legacyWithToolCalls,
            'completed',
            300_000,
        )
        expect(legacyResult.hasSlowStep).toBe(false)
        expect(legacyResult.slowStepMs).toBeNull()

        // Pure text-only DisplayMessage without tool calls still uses completedAt - createdAt.
        const pureTextSlow = [
            {
                kind: 'message',
                id: 'a3',
                sessionId: 'ag-1',
                role: 'assistant',
                content: 'Long analysis',
                status: 'done',
                createdAt: 1_000,
                completedAt: 201_000,
                parts: [{ type: 'text', text: 'Long analysis' }],
            },
        ]
        const pureTextResult = detectSubAgentAnomalies(
            pureTextSlow,
            'completed',
            300_000,
        )
        expect(pureTextResult.hasSlowStep).toBe(true)
        expect(pureTextResult.historicalSlowStepMs).toBe(200_000)
    })

    it('tracks liveSlowStepMs separately from historicalSlowStepMs when both exist', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'a-hist',
                sessionId: 'ag-1',
                createdAt: 0,
                completedAt: 600_000, // 10 minutes historical slow step
                kind: 'assistant',
                content: [{ type: 'text', text: 'Long prior step' }],
                status: 'done',
                stopReason: 'stop',
            },
            {
                id: 'a-live',
                sessionId: 'ag-1',
                createdAt: 700_000,
                kind: 'assistant',
                content: [{ type: 'text', text: 'Still running...' }],
                status: 'streaming',
                stopReason: 'pending',
            },
        ]

        // 3m 30s (210_000ms) into the live step alongside a 10m (600_000ms) historical step.
        const result = detectSubAgentAnomalies(entries, 'running', 910_000)
        expect(result.hasSlowStep).toBe(true)
        expect(result.isLiveSlowStep).toBe(true)
        expect(result.liveSlowStepMs).toBe(210_000)
        expect(result.historicalSlowStepMs).toBe(600_000)
        expect(result.slowStepMs).toBe(600_000)
    })
})
