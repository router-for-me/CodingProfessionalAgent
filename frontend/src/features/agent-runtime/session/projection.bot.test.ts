import { describe, expect, it } from 'vitest'
import {
    hasNewVisibleBotReply,
    hasRenderableVisibleBotToolArgs,
    hasVisibleBotAssistantEntryContent,
    projectConversation,
    snapshotVisibleBotReplies,
} from './projection'
import type { ConversationEntry } from './types'
import { groupCompactActivityParts } from '../../../../../plugins/bundled/cpa.core.chat/renderer/utils/toolActivity'

describe('projectConversation (bot internal visibility)', () => {
    it('omits pure background silent internal turns completely', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'u-internal-1',
                sessionId: 'bot-sess-1',
                createdAt: 1000,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[CPA Bot Self-Trigger Wakeup]' }],
            },
            {
                id: 'a-internal-1',
                sessionId: 'bot-sess-1',
                createdAt: 1001,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    { type: 'thinking', thinking: 'Checking system status quietly...' },
                    { type: 'text', text: 'Let me run a quick shell check.' },
                    { type: 'toolCall', id: 'tc-bash', name: 'bash', arguments: { command: 'uptime' } },
                    { type: 'toolCall', id: 'tc-read', name: 'read', arguments: { path: '/tmp/log.txt' } },
                    { type: 'toolCall', id: 'tc-spawn', name: 'spawn_agent', arguments: { name: 'helper', prompt: 'check' } },
                    { type: 'toolCall', id: 'tc-timer', name: 'bot_set_timer', arguments: { delay_seconds: 300 } },
                ],
            },
            {
                id: 'tr-bash',
                sessionId: 'bot-sess-1',
                createdAt: 1002,
                kind: 'toolResult',
                visibility: 'internal',
                toolCallId: 'tc-bash',
                toolName: 'bash',
                content: [{ type: 'text', text: 'up 5 days' }],
                isError: false,
            },
            {
                id: 'tr-read',
                sessionId: 'bot-sess-1',
                createdAt: 1003,
                kind: 'toolResult',
                visibility: 'internal',
                toolCallId: 'tc-read',
                toolName: 'read',
                content: [{ type: 'text', text: 'ok' }],
                isError: false,
            },
            {
                id: 'tr-spawn',
                sessionId: 'bot-sess-1',
                createdAt: 1004,
                kind: 'toolResult',
                visibility: 'internal',
                toolCallId: 'tc-spawn',
                toolName: 'spawn_agent',
                content: [{ type: 'text', text: 'done' }],
                isError: false,
            },
            {
                id: 'tr-timer',
                sessionId: 'bot-sess-1',
                createdAt: 1005,
                kind: 'toolResult',
                visibility: 'internal',
                toolCallId: 'tc-timer',
                toolName: 'bot_set_timer',
                content: [{ type: 'text', text: 'scheduled' }],
                isError: false,
            },
            {
                id: 'a-internal-2',
                sessionId: 'bot-sess-1',
                createdAt: 1006,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'All quiet, nothing to report.' }],
            },
        ]

        expect(projectConversation(entries)).toEqual([])
    })

    it('keeps only bot_notify_user and ask tool calls from internal assistant entries', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'u-internal-2',
                sessionId: 'bot-sess-1',
                createdAt: 2000,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[CPA Bot Self-Trigger Wakeup]' }],
            },
            {
                id: 'a-internal-notify',
                sessionId: 'bot-sess-1',
                createdAt: 2001,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    { type: 'thinking', thinking: 'Disk is 95% full!' },
                    { type: 'text', text: 'Internal monologue that must not leak.' },
                    { type: 'toolCall', id: 'tc-bash-2', name: 'bash', arguments: { command: 'df -h' } },
                    {
                        type: 'toolCall',
                        id: 'tc-notify',
                        name: 'bot_notify_user',
                        arguments: { message: 'Disk usage reached 95%' },
                    },
                    {
                        type: 'toolCall',
                        id: 'tc-ask',
                        name: 'ask',
                        arguments: { question: 'Should I clean old logs?' },
                    },
                ],
            },
            {
                id: 'tr-bash-2',
                sessionId: 'bot-sess-1',
                createdAt: 2002,
                kind: 'toolResult',
                visibility: 'internal',
                toolCallId: 'tc-bash-2',
                toolName: 'bash',
                content: [{ type: 'text', text: '95%' }],
                isError: false,
            },
            {
                id: 'tr-notify',
                sessionId: 'bot-sess-1',
                createdAt: 2003,
                kind: 'toolResult',
                visibility: 'internal',
                toolCallId: 'tc-notify',
                toolName: 'bot_notify_user',
                content: [{ type: 'text', text: 'Notification delivered.' }],
                displayMetadata: {
                    kind: 'bot_user_notification',
                    message: 'Disk usage reached 95%',
                },
                isError: false,
            },
            {
                id: 'tr-ask',
                sessionId: 'bot-sess-1',
                createdAt: 2004,
                kind: 'toolResult',
                visibility: 'internal',
                toolCallId: 'tc-ask',
                toolName: 'ask',
                content: [{ type: 'text', text: 'User selected: Yes' }],
                isError: false,
            },
        ]

        const projected = projectConversation(entries)
        expect(projected).toHaveLength(1)
        const msg = projected[0]
        expect(msg.kind).toBe('message')
        if (msg.kind === 'message') {
            expect(msg.id).toBe('a-internal-notify')
            expect(msg.role).toBe('assistant')
            expect(msg.content).toBe('')
            const parts = msg.parts ?? []
            expect(parts.map((p) => (p.type === 'tool_call' ? p.name : p.type))).toEqual([
                'bot_notify_user',
                'ask',
            ])
            const notifyPart = parts[0]!
            expect(notifyPart.type).toBe('tool_call')
            if (notifyPart.type === 'tool_call') {
                expect(notifyPart.details).toEqual({
                    kind: 'bot_user_notification',
                    message: 'Disk usage reached 95%',
                })
            }
        }
    })

    it('preserves visible user turns, assistant replies, and system alert entries untouched', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'u-vis',
                sessionId: 'bot-sess-1',
                createdAt: 3000,
                kind: 'user',
                visibility: 'visible',
                content: [{ type: 'text', text: 'What is the current status?' }],
            },
            {
                id: 'a-vis',
                sessionId: 'bot-sess-1',
                createdAt: 3001,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [
                    { type: 'thinking', thinking: 'Checking...' },
                    { type: 'text', text: 'Everything is healthy.' },
                ],
            },
            {
                id: 'alert-vis',
                sessionId: 'bot-sess-1',
                createdAt: 3002,
                kind: 'assistant',
                visibility: 'visible',
                status: 'error',
                stopReason: 'error',
                errorMessage: 'Bot paused after 3 consecutive fallback failures',
                content: [{ type: 'text', text: 'Bot paused after 3 consecutive fallback failures' }],
            },
        ]

        const projected = projectConversation(entries)
        expect(projected).toHaveLength(3)
        expect(projected.map((m) => m.id)).toEqual(['u-vis', 'a-vis', 'alert-vis'])
    })

    it('hides internal compaction dividers while retaining visible compaction dividers', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'cmp-internal',
                sessionId: 'bot-sess-1',
                createdAt: 4000,
                kind: 'compaction',
                visibility: 'internal',
                summary: 'Silent bot compaction summary',
                firstKeptEntryId: 'u-vis-after',
                tokensBefore: 100_000,
            },
            {
                id: 'cmp-visible',
                sessionId: 'bot-sess-1',
                createdAt: 4001,
                kind: 'compaction',
                summary: 'Visible compaction summary',
                firstKeptEntryId: 'u-vis-after',
                tokensBefore: 80_000,
            },
        ]
        const projected = projectConversation(entries)
        expect(projected).toHaveLength(1)
        expect(projected[0].kind).toBe('compaction')
        if (projected[0].kind === 'compaction') {
            expect(projected[0].id).toBe('cmp-visible')
        }

        // In Bot sessions, all compaction entries (internal, visible, or legacy unmarked) stay hidden.
        const botProjected = projectConversation(entries, { isBotSession: true })
        expect(botProjected).toEqual([])
    })

    it('emits standalone segment in compact activity mode for bot_notify_user renderers with groupKey=standalone', () => {
        const parts: any[] = [
            { type: 'tool_call', id: 'tc-1', name: 'bash', args: { command: 'ls' }, status: 'done' },
            {
                type: 'tool_call',
                id: 'tc-notify',
                name: 'bot_notify_user',
                args: { message: 'Actionable alert' },
                status: 'done',
            },
        ]
        const renderers = [
            {
                id: 'bot-notify-card',
                target: 'part',
                groupKey: 'standalone',
                matches: (p: any) => p?.type === 'tool_call' && p?.name === 'bot_notify_user',
            },
        ]
        const segments = groupCompactActivityParts(parts, { renderers })
        expect(segments).toHaveLength(2)
        expect(segments[0].type).toBe('tools')
        expect(segments[1]).toEqual({
            type: 'part',
            part: parts[1],
        })
    })

    it('suppresses system-triggered Bot wakeup prompts and [System notice] entries even when legacy visibility is missing', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'u-legacy-init',
                sessionId: 'bot-sess-1',
                createdAt: 1000,
                kind: 'user',
                content: [{ type: 'text', text: '[CPA Bot Initial Wakeup] You have been started or resumed.' }],
            },
            {
                id: 'a-legacy-init-silent',
                sessionId: 'bot-sess-1',
                createdAt: 1001,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Internal silent monologue that must stay hidden.' }],
            },
            {
                id: 'u-legacy-fallback',
                sessionId: 'bot-sess-1',
                createdAt: 1500,
                kind: 'user',
                content: [{
                    type: 'text',
                    text: '[CPA Bot 3-Minute Fallback Reminder] Your previous run finished without scheduling a valid future self-trigger timer. Review current state.',
                }],
            },
            {
                id: 'a-legacy-notify',
                sessionId: 'bot-sess-1',
                createdAt: 1501,
                kind: 'assistant',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    { type: 'text', text: 'Hidden internal reasoning' },
                    {
                        type: 'toolCall',
                        id: 'tc-notify-legacy',
                        name: 'bot_notify_user',
                        arguments: { message: 'Legacy alert still visible' },
                    },
                ],
            },
            {
                id: 'u-real-user',
                sessionId: 'bot-sess-1',
                createdAt: 2000,
                kind: 'user',
                content: [{ type: 'text', text: 'Status check please' }],
            },
            {
                id: 'u-sys-notice',
                sessionId: 'bot-sess-1',
                createdAt: 2001,
                kind: 'user',
                content: [{ type: 'text', text: '[System notice] Code Mode executor unavailable; using direct tools.' }],
            },
            {
                id: 'a-real-reply',
                sessionId: 'bot-sess-1',
                createdAt: 2002,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'All systems nominal.' }],
            },
        ]

        const projected = projectConversation(entries, { isBotSession: true })
        expect(projected.map((m) => m.id)).toEqual([
            'a-legacy-notify',
            'u-real-user',
            'a-real-reply',
        ])
        const notifyMsg = projected[0]
        if (notifyMsg?.kind === 'message') {
            expect(notifyMsg.content).toBe('')
            expect(notifyMsg.turnBoundaryId).toBe('u-legacy-fallback')
            expect(notifyMsg.parts?.map((p) => (p.type === 'tool_call' ? p.name : p.type))).toEqual([
                'bot_notify_user',
            ])
        }
        const replyMsg = projected[2]
        if (replyMsg?.kind === 'message') {
            expect(replyMsg.turnBoundaryId).toBeUndefined()
            expect(replyMsg.content).toBe('All systems nominal.')
        }
    })

    it('emits distinct turnBoundaryId values for consecutive internal Bot notifications and circuit-breaker alerts', () => {
        const entries: ConversationEntry[] = [
            {
                id: 'u-user-1',
                sessionId: 'bot-sess-1',
                createdAt: 1000,
                kind: 'user',
                visibility: 'visible',
                content: [{ type: 'text', text: 'Keep watching' }],
            },
            {
                id: 'a-reply-1',
                sessionId: 'bot-sess-1',
                createdAt: 1001,
                kind: 'assistant',
                visibility: 'visible',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Will do.' }],
            },
            {
                id: 'u-wake-1',
                sessionId: 'bot-sess-1',
                createdAt: 2000,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[CPA Bot Self-Trigger Wakeup]' }],
            },
            {
                id: 'a-notify-1',
                sessionId: 'bot-sess-1',
                createdAt: 2001,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    { type: 'toolCall', id: 'tc-n1', name: 'bot_notify_user', arguments: { message: 'Alert 1' } },
                ],
            },
            {
                id: 'u-wake-2',
                sessionId: 'bot-sess-1',
                createdAt: 3000,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[CPA Bot Self-Trigger Wakeup]' }],
            },
            {
                id: 'a-notify-2',
                sessionId: 'bot-sess-1',
                createdAt: 3001,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    { type: 'toolCall', id: 'tc-n2', name: 'bot_notify_user', arguments: { message: 'Alert 2' } },
                ],
            },
            {
                id: 'bot-alert-99',
                sessionId: 'bot-sess-1',
                createdAt: 4000,
                kind: 'assistant',
                visibility: 'visible',
                status: 'error',
                stopReason: 'error',
                errorMessage: 'HTTP 503',
                content: [{ type: 'text', text: 'Bot Auto-Paused' }],
            },
        ]

        const projected = projectConversation(entries)
        expect(projected.map((m) => m.id)).toEqual([
            'u-user-1',
            'a-reply-1',
            'a-notify-1',
            'a-notify-2',
            'bot-alert-99',
        ])
        expect((projected[1] as any).turnBoundaryId).toBeUndefined()
        expect((projected[2] as any).turnBoundaryId).toBe('u-wake-1')
        expect((projected[3] as any).turnBoundaryId).toBe('u-wake-2')
        expect((projected[4] as any).turnBoundaryId).toBe('bot-alert-99')
    })

    it('never swallows real user questions mentioning Bot wakeup text in normal chats or explicit visible Bot turns', () => {
        const normalChatEntries: ConversationEntry[] = [
            {
                id: 'u-normal-quote',
                sessionId: 'normal-sess-1',
                createdAt: 1000,
                kind: 'user',
                content: [{ type: 'text', text: '[CPA Bot Initial Wakeup] What does this log line mean?' }],
            },
            {
                id: 'a-normal-answer',
                sessionId: 'normal-sess-1',
                createdAt: 1001,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'It marks the initial autonomous wakeup turn.' }],
            },
        ]

        const normalProjected = projectConversation(normalChatEntries)
        expect(normalProjected.map((m) => m.id)).toEqual(['u-normal-quote', 'a-normal-answer'])

        const explicitVisibleBotEntries: ConversationEntry[] = [
            {
                id: 'u-visible-quote',
                sessionId: 'bot-sess-1',
                createdAt: 2000,
                kind: 'user',
                visibility: 'visible',
                content: [{ type: 'text', text: '[CPA Bot Initial Wakeup] You have been started or resumed.' }],
            },
            {
                id: 'a-visible-answer',
                sessionId: 'bot-sess-1',
                createdAt: 2001,
                kind: 'assistant',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Understood.' }],
            },
        ]

        const visibleBotProjected = projectConversation(explicitVisibleBotEntries, {
            isBotSession: true,
        })
        expect(visibleBotProjected.map((m) => m.id)).toEqual([
            'u-visible-quote',
            'a-visible-answer',
        ])
    })

    it('detects whether a Bot run sent new user-visible dialog content vs silent background execution', () => {
        const baseEntries: ConversationEntry[] = [
            {
                id: 'u-1',
                sessionId: 'bot-sess-1',
                createdAt: 1000,
                kind: 'user',
                visibility: 'visible',
                content: [{ type: 'text', text: 'Check service health' }],
            },
            {
                id: 'a-1',
                sessionId: 'bot-sess-1',
                createdAt: 1001,
                kind: 'assistant',
                visibility: 'visible',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Checking now.' }],
            },
        ]
        const baseline = snapshotVisibleBotReplies(baseEntries)

        // Silent internal wakeup with internal text + internal tools produces no new visible Bot reply
        const afterSilentRun: ConversationEntry[] = [
            ...baseEntries,
            {
                id: 'u-wake',
                sessionId: 'bot-sess-1',
                createdAt: 2000,
                kind: 'user',
                visibility: 'internal',
                content: [{ type: 'text', text: '[CPA Bot Self-Trigger Wakeup]' }],
            },
            {
                id: 'a-wake',
                sessionId: 'bot-sess-1',
                createdAt: 2001,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    { type: 'text', text: 'Everything looks fine internally.' },
                    { type: 'toolCall', id: 'tc-timer', name: 'bot_set_timer', arguments: { delay_seconds: 300 } },
                ],
            },
        ]
        expect(hasNewVisibleBotReply(baseline, afterSilentRun)).toBe(false)
        expect(hasVisibleBotAssistantEntryContent(afterSilentRun[3] as any)).toBe(false)

        // Visible turn that only calls hidden internal tools (no visible text or user notification) produces no new visible reply
        const afterHiddenToolOnlyVisibleTurn: ConversationEntry[] = [
            ...baseEntries,
            {
                id: 'a-hidden-tools',
                sessionId: 'bot-sess-1',
                createdAt: 2100,
                kind: 'assistant',
                visibility: 'visible',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    { type: 'thinking', thinking: 'Checking background tasks' },
                    { type: 'toolCall', id: 'tc-list', name: 'bot_list_subagents', arguments: {} },
                ],
            },
        ]
        expect(hasNewVisibleBotReply(baseline, afterHiddenToolOnlyVisibleTurn)).toBe(false)
        expect(hasVisibleBotAssistantEntryContent(afterHiddenToolOnlyVisibleTurn[2] as any)).toBe(false)

        // Internal turn that calls bot_notify_user with non-empty message produces visible content
        const afterNotify: ConversationEntry[] = [
            ...afterSilentRun,
            {
                id: 'a-notify',
                sessionId: 'bot-sess-1',
                createdAt: 2200,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    {
                        type: 'toolCall',
                        id: 'tc-notify',
                        name: 'bot_notify_user',
                        arguments: { message: 'Latency exceeded 1s' },
                    },
                ],
            },
        ]
        expect(hasNewVisibleBotReply(baseline, afterNotify)).toBe(true)
        expect(hasVisibleBotAssistantEntryContent(afterNotify[4] as any)).toBe(true)

        // Visible turn with actual reply text produces visible content
        const afterVisibleReply: ConversationEntry[] = [
            ...baseEntries,
            {
                id: 'a-reply-2',
                sessionId: 'bot-sess-1',
                createdAt: 2300,
                kind: 'assistant',
                visibility: 'visible',
                status: 'done',
                stopReason: 'stop',
                content: [{ type: 'text', text: 'Health check complete: all services healthy.' }],
            },
        ]
        expect(hasNewVisibleBotReply(baseline, afterVisibleReply)).toBe(true)
        expect(hasVisibleBotAssistantEntryContent(afterVisibleReply[2] as any)).toBe(true)

        // Tool argument renderability guard (rejects missing/blank required fields & aborted/errored calls)
        expect(hasRenderableVisibleBotToolArgs('bot_notify_user', { message: '   ' })).toBe(false)
        expect(hasRenderableVisibleBotToolArgs('bot_notify_user', { notify_system: true })).toBe(false)
        expect(hasRenderableVisibleBotToolArgs('bot_notify_user', { message: 'Alert!' })).toBe(true)
        expect(hasRenderableVisibleBotToolArgs('ask', { question: '   ' })).toBe(false)
        expect(hasRenderableVisibleBotToolArgs('ask', { question: 'Proceed?' })).toBe(true)
        expect(hasRenderableVisibleBotToolArgs('bot_set_timer', { delay_seconds: 60 })).toBe(false)

        // Aborted internal entry with unexecuted bot_notify_user MUST NOT count as sent content
        expect(
            hasVisibleBotAssistantEntryContent({
                id: 'a-aborted-notify',
                sessionId: 'bot-sess-1',
                createdAt: 2400,
                kind: 'assistant',
                visibility: 'internal',
                status: 'aborted',
                stopReason: 'aborted',
                content: [
                    {
                        type: 'toolCall',
                        id: 'tc-aborted',
                        name: 'bot_notify_user',
                        arguments: { message: 'Interrupted' },
                    },
                ],
            }),
        ).toBe(false)

        // Errored bot_notify_user toolResult MUST NOT count as delivered visible content
        const afterErroredNotify: ConversationEntry[] = [
            ...afterSilentRun,
            {
                id: 'a-err-notify',
                sessionId: 'bot-sess-1',
                createdAt: 2500,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    {
                        type: 'toolCall',
                        id: 'tc-err-notify',
                        name: 'bot_notify_user',
                        arguments: { message: 'Failed delivery' },
                    },
                ],
            },
            {
                id: 'tr-err-notify',
                sessionId: 'bot-sess-1',
                createdAt: 2501,
                kind: 'toolResult',
                toolCallId: 'tc-err-notify',
                toolName: 'bot_notify_user',
                isError: true,
                content: [{ type: 'text', text: 'Validation failed' }],
            },
        ]
        expect(hasNewVisibleBotReply(baseline, afterErroredNotify)).toBe(false)

        // Appending displayMetadata after mid-run viewing must NOT change the visible signature for the same message
        const notifyBeforeResult: ConversationEntry[] = [
            ...afterSilentRun,
            {
                id: 'a-notify-midrun',
                sessionId: 'bot-sess-1',
                createdAt: 2600,
                kind: 'assistant',
                visibility: 'internal',
                status: 'done',
                stopReason: 'toolUse',
                content: [
                    {
                        type: 'toolCall',
                        id: 'tc-notify-stable',
                        name: 'bot_notify_user',
                        arguments: { message: 'Deploy completed', notify_system: true },
                    },
                ],
            },
        ]
        const notifyAfterResult: ConversationEntry[] = [
            ...notifyBeforeResult,
            {
                id: 'tr-notify-midrun',
                sessionId: 'bot-sess-1',
                createdAt: 2601,
                kind: 'toolResult',
                toolCallId: 'tc-notify-stable',
                toolName: 'bot_notify_user',
                isError: false,
                content: [{ type: 'text', text: 'Notification delivered to the user.' }],
                displayMetadata: {
                    kind: 'bot_user_notification',
                    message: 'Deploy completed',
                    notifySystem: true,
                },
            },
        ]
        const midrunSnapshot = snapshotVisibleBotReplies(notifyBeforeResult)
        expect(hasNewVisibleBotReply(midrunSnapshot, notifyAfterResult)).toBe(false)
    })
})
