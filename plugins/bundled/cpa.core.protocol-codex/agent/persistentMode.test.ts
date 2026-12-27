import { describe, expect, it } from 'vitest'
import type {
    AssistantEntry,
    ConversationEntry,
    ModelCatalogEntry,
    ToolResultEntry,
    UserEntry,
} from '@cpa/plugin-api'
import { CodexConnectionManager } from './codexConnectionManager.js'
import type { NativeBridge } from './types.js'
import { buildCodexRequest } from './codexRequest.js'
import { convertConversationToCodexInput } from './codexMessages.js'
import {
    PERSISTENT_BUDGET_DEACTIVATION_NOTICE,
    PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX,
    PERSISTENT_REMOVAL_NOTICE,
    PERSISTENT_REPLACEMENT_NOTICE,
    PERSISTENT_STEP_TIME_REMINDER_INTERVAL_MS,
    adaptPersistentBudgetInstructions,
    adaptPersistentInstructions,
    clonePersistentSessionState,
    createPersistentSessionState,
    formatPersistentBoundaryKey,
    formatPersistentRemainingDuration,
    formatPersistentUtcTimestamp,
    renderPersistentDeadlineMessage,
    toCodexWireReasoningEffort,
} from './persistentMode.js'

const BASE_EPOCH_MS = Date.UTC(2026, 3, 20, 8, 0, 0) // 2026-04-20 08:00:00 UTC

function makeModel(overrides?: Partial<ModelCatalogEntry>): ModelCatalogEntry {
    return {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra',
        supportsFast: true,
        reasoningLevels: [
            { id: 'low', requestValue: 'low', labelKey: 'composer.reasoning.low' },
            { id: 'medium', requestValue: 'medium', labelKey: 'composer.reasoning.medium' },
            { id: 'high', requestValue: 'high', labelKey: 'composer.reasoning.high' },
            { id: 'xhigh', requestValue: 'xhigh', labelKey: 'composer.reasoning.xhigh' },
            { id: 'persistent', requestValue: 'persistent', labelKey: 'composer.reasoning.persistent' },
        ],
        input: ['text', 'image'],
        contextWindow: 272_000,
        maxTokens: 32_768,
        persistentConfig: {
            instructions: [
                'Stay persistent{{ approval_request_channel }}.',
                '',
                'Call `update_up_next` before sleep.',
                '',
                'Use `functions.send_message_to_user_async` or {{ async_message_tool }} for progress.',
            ].join('\n'),
            turnBudget: {
                instructions: 'Budget instructions. Check clock.curr_time when needed.',
                deadlineTemplate:
                    'Current time: {{ current_time }}. Task deadline: {{ deadline }} ({{ remaining_duration }} remaining).',
                budgetSeconds: 7200,
                refreshIntervalSeconds: 3600,
            },
        },
        ...overrides,
    }
}

function makeUser(id: string, text: string, createdAt: number, reasoningEffort?: string): UserEntry {
    return {
        id,
        sessionId: 'sess-1',
        createdAt,
        kind: 'user',
        content: [{ type: 'text', text }],
        ...(reasoningEffort ? { reasoningEffort } : {}),
    }
}

function makeAssistantText(
    id: string,
    text: string,
    createdAt: number,
    reasoningEffort?: string,
): AssistantEntry {
    return {
        id,
        sessionId: 'sess-1',
        createdAt,
        kind: 'assistant',
        model: 'gpt-6.3-astra',
        status: 'done',
        stopReason: 'stop',
        content: [{ type: 'text', text, signature: `msg_${id}` }],
        ...(reasoningEffort ? { reasoningEffort } : {}),
    }
}

function makeAssistantToolCall(
    id: string,
    callId: string,
    createdAt: number,
    reasoningEffort?: string,
): AssistantEntry {
    return {
        id,
        sessionId: 'sess-1',
        createdAt,
        kind: 'assistant',
        model: 'gpt-6.3-astra',
        status: 'done',
        stopReason: 'toolUse',
        content: [
            {
                type: 'toolCall',
                id: `${callId}|fc_${callId}`,
                name: 'bash',
                arguments: { command: 'ls' },
            },
        ],
        ...(reasoningEffort ? { reasoningEffort } : {}),
    }
}

function makeToolResult(
    id: string,
    toolCallId: string,
    output: string,
    createdAt: number,
): ToolResultEntry {
    return {
        id,
        sessionId: 'sess-1',
        createdAt,
        kind: 'toolResult',
        toolCallId,
        toolName: 'bash',
        isError: false,
        content: [{ type: 'text', text: output }],
    }
}

function developerTexts(items: readonly any[]): string[] {
    return items
        .filter((item) => item.role === 'developer')
        .flatMap((item) => item.content.map((part: any) => part.text))
}

describe('Codex persistent mode protocol support', () => {
    it('maps persistent reasoning effort to wire "disabled" and formats UTC timestamps/durations', () => {
        expect(toCodexWireReasoningEffort('persistent')).toBe('disabled')
        expect(toCodexWireReasoningEffort('PERSISTENT')).toBe('disabled')
        expect(toCodexWireReasoningEffort('xhigh')).toBe('xhigh')
        expect(toCodexWireReasoningEffort(undefined)).toBeUndefined()

        expect(formatPersistentUtcTimestamp(BASE_EPOCH_MS)).toBe('2026-04-20 08:00:00 UTC')
        expect(formatPersistentRemainingDuration(7200)).toBe('2h')
        expect(formatPersistentRemainingDuration(5400)).toBe('1h 30m')
        expect(formatPersistentRemainingDuration(125)).toBe('2m 5s')
        expect(formatPersistentRemainingDuration(45)).toBe('45s')
        expect(
            renderPersistentDeadlineMessage(
                'Now {{ current_time }}, due {{ deadline }} ({{ remaining_duration }} left).',
                BASE_EPOCH_MS,
                BASE_EPOCH_MS + 7200_000,
            ),
        ).toBe('Now 2026-04-20 08:00:00 UTC, due 2026-04-20 10:00:00 UTC (2h left).')
    })

    it('adapts persistent and budget instructions to declared CPA tools', () => {
        const adaptedWithoutCodexInternalTools = adaptPersistentInstructions(
            makeModel().persistentConfig!.instructions!,
            new Set(['read', 'bash', 'todo']),
        )
        expect(adaptedWithoutCodexInternalTools).not.toContain('approval_request_channel')
        expect(adaptedWithoutCodexInternalTools).not.toContain('update_up_next')
        expect(adaptedWithoutCodexInternalTools).not.toContain('send_message_to_user_async')
        expect(adaptedWithoutCodexInternalTools).toContain("the client's progress channel")

        const adaptedWithNativeTools = adaptPersistentInstructions(
            makeModel().persistentConfig!.instructions!,
            new Set(['update_up_next', 'send_message_to_user_async']),
        )
        expect(adaptedWithNativeTools).toContain('update_up_next')
        expect(adaptedWithNativeTools).toContain('`send_message_to_user_async`')

        expect(
            adaptPersistentBudgetInstructions(
                'Check clock.curr_time after thinking.',
                new Set(['bash']),
            ),
        ).toBe('Check the latest UTC time reminder after thinking.')
        expect(
            adaptPersistentBudgetInstructions(
                'Check `clock.curr_time` or clock.curr_time after thinking.',
                new Set(['clock.curr_time']),
            ),
        ).toBe('Check `clock.curr_time` or clock.curr_time after thinking.')
        expect(
            adaptPersistentBudgetInstructions(
                'Check `clock.curr_time` or clock.curr_time after thinking.',
                new Set(['curr_time']),
            ),
        ).toBe('Check `curr_time` or curr_time after thinking.')
    })

    it('builds persistent request with wire reasoning.effort="disabled", <persistent_mode>, turn budget, and time reminder', () => {
        const model = makeModel()
        const req = buildCodexRequest({
            model,
            sessionId: 'sess-1',
            systemPrompt: 'System instructions',
            entries: [makeUser('u1', 'Run full benchmark suite', BASE_EPOCH_MS, 'persistent')],
            tools: [{ name: 'bash', description: 'Run command', parameters: { type: 'object' } }],
            reasoningEffort: 'persistent',
        })

        expect(req.reasoning).toEqual({
            effort: 'disabled',
            summary: 'auto',
        })

        const devMessages = developerTexts(req.input)
        expect(devMessages[0]).toBe('System instructions')
        expect(devMessages[1]).toMatch(/^<persistent_mode>\n[\s\S]+\n<\/persistent_mode>$/)
        expect(devMessages[1]).not.toContain('update_up_next')
        expect(devMessages[2]).toBe(
            '<developer_instructions>Budget instructions. Check the latest UTC time reminder when needed.</developer_instructions>\n\n' +
                'Current time: 2026-04-20 08:00:00 UTC. Task deadline: 2026-04-20 10:00:00 UTC (2h remaining).',
        )
        expect(devMessages[3]).toBe(
            '<current_time_reminder>It is 2026-04-20 08:00:00 UTC.</current_time_reminder>',
        )
    })

    it('skips root turn budget on subagents while keeping <persistent_mode> and honors explicit empty instruction override', () => {
        const model = makeModel()
        const subagentReq = buildCodexRequest({
            model,
            sessionId: 'child-1',
            systemPrompt: 'Subagent system',
            entries: [makeUser('u1', 'Delegated task', BASE_EPOCH_MS, 'persistent')],
            reasoningEffort: 'persistent',
            isSubAgent: true,
        })

        expect(subagentReq.reasoning).toEqual({ effort: 'disabled', summary: 'auto' })
        const subagentDev = developerTexts(subagentReq.input)
        expect(subagentDev.some((t) => t.startsWith('<persistent_mode>'))).toBe(true)
        expect(subagentDev.some((t) => t.startsWith('<developer_instructions>'))).toBe(false)

        const emptyOverrideModel = makeModel({
            persistentConfig: {
                instructions: '',
                turnBudget: model.persistentConfig?.turnBudget,
            },
        })
        const emptyOverrideInput = convertConversationToCodexInput(
            [makeUser('u1', 'Task', BASE_EPOCH_MS, 'persistent')],
            emptyOverrideModel,
            { baseReasoningEffort: 'persistent', targetReasoningEffort: 'persistent' },
        )
        expect(developerTexts(emptyOverrideInput).some((t) => t.startsWith('<persistent_mode>'))).toBe(
            false,
        )
    })

    it('deduplicates <persistent_mode> across persistent turns, renews deadline on new user turns, and emits removal/deactivation notices when switching to high', () => {
        const model = makeModel()
        const turn2Time = BASE_EPOCH_MS + 600_000 // +10m
        const turn3Time = BASE_EPOCH_MS + 1_200_000 // +20m

        const entries: ConversationEntry[] = [
            makeUser('u1', 'Turn 1', BASE_EPOCH_MS, 'persistent'),
            makeAssistantText('a1', 'Done turn 1', BASE_EPOCH_MS + 30_000, 'persistent'),
            makeUser('u2', 'Turn 2 still persistent', turn2Time, 'persistent'),
            makeAssistantText('a2', 'Done turn 2', turn2Time + 30_000, 'persistent'),
            makeUser('u3', 'Turn 3 switch to high', turn3Time, 'high'),
        ]

        const req = buildCodexRequest({
            model,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries,
            reasoningEffort: 'high',
        })

        // Base request effort stays pinned to first turn ("disabled") for prompt cache stability
        expect(req.reasoning).toEqual({ effort: 'disabled', summary: 'auto' })

        const persistentBlocks = developerTexts(req.input).filter((t) =>
            t.startsWith('<persistent_mode>'),
        )
        // 1 activation on Turn 1 + 0 on Turn 2 (deduped) + 1 removal notice on Turn 3
        expect(persistentBlocks).toHaveLength(2)
        expect(persistentBlocks[1]).toBe(
            `<persistent_mode>\n${PERSISTENT_REMOVAL_NOTICE}\n</persistent_mode>`,
        )

        const budgetBlocks = developerTexts(req.input).filter((t) =>
            t.startsWith('<developer_instructions>'),
        )
        // 1 full budget on Turn 1 + 1 fresh full budget on new Turn 2 (matching Codex turn_id snapshot) + 1 deactivation on Turn 3
        expect(budgetBlocks).toHaveLength(3)
        expect(budgetBlocks[1]).toContain(
            '<developer_instructions>Budget instructions. Check the latest UTC time reminder when needed.</developer_instructions>',
        )
        expect(budgetBlocks[1]).not.toContain(PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX)
        expect(budgetBlocks[2]).toBe(
            `<developer_instructions>${PERSISTENT_BUDGET_DEACTIVATION_NOTICE}</developer_instructions>`,
        )

        const configUpdates = req.input.filter((item: any) => item.type === 'configuration_update')
        expect(configUpdates).toEqual([
            { type: 'configuration_update', reasoning: { effort: 'high' } },
        ])
    })

    it('emits replacement notice when catalog persistent instructions change mid-session and maps high -> persistent configuration_update to "disabled"', () => {
        const model = makeModel()
        const entries: ConversationEntry[] = [
            makeUser('u1', 'Start in high', BASE_EPOCH_MS, 'high'),
            makeAssistantText('a1', 'High answer', BASE_EPOCH_MS + 5_000, 'high'),
            makeUser('u2', 'Switch to persistent', BASE_EPOCH_MS + 60_000, 'persistent'),
        ]

        const req = buildCodexRequest({
            model,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries,
            reasoningEffort: 'persistent',
        })

        expect(req.reasoning).toEqual({ effort: 'high', summary: 'auto' })
        const configUpdates = req.input.filter((item: any) => item.type === 'configuration_update')
        expect(configUpdates).toEqual([
            { type: 'configuration_update', reasoning: { effort: 'disabled' } },
        ])

        // Snapshot preservation: Turn 2 recorded V1 instructions; when catalog updates to V2 before Turn 3,
        // Turn 2's historical prefix remains byte-identical and Turn 3 emits PERSISTENT_REPLACEMENT_NOTICE.
        const snapshots = new Map<string, string | null>()
        const turn2Req = buildCodexRequest({
            model,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries,
            reasoningEffort: 'persistent',
            persistentInstructionSnapshots: snapshots,
            recordPersistentInstructionSnapshots: true,
        })

        const trackerModelUpdated = makeModel({
            persistentConfig: {
                ...model.persistentConfig,
                instructions: 'Updated catalog persistent rules.',
            },
        })
        const turn3Entries: ConversationEntry[] = [
            ...entries,
            makeAssistantText('a2', 'Persistent turn 2 reply', BASE_EPOCH_MS + 90_000, 'persistent'),
            makeUser('u3', 'Continue under updated catalog', BASE_EPOCH_MS + 120_000, 'persistent'),
        ]
        const updatedReq = buildCodexRequest({
            model: trackerModelUpdated,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries: turn3Entries,
            reasoningEffort: 'persistent',
            persistentInstructionSnapshots: snapshots,
            recordPersistentInstructionSnapshots: true,
        })

        // Historical prefix through Turn 2 input MUST remain 100% byte-identical for previous_response_id delta
        expect(updatedReq.input.slice(0, turn2Req.input.length)).toEqual(turn2Req.input)

        const persistentBlocks = developerTexts(updatedReq.input).filter((t) =>
            t.startsWith('<persistent_mode>'),
        )
        expect(persistentBlocks).toHaveLength(2)
        expect(persistentBlocks[1]).toBe(
            `<persistent_mode>\n${PERSISTENT_REPLACEMENT_NOTICE}\n\nUpdated catalog persistent rules.\n</persistent_mode>`,
        )
    })

    it('maintains 100% append-only prefix stability across multi-step tool calls, periodic time reminders, deadline renewals, and mid-run switches', () => {
        const model = makeModel()
        const u1 = makeUser('u1', 'Long autonomous run', BASE_EPOCH_MS, 'persistent')
        const a1 = makeAssistantToolCall('a1', 'call_1', BASE_EPOCH_MS + 1_000, 'persistent')
        const tr1 = makeToolResult('tr1', 'call_1', 'step 1 ok', BASE_EPOCH_MS + 30_000)

        // Step 2: 6 minutes later (>= 5 min time reminder threshold)
        const step2Ts = BASE_EPOCH_MS + PERSISTENT_STEP_TIME_REMINDER_INTERVAL_MS + 60_000
        const a2 = makeAssistantToolCall('a2', 'call_2', BASE_EPOCH_MS + 35_000, 'persistent')
        const tr2 = makeToolResult('tr2', 'call_2', 'step 2 ok', step2Ts)

        // Step 3: 65 minutes after start (>= 1h refreshIntervalSeconds -> deadline renewal + time reminder)
        const step3Ts = BASE_EPOCH_MS + 3_900_000
        const a3 = makeAssistantToolCall('a3', 'call_3', step2Ts + 1_000, 'persistent')
        const tr3 = makeToolResult('tr3', 'call_3', 'step 3 ok', step3Ts)

        const inputStep1 = convertConversationToCodexInput([u1], model, {
            baseReasoningEffort: 'persistent',
            targetReasoningEffort: 'persistent',
        })
        const inputStep2 = convertConversationToCodexInput([u1, a1, tr1], model, {
            baseReasoningEffort: 'persistent',
            targetReasoningEffort: 'persistent',
        })
        const inputStep3 = convertConversationToCodexInput([u1, a1, tr1, a2, tr2], model, {
            baseReasoningEffort: 'persistent',
            targetReasoningEffort: 'persistent',
        })
        const inputStep4 = convertConversationToCodexInput(
            [u1, a1, tr1, a2, tr2, a3, tr3],
            model,
            {
                baseReasoningEffort: 'persistent',
                targetReasoningEffort: 'persistent',
            },
        )

        // Every later request MUST preserve the exact earlier input prefix byte-for-byte
        expect(inputStep2.slice(0, inputStep1.length)).toEqual(inputStep1)
        expect(inputStep3.slice(0, inputStep2.length)).toEqual(inputStep2)
        expect(inputStep4.slice(0, inputStep3.length)).toEqual(inputStep3)

        // Step 3 appended a fresh <current_time_reminder> after tr2
        const tail3 = inputStep3[inputStep3.length - 1] as any
        expect(tail3.role).toBe('developer')
        expect(tail3.content[0].text).toContain('<current_time_reminder>It is 2026-04-20 08:06:00 UTC.')

        // Step 4 appended both a renewed task deadline and a fresh <current_time_reminder> after tr3
        const tail4Items = inputStep4.slice(inputStep3.length)
        const tail4Dev = developerTexts(tail4Items)
        expect(tail4Dev.some((t) => t.includes(PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX))).toBe(true)
        expect(
            tail4Dev.some((t) =>
                t.includes('<current_time_reminder>It is 2026-04-20 09:05:00 UTC.'),
            ),
        ).toBe(true)
    })

    it('restores full persistent context after compaction without extending a fixed turn deadline', () => {
        const fixedBudgetModel = makeModel({
            persistentConfig: {
                ...makeModel().persistentConfig,
                turnBudget: {
                    instructions: 'Fixed 2h budget.',
                    deadlineTemplate:
                        'Current time: {{ current_time }}. Task deadline: {{ deadline }} ({{ remaining_duration }} remaining).',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const compactionAtMs = BASE_EPOCH_MS + 500_000 // 08:08:20 UTC (+8m20s after 08:00:00 start)
        const compactionEntry: ConversationEntry = {
            id: 'comp-1',
            sessionId: 'sess-1',
            createdAt: compactionAtMs,
            kind: 'compaction',
            summary: 'Compacted summary checkpoint',
            firstKeptEntryId: 'a-kept',
            openTurnId: 'u-orig',
            openTurnStartedAt: BASE_EPOCH_MS,
        }
        const aKept = makeAssistantToolCall('a-kept', 'call_kept_1', BASE_EPOCH_MS + 5_000, 'persistent')
        const trKept = makeToolResult('tr-kept', 'call_kept_1', 'ok', BASE_EPOCH_MS + 10_000)
        const aNext = makeAssistantToolCall('a-next', 'call_kept_2', BASE_EPOCH_MS + 15_000, 'persistent')
        const trNext = makeToolResult('tr-next', 'call_kept_2', 'ok2', BASE_EPOCH_MS + 20_000)

        const step1 = buildCodexRequest({
            model: fixedBudgetModel,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries: [compactionEntry, aKept, trKept],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        const step2 = buildCodexRequest({
            model: fixedBudgetModel,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries: [compactionEntry, aKept, trKept, aNext, trNext],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })

        expect(step1.reasoning).toEqual({ effort: 'disabled', summary: 'auto' })
        const dev1 = developerTexts(step1.input)
        expect(dev1.some((t) => t.startsWith('<persistent_mode>'))).toBe(true)
        // Deadline stays pinned to 08:00:00 + 2h = 10:00:00 UTC (never extended to 10:08:20 UTC!)
        expect(dev1).toContain(
            '<developer_instructions>Fixed 2h budget.</developer_instructions>\n\n' +
                'Current time: 2026-04-20 08:08:20 UTC. Task deadline: 2026-04-20 10:00:00 UTC (1h 51m remaining).',
        )
        expect(dev1).toContain(
            '<current_time_reminder>It is 2026-04-20 08:08:20 UTC.</current_time_reminder>',
        )
        // Prefix stability across subsequent post-compaction tool steps
        expect(step2.input.slice(0, step1.input.length)).toEqual(step1.input)
    })

    it('never leaks persistent context or disabled wire effort after switching to a model without persistent support', () => {
        const nonReasoningModel: ModelCatalogEntry = {
            ...makeModel(),
            id: 'plain-model',
            reasoningLevels: [],
            persistentConfig: undefined,
        }
        const entries: ConversationEntry[] = [
            makeUser('u1', 'Earlier persistent turn', BASE_EPOCH_MS, 'persistent'),
            makeAssistantText('a1', 'Done', BASE_EPOCH_MS + 5_000, 'persistent'),
            makeUser('u2', 'Follow-up on non-reasoning model', BASE_EPOCH_MS + 60_000),
        ]

        const req = buildCodexRequest({
            model: nonReasoningModel,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries,
        })

        expect(req.reasoning).toBeUndefined()
        const dev = developerTexts(req.input)
        expect(dev.some((t) => t.startsWith('<persistent_mode>'))).toBe(false)
        expect(dev.some((t) => t.startsWith('<developer_instructions>'))).toBe(false)
        expect(dev.some((t) => t.startsWith('<current_time_reminder>'))).toBe(false)
    })

    it('resets open turn state after aborted or errored assistant responses and anchors parallel tool switches to max completion timestamp', () => {
        const model = makeModel()
        const abortedAssistant: AssistantEntry = {
            id: 'a-aborted',
            sessionId: 'sess-1',
            createdAt: BASE_EPOCH_MS + 10_000,
            kind: 'assistant',
            model: model.id,
            content: [{ type: 'toolCall', id: 'call_abort', name: 'bash', arguments: {} }],
            status: 'aborted',
            stopReason: 'aborted',
            reasoningEffort: 'persistent',
        }
        const nextDayMs = BASE_EPOCH_MS + 86_400_000 // +24h
        const afterAbortInput = convertConversationToCodexInput(
            [
                makeUser('u1', 'Turn 1', BASE_EPOCH_MS, 'persistent'),
                abortedAssistant,
                makeUser('u2', 'Next day turn', nextDayMs, 'persistent'),
            ],
            model,
            { baseReasoningEffort: 'persistent', targetReasoningEffort: 'persistent' },
        )
        const budgetBlocks = developerTexts(afterAbortInput).filter((t) =>
            t.startsWith('<developer_instructions>'),
        )
        expect(budgetBlocks).toHaveLength(2)
        expect(budgetBlocks[1]).toContain('Current time: 2026-04-21 08:00:00 UTC.')

        // Tool-execution-phase user stop marks completed toolUse assistant with interrupted: true
        const fixedBudgetModel = makeModel({
            persistentConfig: {
                ...model.persistentConfig,
                turnBudget: {
                    instructions: 'Fixed 2h budget.',
                    deadlineTemplate: 'Current time: {{ current_time }}. Deadline: {{ deadline }}.',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const interruptedToolAssistant: AssistantEntry = {
            id: 'a-tool-interrupted',
            sessionId: 'sess-1',
            createdAt: BASE_EPOCH_MS + 5_000,
            kind: 'assistant',
            model: fixedBudgetModel.id,
            content: [{ type: 'toolCall', id: 'call_int', name: 'bash', arguments: {} }],
            status: 'done',
            stopReason: 'toolUse',
            interrupted: true,
            reasoningEffort: 'persistent',
        }
        const afterToolInterrupt = convertConversationToCodexInput(
            [
                makeUser('u1', 'Turn 1', BASE_EPOCH_MS, 'persistent'),
                interruptedToolAssistant,
                makeToolResult('tr-int', 'call_int', 'partial output before stop', BASE_EPOCH_MS + 6_000),
                makeUser('u2', 'Next day turn after tool stop', nextDayMs, 'persistent'),
            ],
            fixedBudgetModel,
            { baseReasoningEffort: 'persistent', targetReasoningEffort: 'persistent' },
        )
        const interruptedBudgets = developerTexts(afterToolInterrupt).filter((t) =>
            t.startsWith('<developer_instructions>'),
        )
        expect(interruptedBudgets).toHaveLength(2)
        expect(interruptedBudgets[1]).toContain('Deadline: 2026-04-21 10:00:00 UTC.')

        // Parallel tool results recorded in call order where call_1 finished AFTER call_2
        const uHigh = makeUser('u-high', 'Run parallel tools', BASE_EPOCH_MS, 'high')
        const aParallel: AssistantEntry = {
            id: 'a-par',
            sessionId: 'sess-1',
            createdAt: BASE_EPOCH_MS + 1_000,
            kind: 'assistant',
            model: model.id,
            content: [
                { type: 'toolCall', id: 'call_1', name: 'bash', arguments: {} },
                { type: 'toolCall', id: 'call_2', name: 'read', arguments: {} },
            ],
            status: 'done',
            stopReason: 'toolUse',
            reasoningEffort: 'high',
        }
        const trSlowFirst = makeToolResult('tr-1', 'call_1', 'slow done', BASE_EPOCH_MS + 120_000) // +2m
        const trFastSecond = makeToolResult('tr-2', 'call_2', 'fast done', BASE_EPOCH_MS + 10_000) // +10s

        const switchedMidRun = convertConversationToCodexInput(
            [uHigh, aParallel, trSlowFirst, trFastSecond],
            model,
            { baseReasoningEffort: 'high', targetReasoningEffort: 'persistent' },
        )
        const switchedDev = developerTexts(switchedMidRun)
        expect(
            switchedDev.some((t) =>
                t.includes('Current time: 2026-04-20 08:02:00 UTC.'),
            ),
        ).toBe(true)
        expect(
            switchedDev.some((t) =>
                t.includes('<current_time_reminder>It is 2026-04-20 08:02:00 UTC.'),
            ),
        ).toBe(true)
    })

    it('appends a persistent checkpoint without starting a new turn or changing a warmed prefix', () => {
        const model = makeModel()
        const summaryPrompt = makeUser('sum', 'Summarize checkpoint', BASE_EPOCH_MS + 7_200_000)
        for (const base of ['persistent', 'high']) {
            const state = createPersistentSessionState()
            const entries = [
                makeUser('u', 'Work', BASE_EPOCH_MS, base),
                makeAssistantText('a', 'Progress', BASE_EPOCH_MS + 5_000, base),
            ]
            const input = {
                model,
                sessionId: 'sess-1',
                systemPrompt: 'Sys',
                reasoningEffort: 'persistent',
                baseReasoningEffort: base,
                persistentSessionState: state,
            }
            const warm = buildCodexRequest({ ...input, entries })
            const before = clonePersistentSessionState(state)
            const summary = buildCodexRequest({ ...input, entries: [...entries, summaryPrompt], isSummary: true })

            expect(summary.reasoning).toEqual(warm.reasoning)
            expect(summary.input).toEqual([
                ...warm.input,
                { role: 'user', content: [{ type: 'input_text', text: 'Summarize checkpoint' }] },
            ])
            expect(state).toEqual(before)
        }
    })

    it.each(['', 'Old'])('refreshes persistent instructions after the warm prefix (previous: "%s")', (instructions) => {
        const model = makeModel()
        const entries = [makeUser('u', 'Work', BASE_EPOCH_MS, 'persistent')]
        const state = createPersistentSessionState()
        const input = {
            sessionId: 'sess-1', systemPrompt: 'Sys', reasoningEffort: 'persistent', persistentSessionState: state,
        }
        const warm = buildCodexRequest({
            ...input, entries, model: { ...model, persistentConfig: { ...model.persistentConfig, instructions } },
        })
        const before = clonePersistentSessionState(state)
        const summary = buildCodexRequest({
            ...input,
            entries: [...entries, makeUser('sum', 'Summarize', BASE_EPOCH_MS + 7_200_000)],
            model: { ...model, persistentConfig: { ...model.persistentConfig, instructions: 'New' } },
            isSummary: true,
        })
        const notice = instructions ? `${PERSISTENT_REPLACEMENT_NOTICE}\n\n` : ''
        expect(summary.input.slice(0, warm.input.length)).toEqual(warm.input)
        expect(summary.input.slice(warm.input.length)).toMatchObject([
            { role: 'developer', content: [{ text: `<persistent_mode>\n${notice}New\n</persistent_mode>` }] },
            { role: 'user', content: [{ text: 'Summarize' }] },
        ])
        expect(state).toEqual(before)
    })

    it('switches to persistent only after a cached high prefix without starting a summary deadline', () => {
        const entries = [makeUser('u', 'Work', BASE_EPOCH_MS, 'high')]
        const input = {
            model: makeModel(),
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            baseReasoningEffort: 'high',
            persistentSessionState: createPersistentSessionState(),
        }
        const warm = buildCodexRequest({ ...input, entries, reasoningEffort: 'high' })
        const summary = buildCodexRequest({
            ...input,
            entries: [...entries, makeUser('sum', 'Summarize', BASE_EPOCH_MS + 7_200_000)],
            reasoningEffort: 'persistent',
            isSummary: true,
        })
        expect(summary.reasoning?.effort).toBe('high')
        expect(summary.input.slice(0, warm.input.length)).toEqual(warm.input)
        expect(summary.input.slice(warm.input.length)).toMatchObject([
            { type: 'configuration_update', reasoning: { effort: 'disabled' } },
            { role: 'developer', content: [{ text: expect.stringContaining('<persistent_mode>') }] },
            { role: 'user', content: [{ text: 'Summarize' }] },
        ])
    })

    it('does not fabricate a 24-hour budget when the catalog omits or invalidates it, and honors an unset summary effort', () => {
        const noBudgetModel = makeModel({
            persistentConfig: {
                instructions: 'Persistent without budget.',
                turnBudget: null,
            },
        })
        const noBudgetReq = buildCodexRequest({
            model: noBudgetModel,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries: [makeUser('u1', 'Work', BASE_EPOCH_MS, 'persistent')],
            reasoningEffort: 'persistent',
        })
        const noBudgetDev = developerTexts(noBudgetReq.input)
        expect(noBudgetDev.some((t) => t.startsWith('<persistent_mode>'))).toBe(true)
        expect(noBudgetDev.some((t) => t.startsWith('<developer_instructions>'))).toBe(false)

        // An unset summary effort must not implicitly inherit persistent from a pinned base.
        const persistentOnlyModel = makeModel({
            reasoningLevels: [{ id: 'persistent', requestValue: 'persistent' }],
        })
        const warmEntries: ConversationEntry[] = [
            makeUser('u1', 'Work', BASE_EPOCH_MS, 'persistent'),
            makeAssistantText('a1', 'Progress', BASE_EPOCH_MS + 5_000, 'persistent'),
        ]
        const warmReq = buildCodexRequest({
            model: persistentOnlyModel,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries: warmEntries,
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        const summaryReq = buildCodexRequest({
            model: persistentOnlyModel,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries: [...warmEntries, makeUser('u-sum', 'Summarize checkpoint', BASE_EPOCH_MS + 10_000)],
            reasoningEffort: undefined,
            baseReasoningEffort: 'persistent',
            maxOutputTokens: 2048,
            isSummary: true,
        })
        expect(summaryReq.input.slice(0, warmReq.input.length)).toEqual(warmReq.input)
        const summaryTailDev = developerTexts(summaryReq.input.slice(warmReq.input.length))
        expect(summaryTailDev).toContain(
            `<persistent_mode>\n${PERSISTENT_REMOVAL_NOTICE}\n</persistent_mode>`,
        )
        expect(summaryTailDev).toContain(
            `<developer_instructions>${PERSISTENT_BUDGET_DEACTIVATION_NOTICE}</developer_instructions>`,
        )

        // Out-of-range u32 budgetSeconds (e.g. 1e15) is rejected safely and formatPersistentUtcTimestamp never produces NaN
        expect(formatPersistentUtcTimestamp(1e20)).toBe('1970-01-01 00:00:00 UTC')
        const overflowBudgetModel = makeModel({
            persistentConfig: {
                instructions: 'Persistent with overflow budget.',
                turnBudget: {
                    instructions: 'Overflow',
                    deadlineTemplate: 'Due {{ deadline }}',
                    budgetSeconds: 1e15,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const overflowReq = buildCodexRequest({
            model: overflowBudgetModel,
            sessionId: 'sess-1',
            systemPrompt: 'Sys',
            entries: [makeUser('u1', 'Work', BASE_EPOCH_MS, 'persistent')],
            reasoningEffort: 'persistent',
        })
        expect(
            developerTexts(overflowReq.input).some((t) => t.startsWith('<developer_instructions>')),
        ).toBe(false)
    })

    it('preserves post-compaction prefix across subsequent deadline renewals and handles mid-turn steer user compaction cuts', () => {
        const model = makeModel() // 2h budget, 1h refreshIntervalSeconds
        const state = createPersistentSessionState()
        const comp: ConversationEntry = {
            id: 'comp-renew',
            sessionId: 'sess-renew',
            createdAt: BASE_EPOCH_MS + 1_200_000, // 08:20:00 UTC
            kind: 'compaction',
            summary: 'Checkpoint',
            firstKeptEntryId: 'a-kept',
            openTurnId: 'u-orig',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC -> initial deadline 10:00:00 UTC
        }
        const aKept = makeAssistantToolCall('a-kept', 'c1', BASE_EPOCH_MS + 1_210_000, 'persistent')
        const trKept = makeToolResult('tr-kept', 'c1', 'ok1', BASE_EPOCH_MS + 1_500_000) // 08:25:00
        const a2 = makeAssistantToolCall('a-2', 'c2', BASE_EPOCH_MS + 1_560_000, 'persistent')
        const tr2 = makeToolResult('tr-2', 'c2', 'ok2', BASE_EPOCH_MS + 3_900_000) // 09:05:00 -> renews to 11:05:00
        const a3 = makeAssistantToolCall('a-3', 'c3', BASE_EPOCH_MS + 3_960_000, 'persistent')
        const tr3 = makeToolResult('tr-3', 'c3', 'ok3', BASE_EPOCH_MS + 4_200_000) // 09:10:00

        const reqBeforeRenewal = buildCodexRequest({
            model,
            sessionId: 'sess-renew',
            systemPrompt: 'Sys',
            entries: [comp, aKept, trKept],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })
        const reqAtRenewal = buildCodexRequest({
            model,
            sessionId: 'sess-renew',
            systemPrompt: 'Sys',
            entries: [comp, aKept, trKept, a2, tr2],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })
        const reqAfterRenewal = buildCodexRequest({
            model,
            sessionId: 'sess-renew',
            systemPrompt: 'Sys',
            entries: [comp, aKept, trKept, a2, tr2, a3, tr3],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })

        // Every later request MUST preserve the exact post-compaction 10:00:00 prefix AND the 11:05:00 renewal
        expect(reqAtRenewal.input.slice(0, reqBeforeRenewal.input.length)).toEqual(
            reqBeforeRenewal.input,
        )
        expect(reqAfterRenewal.input.slice(0, reqAtRenewal.input.length)).toEqual(
            reqAtRenewal.input,
        )
        const devAfter = developerTexts(reqAfterRenewal.input)
        expect(devAfter.some((t) => t.includes('Task deadline: 2026-04-20 10:00:00 UTC'))).toBe(
            true,
        )
        expect(
            devAfter.some(
                (t) =>
                    t.includes('Task deadline: 2026-04-20 11:05:00 UTC') &&
                    t.includes(PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX),
            ),
        ).toBe(true)

        // Mid-turn steer user message as compaction cut point preserves fixed 10:00:00 deadline (not 10:50:00)
        const fixedBudgetModel = makeModel({
            persistentConfig: {
                ...model.persistentConfig,
                turnBudget: {
                    instructions: 'Fixed 2h budget.',
                    deadlineTemplate: 'Deadline: {{ deadline }}.',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const steerComp: ConversationEntry = {
            id: 'comp-steer',
            sessionId: 'sess-steer',
            createdAt: BASE_EPOCH_MS + 3_010_000,
            kind: 'compaction',
            summary: 'Checkpoint before steer',
            firstKeptEntryId: 'u-steer',
            openTurnId: 'u-orig',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC
        }
        const uSteer = makeUser('u-steer', 'Steer guidance at 08:50', BASE_EPOCH_MS + 3_000_000, 'persistent')
        const steerReq = buildCodexRequest({
            model: fixedBudgetModel,
            sessionId: 'sess-steer',
            systemPrompt: 'Sys',
            entries: [steerComp, uSteer],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(developerTexts(steerReq.input)).toContain(
            '<developer_instructions>Fixed 2h budget.</developer_instructions>\n\nDeadline: 2026-04-20 10:00:00 UTC.',
        )
    })

    it('preserves fixed deadline on same-turn persistent->high->persistent toggle, replaces uncommitted tail snapshots on retry, honors refreshIntervalSeconds updates, and prunes state', () => {
        const fixedModel = makeModel({
            persistentConfig: {
                instructions: undefined, // default instructions should reflect fixed budget (no 12-hour refresh claim!)
                turnBudget: {
                    instructions: 'Fixed 2h budget.',
                    deadlineTemplate: 'Deadline: {{ deadline }}.',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const state = createPersistentSessionState()
        const u1 = makeUser('u1', 'Start', BASE_EPOCH_MS, 'persistent')
        const a1 = makeAssistantToolCall('a1', 'c1', BASE_EPOCH_MS + 10_000, 'persistent')
        const tr1 = makeToolResult('tr1', 'c1', 'ok1', BASE_EPOCH_MS + 1_800_000) // 08:30

        // Uncommitted tail retry: first attempt at after:tr1 requests 'high', then retries with 'persistent' before a2 exists
        const failedHighTail = buildCodexRequest({
            model: fixedModel,
            sessionId: 'sess-toggle',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr1],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })
        expect(
            developerTexts(failedHighTail.input).some((t) =>
                t.includes(PERSISTENT_REMOVAL_NOTICE),
            ),
        ).toBe(true)

        const retriedPersistentTail = buildCodexRequest({
            model: fixedModel,
            sessionId: 'sess-toggle',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr1],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })
        const retriedDev = developerTexts(retriedPersistentTail.input)
        expect(retriedDev.some((t) => t.includes(PERSISTENT_REMOVAL_NOTICE))).toBe(false)
        // Default instructions must NOT falsely promise a 12-hour refresh on a fixed-budget or no-budget model
        expect(retriedDev[1]).not.toContain('refreshes every 12 hours')

        // Now commit high on a2 (08:30) and toggle back to persistent at tr2 (09:00) within the same open turn u1:
        // fixed 2h deadline MUST stay at 10:00:00 UTC (never extended to 11:00:00 UTC)
        const a2High = makeAssistantToolCall('a2', 'c2', BASE_EPOCH_MS + 1_810_000, 'high')
        const tr2 = makeToolResult('tr2', 'c2', 'ok2', BASE_EPOCH_MS + 3_600_000) // 09:00
        const reactivatedSameTurn = buildCodexRequest({
            model: fixedModel,
            sessionId: 'sess-toggle',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr1, a2High, tr2],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })
        const reactivatedBudgets = developerTexts(reactivatedSameTurn.input).filter((t) =>
            t.startsWith('<developer_instructions>Fixed 2h budget.'),
        )
        expect(reactivatedBudgets).toHaveLength(2)
        expect(reactivatedBudgets[1]).toContain('Deadline: 2026-04-20 10:00:00 UTC.')

        // Changing ONLY refreshIntervalSeconds (3600 -> 0) stops auto-renewal on subsequent >1h tool batches
        const refreshableModel = makeModel() // refreshIntervalSeconds: 3600
        const disableRefreshModel = makeModel({
            persistentConfig: {
                ...refreshableModel.persistentConfig,
                turnBudget: {
                    ...refreshableModel.persistentConfig!.turnBudget!,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const refreshState = createPersistentSessionState()
        buildCodexRequest({
            model: refreshableModel,
            sessionId: 'sess-ref',
            systemPrompt: 'Sys',
            entries: [u1],
            reasoningEffort: 'persistent',
            persistentSessionState: refreshState,
        })
        const afterRefreshDisabled = buildCodexRequest({
            model: disableRefreshModel,
            sessionId: 'sess-ref',
            systemPrompt: 'Sys',
            entries: [u1, a1, makeToolResult('tr1-late', 'c1', 'ok', BASE_EPOCH_MS + 4_000_000)],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: refreshState,
        })
        expect(
            developerTexts(afterRefreshDisabled.input).some((t) =>
                t.includes(PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX),
            ),
        ).toBe(false)

        // Non-persistent sessions leave persistentSessionState completely empty, and compaction prunes unreachable keys
        const nonPersistentState = createPersistentSessionState()
        buildCodexRequest({
            model: refreshableModel,
            sessionId: 'sess-high',
            systemPrompt: 'Sys',
            entries: [makeUser('u-h', 'Normal', BASE_EPOCH_MS, 'high')],
            reasoningEffort: 'high',
            persistentSessionState: nonPersistentState,
        })
        expect(nonPersistentState.boundaries.size).toBe(0)
        expect(nonPersistentState.seenEntryIds.size).toBe(0)
        expect(nonPersistentState.turnBudgetAnchors.size).toBe(0)

        const postCompactionEntries: ConversationEntry[] = [
            {
                id: 'comp-prune',
                sessionId: 'sess-toggle',
                createdAt: BASE_EPOCH_MS + 4_000_000,
                kind: 'compaction',
                summary: 'Pruned old history',
                firstKeptEntryId: 'u-post',
            },
            makeUser('u-post', 'Fresh turn after compaction', BASE_EPOCH_MS + 4_010_000, 'persistent'),
        ]
        buildCodexRequest({
            model: fixedModel,
            sessionId: 'sess-toggle',
            systemPrompt: 'Sys',
            entries: postCompactionEntries,
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })
        expect(state.boundaries.has('user:u1')).toBe(false)
        expect(state.turnBudgetAnchors.has('u1')).toBe(false)
        expect(
            state.boundaries.has(formatPersistentBoundaryKey('user:u-post', 'comp-prune')),
        ).toBe(true)
    })

    it('isolates shared PersistentSessionState across model switches, cleans stale deactivation snapshots across subsequent turns, preserves anchors across high-mode compactions, renews overdue compactions, honors live steer refreshInterval=0, isolates disjoint compacted histories, and strips canonical 12h refresh claims on subagents', () => {
        const persistentModel = makeModel({
            persistentConfig: {
                instructions:
                    '## Overview\n\nThe system-provided deadline refreshes every 12 hours, allowing you to continue working beyond the current deadline for as long as the task requires. Do not rush, compromise on quality, or stop prematurely simply because the deadline is approaching.\n\n## Persistence\n\nKeep going.',
                turnBudget: {
                    instructions: '2h budget.',
                    deadlineTemplate: 'Current time: {{ current_time }}. Deadline: {{ deadline }}.',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 3600,
                },
            },
        })
        const nonPersistentModel = makeModel({
            id: 'gpt-5.4',
            label: 'GPT-5.4',
            reasoningLevels: [{ id: 'high', requestValue: 'high' }],
            persistentConfig: undefined,
        })

        // 7. Subagent strips canonical 12-hour refresh paragraph even from explicit catalog persistent_instructions
        const subagentReq = buildCodexRequest({
            model: persistentModel,
            sessionId: 'sess-sub',
            systemPrompt: 'SubSys',
            entries: [makeUser('u-sub', 'Subtask', BASE_EPOCH_MS, 'persistent')],
            reasoningEffort: 'persistent',
            isSubAgent: true,
        })
        expect(developerTexts(subagentReq.input)[1]).not.toContain('refreshes every 12 hours')
        expect(developerTexts(subagentReq.input)[1]).toContain('Keep going.')

        // 1. Cross-model isolation even when sharing the same PersistentSessionState
        const sharedState = createPersistentSessionState()
        const u1 = makeUser('u1', 'Start persistent', BASE_EPOCH_MS, 'persistent')
        const a1 = makeAssistantToolCall('a1', 'c1', BASE_EPOCH_MS + 10_000, 'persistent')
        const tr1 = makeToolResult('tr1', 'c1', 'ok1', BASE_EPOCH_MS + 360_000) // 08:06
        buildCodexRequest({
            model: persistentModel,
            sessionId: 'sess-cross',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr1],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: sharedState,
        })
        const crossModelReq = buildCodexRequest({
            model: nonPersistentModel,
            sessionId: 'sess-cross',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr1, makeUser('u2', 'Now on gpt-5.4', BASE_EPOCH_MS + 400_000, 'high')],
            reasoningEffort: 'high',
            persistentSessionState: sharedState,
        })
        expect(
            developerTexts(crossModelReq.input).some(
                (t) =>
                    t.startsWith('<persistent_mode>') ||
                    t.startsWith('<developer_instructions>') ||
                    t.startsWith('<current_time_reminder>'),
            ),
        ).toBe(false)

        // 2. Retry after failed 'high' toggle cleans stale 'after:tr1' snapshot so the NEXT committed turn preserves prefix
        const retryState = createPersistentSessionState()
        buildCodexRequest({
            model: persistentModel,
            sessionId: 'sess-retry',
            systemPrompt: 'Sys',
            entries: [u1],
            reasoningEffort: 'persistent',
            persistentSessionState: retryState,
        })
        // Failed 'high' request records uncommitted after:tr1 deactivation
        buildCodexRequest({
            model: persistentModel,
            sessionId: 'sess-retry',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr1],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: retryState,
        })
        // User switches back to 'persistent' and retries successfully
        const retriedOk = buildCodexRequest({
            model: persistentModel,
            sessionId: 'sess-retry',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr1],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: retryState,
        })
        const a2Committed = makeAssistantToolCall('a2', 'c2', BASE_EPOCH_MS + 370_000, 'persistent')
        const tr2Committed = makeToolResult('tr2', 'c2', 'ok2', BASE_EPOCH_MS + 380_000)
        const nextStepAfterRetry = buildCodexRequest({
            model: persistentModel,
            sessionId: 'sess-retry',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr1, a2Committed, tr2Committed],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: retryState,
        })
        expect(nextStepAfterRetry.input.slice(0, retriedOk.input.length)).toEqual(retriedOk.input)
        expect(
            developerTexts(nextStepAfterRetry.input).some((t) =>
                t.includes(PERSISTENT_REMOVAL_NOTICE),
            ),
        ).toBe(false)

        // 3. Compaction while temporarily in 'high' still preserves 08:00 fixed deadline when reactivated at 09:00
        const fixedModel = makeModel({
            persistentConfig: {
                instructions: 'Fixed mode.',
                turnBudget: {
                    instructions: 'Fixed 2h budget.',
                    deadlineTemplate: 'Deadline: {{ deadline }}.',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const compInHigh: ConversationEntry = {
            id: 'comp-high',
            sessionId: 'sess-ch',
            createdAt: BASE_EPOCH_MS + 3_500_000,
            kind: 'compaction',
            summary: 'Compacted during temporary high mode',
            firstKeptEntryId: 'a-high-kept',
            openTurnId: 'u-orig',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00 -> fixed 10:00 deadline
        }
        const aHighKept = makeAssistantToolCall('a-high-kept', 'ch1', BASE_EPOCH_MS + 3_550_000, 'high')
        const trHighKept = makeToolResult('tr-high-kept', 'ch1', 'ok', BASE_EPOCH_MS + 3_600_000) // 09:00
        const reactivatedAfterHighComp = buildCodexRequest({
            model: fixedModel,
            sessionId: 'sess-ch',
            systemPrompt: 'Sys',
            entries: [compInHigh, aHighKept, trHighKept],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(developerTexts(reactivatedAfterHighComp.input)).toContain(
            '<developer_instructions>Fixed 2h budget.</developer_instructions>\n\nDeadline: 2026-04-20 10:00:00 UTC.',
        )

        // 4. Live toolResult + steer user message honors updated refreshIntervalSeconds=0 without renewing
        const steerDisableState = createPersistentSessionState()
        buildCodexRequest({
            model: persistentModel, // refreshIntervalSeconds: 3600
            sessionId: 'sess-steer-ref',
            systemPrompt: 'Sys',
            entries: [u1],
            reasoningEffort: 'persistent',
            persistentSessionState: steerDisableState,
        })
        const tr65m = makeToolResult('tr65', 'c1', 'done65', BASE_EPOCH_MS + 3_900_000) // 09:05 (+65m)
        const uSteer65m = makeUser('u-steer65', 'Keep going carefully', BASE_EPOCH_MS + 3_905_000, 'persistent')
        const noRefreshPersistentModel = makeModel({
            persistentConfig: {
                ...persistentModel.persistentConfig,
                turnBudget: {
                    ...persistentModel.persistentConfig!.turnBudget!,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const steerNoRenewReq = buildCodexRequest({
            model: noRefreshPersistentModel,
            sessionId: 'sess-steer-ref',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr65m, uSteer65m],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: steerDisableState,
        })
        expect(
            developerTexts(steerNoRenewReq.input).some((t) =>
                t.includes(PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX),
            ),
        ).toBe(false)

        // 5. Overdue renewal at post-compaction recovery (08:00 start, 1h refresh, 09:01 compaction -> 11:01:00 deadline)
        const overdueComp: ConversationEntry = {
            id: 'comp-overdue',
            sessionId: 'sess-overdue',
            createdAt: BASE_EPOCH_MS + 3_660_000, // 09:01:00 UTC
            kind: 'compaction',
            summary: 'Overdue compaction',
            firstKeptEntryId: 'a-over',
            openTurnId: 'u-orig',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC
        }
        const aOver = makeAssistantToolCall('a-over', 'co1', BASE_EPOCH_MS + 3_670_000, 'persistent')
        const trOver = makeToolResult('tr-over', 'co1', 'ok', BASE_EPOCH_MS + 3_680_000)
        const overdueReq = buildCodexRequest({
            model: persistentModel,
            sessionId: 'sess-overdue',
            systemPrompt: 'Sys',
            entries: [overdueComp, aOver, trOver],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(
            developerTexts(overdueReq.input).some((t) =>
                t.includes('Current time: 2026-04-20 09:01:00 UTC. Deadline: 2026-04-20 11:01:00 UTC.'),
            ),
        ).toBe(true)

        // 6. Disjoint replaced history with its own CompactionEntry never inherits a different turn's stale anchor
        const newTurnStartMs = BASE_EPOCH_MS + 14_400_000 // 12:00:00 UTC
        const disjointComp: ConversationEntry = {
            id: 'comp-disjoint',
            sessionId: 'sess-retry',
            createdAt: newTurnStartMs + 600_000, // 12:10:00 UTC
            kind: 'compaction',
            summary: 'Brand new disjoint compacted history',
            firstKeptEntryId: 'a-disjoint',
            openTurnId: 'u-disjoint',
            openTurnStartedAt: newTurnStartMs, // 12:00:00 -> fixed 14:00:00 deadline
        }
        const aDisjoint = makeAssistantToolCall('a-disjoint', 'cd1', newTurnStartMs + 610_000, 'persistent')
        const trDisjoint = makeToolResult('tr-disjoint', 'cd1', 'ok', newTurnStartMs + 620_000)
        const disjointReq = buildCodexRequest({
            model: fixedModel,
            sessionId: 'sess-retry',
            systemPrompt: 'Sys',
            entries: [disjointComp, aDisjoint, trDisjoint],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: retryState,
        })
        expect(developerTexts(disjointReq.input)).toContain(
            '<developer_instructions>Fixed 2h budget.</developer_instructions>\n\nDeadline: 2026-04-20 14:00:00 UTC.',
        )
    })

    it('preserves prefix when toolResult + steer switches to high, renews overdue compaction cutting at an older steer timestamp, rolls back uncommitted renewal anchors on failed retry, and supports requestValue="persistent" aliases on summaries', () => {
        const model = makeModel() // 2h budget, 1h refreshIntervalSeconds
        const state = createPersistentSessionState()
        const u1 = makeUser('u1', 'Start', BASE_EPOCH_MS, 'persistent') // 08:00
        const a1 = makeAssistantToolCall('a1', 'c1', BASE_EPOCH_MS + 10_000, 'persistent')
        const tr65m = makeToolResult('tr65', 'c1', 'done', BASE_EPOCH_MS + 3_900_000) // 09:05
        const uSteerHigh = makeUser('u-steer-high', 'Switch to high', BASE_EPOCH_MS + 3_905_000, 'high')

        // 1. Live request with toolResult (09:05) + steer switching to 'high' skips persistent renewal,
        // and subsequent turn after a2High commits preserves the EXACT prefix byte-for-byte
        const reqLiveSteerHigh = buildCodexRequest({
            model,
            sessionId: 'sess-sh',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr65m, uSteerHigh],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })
        const a2High = makeAssistantToolCall('a2h', 'c2', BASE_EPOCH_MS + 3_910_000, 'high')
        const tr2High = makeToolResult('tr2h', 'c2', 'done2', BASE_EPOCH_MS + 3_920_000)
        const reqReplaySteerHigh = buildCodexRequest({
            model,
            sessionId: 'sess-sh',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr65m, uSteerHigh, a2High, tr2High],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: state,
        })
        expect(reqReplaySteerHigh.input.slice(0, reqLiveSteerHigh.input.length)).toEqual(
            reqLiveSteerHigh.input,
        )

        // 2. Late compaction at 11:10 keeping an older 08:22 steer and 08:30 toolResult still renews overdue deadline at 11:10 -> 13:10
        const lateCompAtMs = BASE_EPOCH_MS + 3 * 3_600_000 + 600_000 // 11:10:00 UTC
        const lateComp: ConversationEntry = {
            id: 'comp-late',
            sessionId: 'sess-late',
            createdAt: lateCompAtMs,
            kind: 'compaction',
            summary: 'Compacted at 11:10',
            firstKeptEntryId: 'u-old-steer',
            openTurnId: 'u-orig',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC
        }
        const uOldSteer = makeUser('u-old-steer', 'Steer from 08:22', BASE_EPOCH_MS + 1_320_000, 'persistent')
        const aOld = makeAssistantToolCall('a-old', 'co', BASE_EPOCH_MS + 1_500_000, 'persistent')
        const trOld = makeToolResult('tr-old', 'co', 'ok', BASE_EPOCH_MS + 1_800_000) // 08:30:00 UTC
        // Pre-populate session state with pre-compaction user:u-old-steer (08:22) snapshot first!
        const lateState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-late',
            systemPrompt: 'Sys',
            entries: [u1, a1, makeToolResult('tr-pre', 'c1', 'ok', BASE_EPOCH_MS + 600_000), uOldSteer, aOld, trOld],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: lateState,
        })
        const lateCompReq = buildCodexRequest({
            model,
            sessionId: 'sess-late',
            systemPrompt: 'Sys',
            entries: [lateComp, uOldSteer, aOld, trOld],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: lateState,
        })
        expect(
            developerTexts(lateCompReq.input).some(
                (t) =>
                    t.includes('Current time: 2026-04-20 11:10:00 UTC.') &&
                    t.includes('Task deadline: 2026-04-20 13:10:00 UTC'),
            ),
        ).toBe(true)

        // Compaction keeping a full user turn's starting UserEntry (08:00) at 09:30 with fixed 2h budget keeps 10:00:00 deadline even after restart (empty state)
        const fixedModel = makeModel({
            persistentConfig: {
                instructions: 'Fixed mode.',
                turnBudget: {
                    instructions: 'Fixed 2h budget.',
                    deadlineTemplate: 'Current time: {{ current_time }}. Deadline: {{ deadline }}.',
                    budgetSeconds: 7200,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const fullTurnComp: ConversationEntry = {
            id: 'comp-full-turn',
            sessionId: 'sess-ft',
            createdAt: BASE_EPOCH_MS + 5_400_000, // 09:30:00 UTC
            kind: 'compaction',
            summary: 'Summarized earlier turns',
            firstKeptEntryId: 'u1',
        }
        const restartedFixedReq = buildCodexRequest({
            model: fixedModel,
            sessionId: 'sess-ft',
            systemPrompt: 'Sys',
            entries: [fullTurnComp, u1, a1, makeToolResult('tr-ft', 'c1', 'ok', BASE_EPOCH_MS + 60_000)],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(developerTexts(restartedFixedReq.input)).toContain(
            '<developer_instructions>Fixed 2h budget.</developer_instructions>\n\nCurrent time: 2026-04-20 09:30:00 UTC. Deadline: 2026-04-20 10:00:00 UTC.',
        )

        // Cache warmer request (maxOutputTokens: 1, isSummary omitted) MUST preserve 100% of persistent prefix!
        const normalPersistentReq = buildCodexRequest({
            model,
            sessionId: 'sess-warm',
            systemPrompt: 'Sys',
            entries: [u1],
            reasoningEffort: 'persistent',
        })
        const cacheWarmReq = buildCodexRequest({
            model,
            sessionId: 'sess-warm',
            systemPrompt: 'Sys',
            entries: [u1],
            reasoningEffort: 'persistent',
            maxOutputTokens: 1,
        })
        expect(cacheWarmReq.max_output_tokens).toBe(1)
        expect(cacheWarmReq.reasoning).toEqual({ effort: 'disabled', summary: 'auto' })
        expect(cacheWarmReq.input).toEqual(normalPersistentReq.input)

        // Out-of-range createdAt (1e20) on an earlier entry never poisons monotonic timestamps for subsequent valid turns
        const poisonedReq = buildCodexRequest({
            model,
            sessionId: 'sess-poison',
            systemPrompt: 'Sys',
            entries: [
                makeUser('u-bad', 'Corrupt clock', 1e20, 'high'),
                makeAssistantText('a-bad', 'Reply', 1e20, 'high'),
                makeUser('u-good', 'Valid persistent turn', BASE_EPOCH_MS, 'persistent'),
            ],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
        })
        expect(
            developerTexts(poisonedReq.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 10:00:00 UTC'),
            ),
        ).toBe(true)

        // Multi-turn kept compaction: [comp(11:10), u0_done(07:00), a0_done(07:05), u1_open(08:00), a1, tr1] MUST renew u1_open to 13:10 even with warm sessionState!
        const multiTurnCompState = createPersistentSessionState()
        const u0Done = makeUser('u0-done', 'Earlier completed task', BASE_EPOCH_MS - 3_600_000) // 07:00
        const a0Done = makeAssistantText('a0-done', 'Done earlier', BASE_EPOCH_MS - 3_300_000) // 07:05
        buildCodexRequest({
            model,
            sessionId: 'sess-multi-comp',
            systemPrompt: 'Sys',
            entries: [u0Done, a0Done, u1, a1, makeToolResult('tr-mc1', 'c1', 'ok', BASE_EPOCH_MS + 60_000)],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: multiTurnCompState,
        })
        const multiComp: ConversationEntry = {
            id: 'comp-multi',
            sessionId: 'sess-multi-comp',
            createdAt: BASE_EPOCH_MS + 11_400_000, // 11:10:00 UTC
            kind: 'compaction',
            summary: 'Summarized very old turns',
            firstKeptEntryId: 'u0-done',
        }
        const multiCompReq = buildCodexRequest({
            model,
            sessionId: 'sess-multi-comp',
            systemPrompt: 'Sys',
            entries: [
                multiComp,
                u0Done,
                a0Done,
                u1,
                a1,
                makeToolResult('tr-mc1', 'c1', 'ok', BASE_EPOCH_MS + 60_000),
            ],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: multiTurnCompState,
        })
        const multiCompDev = developerTexts(multiCompReq.input)
        expect(
            multiCompDev.filter((t) => t.includes('Task deadline: 2026-04-20 13:10:00 UTC')).length,
        ).toBeGreaterThanOrEqual(2)

        // Mid-turn first switch high (08:00) -> persistent (08:30) with fixed 2h budget anchors at turn start 08:00 -> deadline 10:00:00 UTC
        const highToPersistentMidTurnReq = buildCodexRequest({
            model: fixedModel,
            sessionId: 'sess-mid-switch',
            systemPrompt: 'Sys',
            entries: [
                makeUser('u-high-start', 'Start normal', BASE_EPOCH_MS, 'high'),
                makeAssistantToolCall('a-high-tc', 'c-hs', BASE_EPOCH_MS + 60_000, 'high'),
                makeToolResult('tr-hs', 'c-hs', 'ok', BASE_EPOCH_MS + 1_800_000), // 08:30:00 UTC
            ],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
        })
        expect(
            developerTexts(highToPersistentMidTurnReq.input).some((t) =>
                t.includes('Deadline: 2026-04-20 10:00:00 UTC.'),
            ),
        ).toBe(true)

        // Full-turn kept compaction at 09:10 after committed renewal at 09:05 keeps deadline 11:05:00 UTC (does not extend to 11:10:00)
        const renewedFullCompState = createPersistentSessionState()
        const trRenew0905 = makeToolResult('tr-r0905', 'c1', 'ok', BASE_EPOCH_MS + 3_900_000) // 09:05:00 UTC
        const aAfterRenew = makeAssistantToolCall('a-r0906', 'c2', BASE_EPOCH_MS + 3_960_000) // 09:06:00 UTC
        const trAfterRenew = makeToolResult('tr-r0908', 'c2', 'ok', BASE_EPOCH_MS + 4_080_000) // 09:08:00 UTC
        buildCodexRequest({
            model,
            sessionId: 'sess-renew-comp',
            systemPrompt: 'Sys',
            entries: [u1, a1, trRenew0905, aAfterRenew, trAfterRenew],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: renewedFullCompState,
        })
        const comp0910: ConversationEntry = {
            id: 'comp-0910',
            sessionId: 'sess-renew-comp',
            createdAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC
            kind: 'compaction',
            summary: 'Summarized pre-u1 history',
            firstKeptEntryId: 'u1',
        }
        const renewedFullCompReq = buildCodexRequest({
            model,
            sessionId: 'sess-renew-comp',
            systemPrompt: 'Sys',
            entries: [comp0910, u1, a1, trRenew0905, aAfterRenew, trAfterRenew],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: renewedFullCompState,
        })
        expect(
            developerTexts(renewedFullCompReq.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:05:00 UTC'),
            ),
        ).toBe(true)
        expect(
            developerTexts(renewedFullCompReq.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:10:00 UTC'),
            ),
        ).toBe(false)

        // Cold restart (empty PersistentSessionState) after 09:10 full-turn compaction ALSO keeps 11:05:00 UTC AND renews at 10:06:00 UTC -> 12:06:00 UTC!
        const coldRestartFullCompReq = buildCodexRequest({
            model,
            sessionId: 'sess-renew-comp',
            systemPrompt: 'Sys',
            entries: [comp0910, u1, a1, trRenew0905, aAfterRenew, trAfterRenew],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(coldRestartFullCompReq.input).toEqual(renewedFullCompReq.input)

        const aPostComp0912 = makeAssistantToolCall('a-r0912', 'c3', BASE_EPOCH_MS + 4_320_000) // 09:12:00 UTC
        const trPostComp1006 = makeToolResult('tr-r1006', 'c3', 'ok', BASE_EPOCH_MS + 7_560_000) // 10:06:00 UTC
        const warmStep1006Req = buildCodexRequest({
            model,
            sessionId: 'sess-renew-comp',
            systemPrompt: 'Sys',
            entries: [
                comp0910,
                u1,
                a1,
                trRenew0905,
                aAfterRenew,
                trAfterRenew,
                aPostComp0912,
                trPostComp1006,
            ],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: renewedFullCompState,
        })
        const coldStep1006Req = buildCodexRequest({
            model,
            sessionId: 'sess-renew-comp',
            systemPrompt: 'Sys',
            entries: [
                comp0910,
                u1,
                a1,
                trRenew0905,
                aAfterRenew,
                trAfterRenew,
                aPostComp0912,
                trPostComp1006,
            ],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(coldStep1006Req.input).toEqual(warmStep1006Req.input)
        expect(
            developerTexts(coldStep1006Req.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 12:06:00 UTC'),
            ),
        ).toBe(true)

        // Compaction ID containing a colon (e.g. "comp:1") parses batchEntryId accurately so failed live tool renewal rolls back on high retry
        const colonCompState = createPersistentSessionState()
        const colonComp: ConversationEntry = {
            id: 'comp:1',
            sessionId: 'sess-colon',
            createdAt: BASE_EPOCH_MS + 600_000, // 08:10:00 UTC
            kind: 'compaction',
            summary: 'Compacted with colon ID',
            firstKeptEntryId: 'u1',
        }
        buildCodexRequest({
            model,
            sessionId: 'sess-colon',
            systemPrompt: 'Sys',
            entries: [colonComp, u1, a1, makeToolResult('tr-colon-live', 'c1', 'ok', BASE_EPOCH_MS + 3_900_000)], // 09:05:00 UTC uncommitted live batch
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: colonCompState,
        })
        expect(colonCompState.pendingLiveTurnAnchor?.anchorAfterEntryId).toBe('tr-colon-live')
        // Request failed -> user retries switching to 'high'; uncommitted 09:05 renewal MUST NOT promote to turnBudgetAnchors!
        buildCodexRequest({
            model,
            sessionId: 'sess-colon',
            systemPrompt: 'Sys',
            entries: [colonComp, u1, a1, makeToolResult('tr-colon-live', 'c1', 'ok', BASE_EPOCH_MS + 3_900_000)],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: colonCompState,
        })
        expect(colonCompState.turnBudgetAnchors.get('u1')).toBe(BASE_EPOCH_MS)

        // Parallel tool results where one sibling has out-of-range createdAt (1e20) and the other finishes at 09:05 still emit 11:05 renewal & 09:05 reminder
        const aParallel: AssistantEntry = {
            id: 'a-par',
            sessionId: 'sess-par',
            createdAt: BASE_EPOCH_MS + 10_000,
            kind: 'assistant',
            model: model.id,
            reasoningEffort: 'persistent',
            status: 'done',
            stopReason: 'toolUse',
            content: [
                { type: 'toolCall', id: 'cp1', name: 'bash', arguments: { command: 'ls' } },
                { type: 'toolCall', id: 'cp2', name: 'bash', arguments: { command: 'pwd' } },
            ],
        }
        const parallelPoisonReq = buildCodexRequest({
            model,
            sessionId: 'sess-par',
            systemPrompt: 'Sys',
            entries: [
                u1,
                aParallel,
                makeToolResult('tr-p1', 'cp1', 'ok1', BASE_EPOCH_MS + 3_900_000), // 09:05:00 UTC
                makeToolResult('tr-p2', 'cp2', 'ok2', 1e20), // Corrupt sibling timestamp
            ],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(
            developerTexts(parallelPoisonReq.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:05:00 UTC'),
            ),
        ).toBe(true)
        expect(
            developerTexts(parallelPoisonReq.input).some((t) =>
                t.includes('Current time: 2026-04-20 09:05:00 UTC.'),
            ),
        ).toBe(true)

        // Auto-compaction right after tool completion (09:05) BEFORE next model request (so warm state only recorded 08:00): both full-turn and split-turn compactions keep 11:05:00 UTC!
        const autoCompFullState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-autocomp-full',
            systemPrompt: 'Sys',
            entries: [u1], // Request 1 at 08:00
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: autoCompFullState,
        })
        const autoCompFullEntry: ConversationEntry = {
            id: 'comp-auto-full',
            sessionId: 'sess-autocomp-full',
            createdAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC
            kind: 'compaction',
            summary: 'Auto-compacted after tool result',
            firstKeptEntryId: 'u1',
        }
        const autoCompFullWarm = buildCodexRequest({
            model,
            sessionId: 'sess-autocomp-full',
            systemPrompt: 'Sys',
            entries: [autoCompFullEntry, u1, a1, trRenew0905],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: autoCompFullState,
        })
        const autoCompFullCold = buildCodexRequest({
            model,
            sessionId: 'sess-autocomp-full',
            systemPrompt: 'Sys',
            entries: [autoCompFullEntry, u1, a1, trRenew0905],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(autoCompFullWarm.input).toEqual(autoCompFullCold.input)
        expect(
            developerTexts(autoCompFullWarm.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:05:00 UTC'),
            ),
        ).toBe(true)

        const autoCompSplitState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-autocomp-split',
            systemPrompt: 'Sys',
            entries: [u1], // Request 1 at 08:00
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: autoCompSplitState,
        })
        const autoCompSplitEntry: ConversationEntry = {
            id: 'comp-auto-split',
            sessionId: 'sess-autocomp-split',
            createdAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC
            kind: 'compaction',
            summary: 'Auto-compacted mid-turn after 09:05 renewal',
            firstKeptEntryId: 'a-r0906',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS + 3_900_000, // 09:05:00 UTC persisted by compaction.ts
        }
        const autoCompSplitWarm = buildCodexRequest({
            model,
            sessionId: 'sess-autocomp-split',
            systemPrompt: 'Sys',
            entries: [autoCompSplitEntry, aAfterRenew, trAfterRenew],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: autoCompSplitState,
        })
        const autoCompSplitCold = buildCodexRequest({
            model,
            sessionId: 'sess-autocomp-split',
            systemPrompt: 'Sys',
            entries: [autoCompSplitEntry, aAfterRenew, trAfterRenew],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(autoCompSplitWarm.input).toEqual(autoCompSplitCold.input)
        expect(
            developerTexts(autoCompSplitWarm.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:05:00 UTC'),
            ),
        ).toBe(true)

        // Mid-turn persistent -> high (at 09:05) -> persistent (at 09:10): cold replay matches warm live requests byte-for-byte (11:10:00 UTC)
        const toggleState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-p-h-p',
            systemPrompt: 'Sys',
            entries: [u1],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: toggleState,
        })
        buildCodexRequest({
            model,
            sessionId: 'sess-p-h-p',
            systemPrompt: 'Sys',
            entries: [u1, a1, trRenew0905],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: toggleState,
        })
        const aHigh0906 = makeAssistantToolCall('a-h0906', 'c2', BASE_EPOCH_MS + 3_960_000, 'high')
        const trHigh0910 = makeToolResult('tr-h0910', 'c2', 'ok', BASE_EPOCH_MS + 4_200_000)
        const toggleWarmReq = buildCodexRequest({
            model,
            sessionId: 'sess-p-h-p',
            systemPrompt: 'Sys',
            entries: [u1, a1, trRenew0905, aHigh0906, trHigh0910],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: toggleState,
        })
        const toggleColdReq = buildCodexRequest({
            model,
            sessionId: 'sess-p-h-p',
            systemPrompt: 'Sys',
            entries: [u1, a1, trRenew0905, aHigh0906, trHigh0910],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(toggleColdReq.input).toEqual(toggleWarmReq.input)
        expect(
            developerTexts(toggleColdReq.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:10:00 UTC'),
            ),
        ).toBe(true)

        // Mid-turn high (08:00) -> persistent (tool at 09:05, assistant created at 09:08): warm, cold, and post-compaction all anchor at 09:05 -> 11:05:00 UTC (never 11:08)
        const h2pState = createPersistentSessionState()
        const uHigh0800 = makeUser('u-hp', 'Start high', BASE_EPOCH_MS, 'high')
        const aHigh0801 = makeAssistantToolCall('a-hp1', 'chp1', BASE_EPOCH_MS + 60_000, 'high')
        const trHigh0905 = makeToolResult('tr-hp1', 'chp1', 'ok', BASE_EPOCH_MS + 3_900_000)
        buildCodexRequest({
            model,
            sessionId: 'sess-h-p',
            systemPrompt: 'Sys',
            entries: [uHigh0800, aHigh0801, trHigh0905],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
            persistentSessionState: h2pState,
        })
        const aPers0908 = makeAssistantToolCall(
            'a-hp2',
            'chp2',
            BASE_EPOCH_MS + 4_080_000,
            'persistent',
        )
        const trPers0909 = makeToolResult('tr-hp2', 'chp2', 'ok', BASE_EPOCH_MS + 4_140_000)
        const h2pWarm = buildCodexRequest({
            model,
            sessionId: 'sess-h-p',
            systemPrompt: 'Sys',
            entries: [uHigh0800, aHigh0801, trHigh0905, aPers0908, trPers0909],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
            persistentSessionState: h2pState,
        })
        const h2pCold = buildCodexRequest({
            model,
            sessionId: 'sess-h-p',
            systemPrompt: 'Sys',
            entries: [uHigh0800, aHigh0801, trHigh0905, aPers0908, trPers0909],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
        })
        expect(h2pCold.input).toEqual(h2pWarm.input)
        expect(
            developerTexts(h2pCold.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:05:00 UTC'),
            ),
        ).toBe(true)

        // Pre-existing CompactionEntry does NOT promote a failed post-compaction live renewal whose toolResult was rolled back
        const existingCompState = createPersistentSessionState()
        const existingComp: ConversationEntry = {
            id: 'comp-existing',
            sessionId: 'sess-existing-comp',
            createdAt: BASE_EPOCH_MS + 300_000, // 08:05:00 UTC
            kind: 'compaction',
            summary: 'Earlier compaction',
            firstKeptEntryId: 'a1',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC
        }
        const trBase = makeToolResult('tr-base', 'c1', 'ok', BASE_EPOCH_MS + 120_000)
        const a2Open = makeAssistantToolCall('a2-open', 'c2', BASE_EPOCH_MS + 360_000)
        const trFailed0905 = makeToolResult('tr-fail-0905', 'c2', 'ok', BASE_EPOCH_MS + 3_900_000)
        buildCodexRequest({
            model,
            sessionId: 'sess-existing-comp',
            systemPrompt: 'Sys',
            entries: [existingComp, a1, trBase, a2Open, trFailed0905],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: existingCompState,
        })
        expect(existingCompState.pendingLiveTurnAnchor?.compactionEpochId).toBe('comp-existing')
        const trRetry0915 = makeToolResult('tr-retry-0915', 'c1', 'ok-retry', BASE_EPOCH_MS + 4_500_000)
        const retryWarmReq = buildCodexRequest({
            model,
            sessionId: 'sess-existing-comp',
            systemPrompt: 'Sys',
            entries: [existingComp, a1, trRetry0915],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: existingCompState,
        })
        expect(existingCompState.turnBudgetAnchors.get('u1')).toBe(BASE_EPOCH_MS)
        expect(
            developerTexts(retryWarmReq.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:15:00 UTC'),
            ),
        ).toBe(true)

        // Two consecutive full-turn compactions (comp1 at 09:10 renews 08:00->09:10, tool at 09:20, comp2 at 09:30 keeps u1 with openTurnStartedAt=09:10): warm and cold both keep 11:10:00 UTC!
        const twoFullState = createPersistentSessionState()
        const tr0850 = makeToolResult('tr-0850', 'c1', 'ok', BASE_EPOCH_MS + 3_000_000) // 08:50:00 UTC
        const comp1At0910: ConversationEntry = {
            id: 'comp-2f-1',
            sessionId: 'sess-2full',
            createdAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC
            kind: 'compaction',
            summary: 'First full-turn compaction',
            firstKeptEntryId: 'u1',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS,
        }
        buildCodexRequest({
            model,
            sessionId: 'sess-2full',
            systemPrompt: 'Sys',
            entries: [comp1At0910, u1, a1, tr0850],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: twoFullState,
        })
        const aAt0912 = makeAssistantToolCall('a-0912', 'c2', BASE_EPOCH_MS + 4_320_000)
        const trAt0920 = makeToolResult('tr-0920', 'c2', 'ok', BASE_EPOCH_MS + 4_800_000) // 09:20:00 UTC
        const comp2At0930: ConversationEntry = {
            id: 'comp-2f-2',
            sessionId: 'sess-2full',
            createdAt: BASE_EPOCH_MS + 5_400_000, // 09:30:00 UTC
            kind: 'compaction',
            summary: 'Second full-turn compaction',
            firstKeptEntryId: 'u1',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC persisted by compaction.ts
        }
        const twoFullWarm = buildCodexRequest({
            model,
            sessionId: 'sess-2full',
            systemPrompt: 'Sys',
            entries: [comp2At0930, u1, a1, tr0850, aAt0912, trAt0920],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: twoFullState,
        })
        const twoFullCold = buildCodexRequest({
            model,
            sessionId: 'sess-2full',
            systemPrompt: 'Sys',
            entries: [comp2At0930, u1, a1, tr0850, aAt0912, trAt0920],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(twoFullCold.input).toEqual(twoFullWarm.input)
        expect(
            developerTexts(twoFullCold.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:10:00 UTC'),
            ),
        ).toBe(true)
        expect(
            developerTexts(twoFullCold.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:20:00 UTC'),
            ),
        ).toBe(false)

        // 3. Failed 09:05 live renewal followed by 'high' retry does NOT pollute committed turnBudgetAnchors
        const rollbackState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-rb',
            systemPrompt: 'Sys',
            entries: [u1],
            reasoningEffort: 'persistent',
            persistentSessionState: rollbackState,
        })
        // Uncommitted 09:05 persistent request (fails upstream before producing a2)
        buildCodexRequest({
            model,
            sessionId: 'sess-rb',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr65m],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: rollbackState,
        })
        expect(rollbackState.turnBudgetAnchors.get('u1')).toBe(BASE_EPOCH_MS)
        // User switches to 'high' and retries [u1, a1, tr65m]
        buildCodexRequest({
            model,
            sessionId: 'sess-rb',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr65m],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: rollbackState,
        })
        expect(rollbackState.turnBudgetAnchors.get('u1')).toBe(BASE_EPOCH_MS)
        expect(rollbackState.pendingLiveTurnAnchor).toBeNull()

        // 4. An isolated summary can select persistent through its catalog alias.
        const aliasModel = makeModel({
            reasoningLevels: [{ id: 'long', requestValue: 'persistent' }],
        })
        const aliasSummaryReq = buildCodexRequest({
            model: aliasModel,
            sessionId: 'sess-alias',
            systemPrompt: 'SummarySys',
            entries: [makeUser('u-sum', 'Summarize', BASE_EPOCH_MS)],
            reasoningEffort: 'long',
            maxOutputTokens: 2048,
            isSummary: true,
        })
        expect(aliasSummaryReq.reasoning?.effort).toBe('disabled')
        expect(aliasSummaryReq).not.toHaveProperty('max_output_tokens')
        expect(aliasSummaryReq.input).toMatchObject([
            { role: 'developer', content: [{ text: 'SummarySys' }] },
            { role: 'developer', content: [{ text: expect.stringContaining('<persistent_mode>\nStay persistent') }] },
            { role: 'user', content: [{ text: 'Summarize' }] },
        ])

        // 5. 08:00 persistent -> 09:05 tool completes -> switch to 'high' & compact at 09:06 -> 09:07 high step -> 09:20 switch back to 'persistent': warm & cold both give 11:20:00 UTC (never 11:05 or 11:06)
        const tailHighCompState = createPersistentSessionState()
        const a0803Pers = makeAssistantToolCall('a-0803', 'c-0803', BASE_EPOCH_MS + 180_000, 'persistent')
        const tr0905BeforeHigh = makeToolResult('tr-0905-bh', 'c-0803', 'ok', BASE_EPOCH_MS + 3_900_000)
        const comp0906InHigh: ConversationEntry = {
            id: 'comp-0906-high',
            sessionId: 'sess-0906-high',
            createdAt: BASE_EPOCH_MS + 3_960_000, // 09:06:00 UTC
            kind: 'compaction',
            summary: 'Compacted after switching to high',
            firstKeptEntryId: 'a-0803',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC
        }
        // Step A: recovery request in 'high' right after 09:06 compaction
        const stepAHighAfterComp = buildCodexRequest({
            model,
            sessionId: 'sess-0906-high',
            systemPrompt: 'Sys',
            entries: [comp0906InHigh, a0803Pers, tr0905BeforeHigh],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: tailHighCompState,
        })
        expect(tailHighCompState.turnBudgetAnchors.get('u1')).toBe(BASE_EPOCH_MS)
        const a0907High = makeAssistantToolCall('a-0907-h', 'c-0907', BASE_EPOCH_MS + 4_020_000, 'high')
        const tr0920AfterHigh = makeToolResult('tr-0920-ah', 'c-0907', 'ok', BASE_EPOCH_MS + 4_800_000)
        // Step B: switch back to 'persistent' at 09:20
        const stepBWarm1120 = buildCodexRequest({
            model,
            sessionId: 'sess-0906-high',
            systemPrompt: 'Sys',
            entries: [comp0906InHigh, a0803Pers, tr0905BeforeHigh, a0907High, tr0920AfterHigh],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: tailHighCompState,
        })
        const stepBCold1120 = buildCodexRequest({
            model,
            sessionId: 'sess-0906-high',
            systemPrompt: 'Sys',
            entries: [comp0906InHigh, a0803Pers, tr0905BeforeHigh, a0907High, tr0920AfterHigh],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(stepBWarm1120.input.slice(0, stepAHighAfterComp.input.length)).toEqual(
            stepAHighAfterComp.input,
        )
        expect(stepBCold1120.input).toEqual(stepBWarm1120.input)
        expect(
            developerTexts(stepBCold1120.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:20:00 UTC'),
            ),
        ).toBe(true)
        expect(
            developerTexts(stepBCold1120.input).some(
                (t) =>
                    t.includes('Task deadline: 2026-04-20 11:05:00 UTC') ||
                    t.includes('Task deadline: 2026-04-20 11:06:00 UTC'),
            ),
        ).toBe(false)

        // 6. Post-compaction user steer at 09:20 switching back to 'persistent' after 09:10 high compaction -> second compaction at 09:30 keeps 11:20:00 UTC in warm & cold
        const steerSwitchState = createPersistentSessionState()
        const a0830High = makeAssistantToolCall('a-0830-h', 'c-0830', BASE_EPOCH_MS + 1_800_000, 'high')
        const tr0835High = makeToolResult('tr-0835-h', 'c-0830', 'ok', BASE_EPOCH_MS + 2_100_000)
        const comp0910High: ConversationEntry = {
            id: 'comp-0910-h',
            sessionId: 'sess-steer-sw',
            createdAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC
            kind: 'compaction',
            summary: 'Compacted in high at 09:10',
            firstKeptEntryId: 'a-0830-h',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC
        }
        const u0920Steer = makeUser('u-0920-st', 'Back to persistent', BASE_EPOCH_MS + 4_800_000, 'persistent')
        buildCodexRequest({
            model,
            sessionId: 'sess-steer-sw',
            systemPrompt: 'Sys',
            entries: [comp0910High, a0830High, tr0835High, u0920Steer],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: steerSwitchState,
        })
        const a0921Pers = makeAssistantToolCall('a-0921-p', 'c-0921', BASE_EPOCH_MS + 4_860_000, 'persistent')
        const tr0925Pers = makeToolResult('tr-0925-p', 'c-0921', 'ok', BASE_EPOCH_MS + 5_100_000)
        const comp0930Second: ConversationEntry = {
            id: 'comp-0930-2',
            sessionId: 'sess-steer-sw',
            createdAt: BASE_EPOCH_MS + 5_400_000, // 09:30:00 UTC
            kind: 'compaction',
            summary: 'Second split compaction at 09:30',
            firstKeptEntryId: 'a-0921-p',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS + 4_800_000, // 09:20:00 UTC persisted by compaction.ts
        }
        const steerComp2Warm = buildCodexRequest({
            model,
            sessionId: 'sess-steer-sw',
            systemPrompt: 'Sys',
            entries: [comp0930Second, a0921Pers, tr0925Pers],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: steerSwitchState,
        })
        const steerComp2Cold = buildCodexRequest({
            model,
            sessionId: 'sess-steer-sw',
            systemPrompt: 'Sys',
            entries: [comp0930Second, a0921Pers, tr0925Pers],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(steerComp2Cold.input).toEqual(steerComp2Warm.input)
        expect(
            developerTexts(steerComp2Cold.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:20:00 UTC'),
            ),
        ).toBe(true)

        // 7. Full-turn kept mixed-effort compaction (08:00 persistent -> 08:30 high -> 09:10 full-turn compact -> 09:20 user steer back to persistent): warm & cold both give 11:20:00 UTC (never 11:10)
        const fullMixedComp: ConversationEntry = {
            id: 'comp-full-mixed',
            sessionId: 'sess-full-mixed',
            createdAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC
            kind: 'compaction',
            summary: 'Full-turn mixed effort compaction',
            firstKeptEntryId: 'u1',
            lastKeptEntryId: 'tr-0835-h',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS,
        }
        const fullMixedState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-full-mixed',
            systemPrompt: 'Sys',
            entries: [fullMixedComp, u1, a1, trBase, a0830High, tr0835High],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: fullMixedState,
        })
        const fullMixedWarm = buildCodexRequest({
            model,
            sessionId: 'sess-full-mixed',
            systemPrompt: 'Sys',
            entries: [fullMixedComp, u1, a1, trBase, a0830High, tr0835High, u0920Steer],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: fullMixedState,
        })
        const fullMixedCold = buildCodexRequest({
            model,
            sessionId: 'sess-full-mixed',
            systemPrompt: 'Sys',
            entries: [fullMixedComp, u1, a1, trBase, a0830High, tr0835High, u0920Steer],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(fullMixedCold.input).toEqual(fullMixedWarm.input)
        expect(
            developerTexts(fullMixedCold.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:20:00 UTC'),
            ),
        ).toBe(true)
        expect(
            developerTexts(fullMixedCold.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:10:00 UTC'),
            ),
        ).toBe(false)

        // 8. Split-turn cut at a 09:02 persistent assistant (whose pre-cut tool finished at 08:59) + same-millisecond 09:06 'high' recovery assistant: warm & cold both give 11:20:00 UTC (never 11:02 or 11:06)
        const a0902Pers = makeAssistantToolCall('a-0902-p', 'c-0902', BASE_EPOCH_MS + 3_720_000, 'persistent')
        const tr0905Cut = makeToolResult('tr-0905-cut', 'c-0902', 'ok', BASE_EPOCH_MS + 3_900_000)
        const comp0906SameMs: ConversationEntry = {
            id: 'comp-0906-samems',
            sessionId: 'sess-0906-samems',
            createdAt: BASE_EPOCH_MS + 3_960_000, // 09:06:00.000 UTC
            kind: 'compaction',
            summary: 'Split cut at a-0902-p',
            firstKeptEntryId: 'a-0902-p',
            lastKeptEntryId: 'tr-0905-cut',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC (08:59 < 1h!)
        }
        const sameMsState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-0906-samems',
            systemPrompt: 'Sys',
            entries: [comp0906SameMs, a0902Pers, tr0905Cut],
            reasoningEffort: 'high',
            baseReasoningEffort: 'high',
            persistentSessionState: sameMsState,
        })
        // Recovery assistant created at the exact same millisecond as comp0906SameMs (09:06:00.000 UTC)
        const a0906SameMsHigh = makeAssistantToolCall(
            'a-0906-samems-h',
            'c-0906-sm',
            BASE_EPOCH_MS + 3_960_000,
            'high',
        )
        const tr0920SameMs = makeToolResult('tr-0920-sm', 'c-0906-sm', 'ok', BASE_EPOCH_MS + 4_800_000)
        const sameMsWarm = buildCodexRequest({
            model,
            sessionId: 'sess-0906-samems',
            systemPrompt: 'Sys',
            entries: [comp0906SameMs, a0902Pers, tr0905Cut, a0906SameMsHigh, tr0920SameMs],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
            persistentSessionState: sameMsState,
        })
        const sameMsCold = buildCodexRequest({
            model,
            sessionId: 'sess-0906-samems',
            systemPrompt: 'Sys',
            entries: [comp0906SameMs, a0902Pers, tr0905Cut, a0906SameMsHigh, tr0920SameMs],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
        })
        expect(sameMsCold.input).toEqual(sameMsWarm.input)
        expect(
            developerTexts(sameMsCold.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:20:00 UTC'),
            ),
        ).toBe(true)
        expect(
            developerTexts(sameMsCold.input).some(
                (t) =>
                    t.includes('Task deadline: 2026-04-20 11:02:00 UTC') ||
                    t.includes('Task deadline: 2026-04-20 11:06:00 UTC'),
            ),
        ).toBe(false)

        // 9. Bidirectional failed first post-compaction recovery request & mode-switch retry (both high->persistent and persistent->high) matches cold replay byte-for-byte
        const compRetry0910: ConversationEntry = {
            id: 'comp-retry-0910',
            sessionId: 'sess-comp-retry',
            createdAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC
            kind: 'compaction',
            summary: 'Compacted at 09:10',
            firstKeptEntryId: 'a1',
            lastKeptEntryId: 'tr-0850',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS, // 08:00:00 UTC
        }

        // Direction A: first recovery in 'high' fails (no response committed) -> user switches back to 'persistent' and retries => warm & cold both give 11:10:00 UTC (never 10:00:00 UTC!)
        const dirAState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr0850],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirAState,
        })
        // Failed recovery attempt in 'high'
        buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry',
            systemPrompt: 'Sys',
            entries: [compRetry0910, a1, tr0850],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirAState,
        })
        // Retry in 'persistent' without any committed post-compaction assistant
        const dirAWarm = buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry',
            systemPrompt: 'Sys',
            entries: [compRetry0910, a1, tr0850],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirAState,
        })
        const dirACold = buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry',
            systemPrompt: 'Sys',
            entries: [compRetry0910, a1, tr0850],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(dirAWarm.input).toEqual(dirACold.input)
        expect(
            developerTexts(dirAWarm.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:10:00 UTC'),
            ),
        ).toBe(true)

        // Direction B: first recovery in 'persistent' fails -> user switches to 'high' & succeeds at 09:12 -> tool at 09:20 -> switch back to 'persistent' => warm & cold both give 11:20:00 UTC (never 11:10:00 UTC!)
        const dirBState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-b',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr0850],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirBState,
        })
        // Failed recovery attempt in 'persistent' (would have renewed to 09:10 if committed)
        buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-b',
            systemPrompt: 'Sys',
            entries: [compRetry0910, a1, tr0850],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirBState,
        })
        expect(dirBState.turnBudgetAnchors.get('u1')).toBe(BASE_EPOCH_MS)
        // Retry in 'high' succeeds
        buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-b',
            systemPrompt: 'Sys',
            entries: [compRetry0910, a1, tr0850],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirBState,
        })
        expect(dirBState.turnBudgetAnchors.get('u1')).toBe(BASE_EPOCH_MS)
        const a0912HighDirB = makeAssistantToolCall('a-0912-hb', 'c-0912-hb', BASE_EPOCH_MS + 4_320_000, 'high')
        const tr0920DirB = makeToolResult('tr-0920-hb', 'c-0912-hb', 'ok', BASE_EPOCH_MS + 4_800_000)
        const dirBWarm = buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-b',
            systemPrompt: 'Sys',
            entries: [compRetry0910, a1, tr0850, a0912HighDirB, tr0920DirB],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirBState,
        })
        const dirBCold = buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-b',
            systemPrompt: 'Sys',
            entries: [compRetry0910, a1, tr0850, a0912HighDirB, tr0920DirB],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(dirBWarm.input).toEqual(dirBCold.input)
        expect(
            developerTexts(dirBWarm.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:20:00 UTC'),
            ),
        ).toBe(true)
        expect(
            developerTexts(dirBWarm.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:10:00 UTC'),
            ),
        ).toBe(false)

        // Direction C: tool crosses >= 1h threshold at 09:05 BEFORE 09:10 'high' compaction, then failed 'persistent' recovery attempt -> retry in 'high' at 09:12 -> tool at 09:20 -> switch to 'persistent' => warm & cold both give 11:20:00 UTC (never 11:05:00 UTC!)
        const dirCState = createPersistentSessionState()
        const tr0905Overdue = makeToolResult('tr-0905-c', 'c1', 'ok', BASE_EPOCH_MS + 3_900_000)
        const compRetry0910Overdue: ConversationEntry = {
            id: 'comp-retry-0910-c',
            sessionId: 'sess-comp-retry-c',
            createdAt: BASE_EPOCH_MS + 4_200_000, // 09:10:00 UTC
            kind: 'compaction',
            summary: 'Compacted at 09:10 in high after 09:05 tool',
            firstKeptEntryId: 'a1',
            lastKeptEntryId: 'tr-0905-c',
            openTurnId: 'u1',
            openTurnStartedAt: BASE_EPOCH_MS,
        }
        // Failed recovery attempt in 'persistent' (reconstructPreCompactionTurnAnchor transiently evaluates 09:05, must NOT commit 09:05 into turnBudgetAnchors!)
        buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-c',
            systemPrompt: 'Sys',
            entries: [compRetry0910Overdue, a1, tr0905Overdue],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirCState,
        })
        expect(dirCState.turnBudgetAnchors.get('u1')).toBe(BASE_EPOCH_MS)
        // Retry in 'high' succeeds at 09:12
        buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-c',
            systemPrompt: 'Sys',
            entries: [compRetry0910Overdue, a1, tr0905Overdue],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirCState,
        })
        const dirCWarm = buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-c',
            systemPrompt: 'Sys',
            entries: [compRetry0910Overdue, a1, tr0905Overdue, a0912HighDirB, tr0920DirB],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: dirCState,
        })
        const dirCCold = buildCodexRequest({
            model,
            sessionId: 'sess-comp-retry-c',
            systemPrompt: 'Sys',
            entries: [compRetry0910Overdue, a1, tr0905Overdue, a0912HighDirB, tr0920DirB],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
        })
        expect(dirCWarm.input).toEqual(dirCCold.input)
        expect(
            developerTexts(dirCWarm.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:20:00 UTC'),
            ),
        ).toBe(true)
        expect(
            developerTexts(dirCWarm.input).some((t) =>
                t.includes('Task deadline: 2026-04-20 11:05:00 UTC'),
            ),
        ).toBe(false)

        // Cached summary (pi-cached-compaction) preserves 100% byte-identical warm prefix when compactedEntries ends with an overdue tool batch OR an unanswered steer user message
        const uSteer0906 = makeUser('u-steer-0906', 'Keep going carefully', BASE_EPOCH_MS + 3_960_000)
        const uSummary0907 = makeUser('u-sum-0907', 'Summarize context', BASE_EPOCH_MS + 4_020_000)
        for (const warmTailEntries of [
            [u1, a1, tr0905Overdue],
            [u1, a1, tr0905Overdue, uSteer0906],
        ]) {
            const warmState = createPersistentSessionState()
            const warmPrefixReq = buildCodexRequest({
                model,
                sessionId: 'sess-cached-sum-tail',
                systemPrompt: 'Sys',
                entries: warmTailEntries,
                reasoningEffort: 'persistent',
                baseReasoningEffort: 'persistent',
                persistentSessionState: warmState,
            })
            const warmStateBeforeSummary = clonePersistentSessionState(warmState)
            const cachedSummaryReq = buildCodexRequest({
                model,
                sessionId: 'sess-cached-sum-tail',
                systemPrompt: 'Sys',
                entries: [...warmTailEntries, uSummary0907],
                reasoningEffort: 'high',
                baseReasoningEffort: 'persistent',
                persistentSessionState: warmState,
                isSummary: true,
            })
            // Summary requests are strictly read-only on persistentSessionState
            expect(warmState).toEqual(warmStateBeforeSummary)
            expect(cachedSummaryReq.input.slice(0, warmPrefixReq.input.length)).toEqual(
                warmPrefixReq.input,
            )
            const trailingSummaryDev = developerTexts(
                cachedSummaryReq.input.slice(warmPrefixReq.input.length),
            )
            expect(trailingSummaryDev).toContain(
                `<persistent_mode>\n${PERSISTENT_REMOVAL_NOTICE}\n</persistent_mode>`,
            )
            expect(trailingSummaryDev).toContain(
                `<developer_instructions>${PERSISTENT_BUDGET_DEACTIVATION_NOTICE}</developer_instructions>`,
            )
            expect(
                trailingSummaryDev.some((t) => t.startsWith('<current_time_reminder>')),
            ).toBe(false)
        }

        // Cross-mode switches on unanswered steer (both without and WITH pre-populated entry.reasoningEffort), post-tool tail, and uncommitted post-compaction recovery before cached summary preserve 100% byte-identical warm prefix and leave persistentSessionState untouched
        const u0800High = makeUser('u-0800-h', 'Start in high', BASE_EPOCH_MS, 'high')
        const a0801High = makeAssistantToolCall('a-0801-h', 'c-cm-1', BASE_EPOCH_MS + 60_000, 'high')
        const tr0802High = makeToolResult('tr-0802-h', 'c-cm-1', 'ok', BASE_EPOCH_MS + 120_000)
        const uSteer0906RecordedHigh = makeUser('u-steer-0906-rh', 'Queued in high then switched to persistent', BASE_EPOCH_MS + 3_960_000, 'high')
        const uSteer0906RecordedPers = makeUser('u-steer-0906-rp', 'Queued in persistent then switched to high', BASE_EPOCH_MS + 3_960_000, 'persistent')
        for (const crossModeCase of [
            {
                label: 'high -> persistent on unanswered steer',
                warmEntries: [u0800High, a0801High, tr0802High, uSteer0906],
                baseEffort: 'high',
                warmEffort: 'persistent',
                summaryEffort: 'high',
            },
            {
                label: 'high -> persistent on unanswered steer carrying recorded high effort',
                warmEntries: [u0800High, a0801High, tr0802High, uSteer0906RecordedHigh],
                baseEffort: 'high',
                warmEffort: 'persistent',
                summaryEffort: 'high',
            },
            {
                label: 'high -> high on unanswered steer carrying pre-recorded persistent effort',
                warmEntries: [u0800High, a0801High, tr0802High, uSteer0906RecordedPers],
                baseEffort: 'high',
                warmEffort: 'high',
                summaryEffort: 'low',
            },
            {
                label: 'persistent -> high on overdue tool + unanswered steer',
                warmEntries: [u1, a1, tr0905Overdue, uSteer0906],
                baseEffort: 'persistent',
                warmEffort: 'high',
                summaryEffort: 'low',
            },
            {
                label: 'persistent -> high on overdue tool + unanswered steer carrying recorded persistent effort',
                warmEntries: [u1, a1, tr0905Overdue, uSteer0906RecordedPers],
                baseEffort: 'persistent',
                warmEffort: 'high',
                summaryEffort: 'low',
            },
            {
                label: 'uncommitted 09:10 compaction warmed in high keeps 10:00 deadline across cached summary',
                warmEntries: [compRetry0910, a1, tr0850],
                baseEffort: 'persistent',
                warmEffort: 'high',
                summaryEffort: 'low',
            },
            {
                label: 'uncommitted 09:10 compaction warmed in persistent keeps 11:10 deadline across cached summary',
                warmEntries: [compRetry0910, a1, tr0850],
                baseEffort: 'persistent',
                warmEffort: 'persistent',
                summaryEffort: 'high',
            },
            {
                label: 'high -> persistent on post-tool live tail without steer',
                warmEntries: [u0800High, a0801High, tr0802High],
                baseEffort: 'high',
                warmEffort: 'persistent',
                summaryEffort: 'high',
            },
            {
                label: 'persistent -> high on overdue post-tool live tail without steer',
                warmEntries: [u1, a1, tr0905Overdue],
                baseEffort: 'persistent',
                warmEffort: 'high',
                summaryEffort: 'low',
            },
        ]) {
            const cmState = createPersistentSessionState()
            const cmWarmReq = buildCodexRequest({
                model,
                sessionId: `sess-cm-${crossModeCase.label}`,
                systemPrompt: 'Sys',
                entries: crossModeCase.warmEntries,
                reasoningEffort: crossModeCase.warmEffort,
                baseReasoningEffort: crossModeCase.baseEffort,
                persistentSessionState: cmState,
            })
            const cmStateSnapshot = clonePersistentSessionState(cmState)
            const cmSummaryReq = buildCodexRequest({
                model,
                sessionId: `sess-cm-${crossModeCase.label}`,
                systemPrompt: 'Sys',
                entries: [...crossModeCase.warmEntries, uSummary0907],
                reasoningEffort: crossModeCase.summaryEffort,
                baseReasoningEffort: crossModeCase.baseEffort,
                persistentSessionState: cmState,
                isSummary: true,
            })
            expect(cmState).toEqual(cmStateSnapshot)
            expect(cmSummaryReq.input.slice(0, cmWarmReq.input.length)).toEqual(cmWarmReq.input)
        }

        // Catalog capability revocation mid-session: cached summary must NEVER emit configuration_update: disabled or persistent developer messages once the model drops persistent support
        const revokedState = createPersistentSessionState()
        buildCodexRequest({
            model,
            sessionId: 'sess-revoked-cap',
            systemPrompt: 'Sys',
            entries: [u0800High, a0801High, tr0802High, uSteer0906],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
            persistentSessionState: revokedState,
        })
        const highOnlyRevokedModel: ModelCatalogEntry = {
            ...model,
            reasoningLevels: [{ id: 'high', requestValue: 'high' }],
            cpaCapabilities: undefined,
            persistentConfig: undefined,
        }
        const revokedSummaryReq = buildCodexRequest({
            model: highOnlyRevokedModel,
            sessionId: 'sess-revoked-cap',
            systemPrompt: 'Sys',
            entries: [u0800High, a0801High, tr0802High, uSteer0906, uSummary0907],
            reasoningEffort: 'high',
            baseReasoningEffort: 'high',
            persistentSessionState: revokedState,
            isSummary: true,
        })
        expect(JSON.stringify(revokedSummaryReq)).not.toContain('disabled')
        expect(
            developerTexts(revokedSummaryReq.input).some(
                (t) =>
                    t.startsWith('<persistent_mode>') ||
                    t.startsWith('<developer_instructions>') ||
                    t.startsWith('<current_time_reminder>'),
            ),
        ).toBe(false)

        // Failed persistent steer -> capability revoked -> high retry succeeds -> capability restored: warm & cold replay both stay clean without stale persistent injection
        const capFlapState = createPersistentSessionState()
        const uSteerFlap = makeUser('u-steer-flap', 'Try persistent', BASE_EPOCH_MS + 300_000)
        // 1. Failed request in 'persistent'
        buildCodexRequest({
            model,
            sessionId: 'sess-cap-flap',
            systemPrompt: 'Sys',
            entries: [u0800High, a0801High, tr0802High, uSteerFlap],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'high',
            persistentSessionState: capFlapState,
        })
        // 2. Capability revoked -> retry in 'high' succeeds
        buildCodexRequest({
            model: highOnlyRevokedModel,
            sessionId: 'sess-cap-flap',
            systemPrompt: 'Sys',
            entries: [u0800High, a0801High, tr0802High, uSteerFlap],
            reasoningEffort: 'high',
            baseReasoningEffort: 'high',
            persistentSessionState: capFlapState,
        })
        const a0806FlapHigh = makeAssistantText('a-flap-high', 'Done in high', BASE_EPOCH_MS + 360_000, 'high')
        const u0807NextHigh = makeUser('u-flap-next', 'Next in high', BASE_EPOCH_MS + 420_000, 'high')
        // 3. Capability restored -> next turn in 'high' must match cold replay with zero stale persistent items
        const flapWarmReq = buildCodexRequest({
            model,
            sessionId: 'sess-cap-flap',
            systemPrompt: 'Sys',
            entries: [u0800High, a0801High, tr0802High, uSteerFlap, a0806FlapHigh, u0807NextHigh],
            reasoningEffort: 'high',
            baseReasoningEffort: 'high',
            persistentSessionState: capFlapState,
        })
        const flapColdReq = buildCodexRequest({
            model,
            sessionId: 'sess-cap-flap',
            systemPrompt: 'Sys',
            entries: [u0800High, a0801High, tr0802High, uSteerFlap, a0806FlapHigh, u0807NextHigh],
            reasoningEffort: 'high',
            baseReasoningEffort: 'high',
        })
        expect(flapWarmReq.input).toEqual(flapColdReq.input)

        // Cached summary never overwrites the warm prefix's trailing configuration_update when persistentConfig has empty instructions and null turnBudget
        const emptyPersConfigModel = makeModel({
            persistentConfig: {
                instructions: '',
                turnBudget: null,
            },
        })
        const emptyPersState = createPersistentSessionState()
        const emptyPersWarmReq = buildCodexRequest({
            model: emptyPersConfigModel,
            sessionId: 'sess-empty-pers-coalesce',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr0850],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: emptyPersState,
        })
        const emptyPersSummaryReq = buildCodexRequest({
            model: emptyPersConfigModel,
            sessionId: 'sess-empty-pers-coalesce',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr0850, uSummary0907],
            reasoningEffort: 'low',
            baseReasoningEffort: 'persistent',
            persistentSessionState: emptyPersState,
            isSummary: true,
        })
        expect(emptyPersSummaryReq.input.slice(0, emptyPersWarmReq.input.length)).toEqual(
            emptyPersWarmReq.input,
        )

        // Cached summary replays recorded overdue tool-batch renewal snapshot even if catalog sets refreshIntervalSeconds=0 before summary
        const batchSnapState = createPersistentSessionState()
        const batchSnapWarmReq = buildCodexRequest({
            model,
            sessionId: 'sess-batch-snap-summary',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr0905Overdue],
            reasoningEffort: 'persistent',
            baseReasoningEffort: 'persistent',
            persistentSessionState: batchSnapState,
        })
        const zeroRefreshCatalogModel = makeModel({
            persistentConfig: {
                instructions: model.persistentConfig!.instructions,
                turnBudget: {
                    ...model.persistentConfig!.turnBudget!,
                    refreshIntervalSeconds: 0,
                },
            },
        })
        const batchSnapSummaryReq = buildCodexRequest({
            model: zeroRefreshCatalogModel,
            sessionId: 'sess-batch-snap-summary',
            systemPrompt: 'Sys',
            entries: [u1, a1, tr0905Overdue, uSummary0907],
            reasoningEffort: 'high',
            baseReasoningEffort: 'persistent',
            persistentSessionState: batchSnapState,
            isSummary: true,
        })
        expect(batchSnapSummaryReq.input.slice(0, batchSnapWarmReq.input.length)).toEqual(
            batchSnapWarmReq.input,
        )

        // CodexConnectionManager retains liveBoundaryEfforts-only state across other sessions accessing getPersistentSessionState (and 150 non-persistent model sessions leave empty states that never evict it)
        const stubBridge: NativeBridge = {}
        const connMgr = new CodexConnectionManager(stubBridge)
        const mgrStateA = connMgr.getPersistentSessionState('sess-live-efforts-only', 'ns-a')
        const compHighOnly: ConversationEntry = {
            id: 'comp-high-only',
            sessionId: 'sess-live-efforts-only',
            createdAt: BASE_EPOCH_MS + 100_000,
            kind: 'compaction',
            summary: 'Compacted in high',
            firstKeptEntryId: 'a-done-h',
            lastKeptEntryId: 'a-done-h',
        }
        const aDoneHigh = makeAssistantText('a-done-h', 'Completed in high', BASE_EPOCH_MS + 50_000, 'high')
        const mgrWarmReq = buildCodexRequest({
            model,
            sessionId: 'sess-live-efforts-only',
            systemPrompt: 'Sys',
            entries: [compHighOnly, aDoneHigh, uSteer0906RecordedPers],
            reasoningEffort: 'high',
            baseReasoningEffort: 'high',
            persistentSessionState: mgrStateA,
        })
        // Run 150 non-persistent model sessions (> MAX_PERSISTENT_STATES=128) to confirm they leave 0 retained state and never evict mgrStateA
        for (let idx = 0; idx < 150; idx += 1) {
            const npSid = `sess-np-${idx}`
            const npState = connMgr.getPersistentSessionState(npSid, 'ns-a')
            buildCodexRequest({
                model: highOnlyRevokedModel,
                sessionId: npSid,
                systemPrompt: 'Sys',
                entries: [u0800High],
                reasoningEffort: 'high',
                baseReasoningEffort: 'high',
                persistentSessionState: npState,
            })
        }
        const mgrStateAAfterPrune = connMgr.getPersistentSessionState('sess-live-efforts-only', 'ns-a')
        const mgrSummaryReq = buildCodexRequest({
            model,
            sessionId: 'sess-live-efforts-only',
            systemPrompt: 'Sys',
            entries: [compHighOnly, aDoneHigh, uSteer0906RecordedPers, uSummary0907],
            reasoningEffort: 'low',
            baseReasoningEffort: 'high',
            persistentSessionState: mgrStateAAfterPrune,
            isSummary: true,
        })
        expect(mgrSummaryReq.input.slice(0, mgrWarmReq.input.length)).toEqual(mgrWarmReq.input)
        void connMgr.dispose()
    })
})
