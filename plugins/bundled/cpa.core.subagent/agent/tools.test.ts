import { describe, expect, it, vi } from 'vitest'
import {
    createSendMessageTool,
    createSpawnAgentTool,
    createStopAgentTool,
    createSubAgentTools,
    type SubAgentExecutionCoordinator,
} from './tools.js'

describe('sub-agent tools', () => {
    const createMockCoordinator = (): SubAgentExecutionCoordinator => ({
        spawn: vi.fn(async () => ({ content: [{ type: 'text', text: 'spawned' }] })),
        sendMessage: vi.fn(async () => ({ content: [{ type: 'text', text: 'sent' }] })),
        stop: vi.fn(() => ({ content: [{ type: 'text', text: 'stopped' }] })),
    })

    it('validates spawn/send/stop arguments', () => {
        const coordinator = createMockCoordinator()
        const [spawn, send, stop] = createSubAgentTools(coordinator)
        expect([spawn, send, stop].map((tool) => tool?.exposure)).toEqual(['direct', 'direct', 'direct'])
        expect(spawn?.validate({ prompt: 'do work', name: 'Atlas', model: 'flash' })).toEqual({
            prompt: 'do work',
            name: 'Atlas',
            model: 'flash',
        })
        expect(spawn?.validate({ prompt: 'review', name: 'Grok', model: 'grok-4.6:xhigh' })).toEqual({
            prompt: 'review',
            name: 'Grok',
            model: 'grok-4.6:xhigh',
            reasoning_effort: undefined,
            thinking: undefined,
        })
        expect(spawn?.validate({ prompt: 'review', name: 'Grok', model: 'grok-4.6', thinking: 'xhigh' })).toEqual({
            prompt: 'review',
            name: 'Grok',
            model: 'grok-4.6',
            reasoning_effort: undefined,
            thinking: 'xhigh',
        })
        expect(() => spawn?.validate({ prompt: '   ', name: 'Atlas', model: 'flash' })).toThrow(/prompt/)
        expect(() => spawn?.validate({ prompt: 'do work', model: 'flash' })).toThrow(/name/)
        expect(() => spawn?.validate({ prompt: 'do work', name: 'Atlas' })).toThrow(/model/)
        expect(send?.validate({ agent_id: 'a1', message: 'hi' })).toEqual({
            agent_id: 'a1',
            message: 'hi',
        })
        expect(send?.validate({ target: 'a1', message: 'hi' })).toEqual({
            agent_id: 'a1',
            message: 'hi',
        })
        expect(send?.validate({ agentId: 'a1', text: 'hi' })).toEqual({
            agent_id: 'a1',
            message: 'hi',
        })
        expect(() => send?.validate({ agent_id: 'a1' })).toThrow(/message/)
        expect(stop?.validate({ agent_id: 'a1' })).toEqual({ agent_id: 'a1' })
        expect(stop?.validate({ target: 'a1' })).toEqual({ agent_id: 'a1' })
        expect(() => stop?.validate({})).toThrow(/agent_id/)
    })

    it('returns retry instructions when spawn prompt or send message is missing', () => {
        const coordinator = createMockCoordinator()
        const [spawn, send] = createSubAgentTools(coordinator)

        expect(() =>
            spawn?.validate({
                name: 'issue-reviewer',
                model: 'gpt-6-astra',
                role: 'role-reviewer',
            }),
        ).toThrow(
            'prompt is required and must be a non-empty string. Retry spawn_agent once with the complete task instructions in prompt; do not omit prompt.',
        )
        expect(() =>
            spawn?.validate({
                prompt: '   ',
                name: 'issue-reviewer',
                model: 'gpt-6-astra',
            }),
        ).toThrow(
            'prompt must be a non-empty string. Retry spawn_agent once with the complete task instructions in prompt; do not omit prompt.',
        )
        expect(() => send?.validate({ agent_id: 'a1' })).toThrow(
            'message is required and must be a non-empty string. Retry send_message with the follow-up text in message; do not omit message.',
        )
        expect(() => send?.validate({ agent_id: 'a1', message: '   ' })).toThrow(
            'message must be a non-empty string. Retry send_message with the follow-up text in message; do not omit message.',
        )
    })

    it('exposes tools in spawn / send / stop order', () => {
        const coordinator = createMockCoordinator()
        const tools = createSubAgentTools(coordinator)
        expect(tools.map((tool) => tool.name)).toEqual([
            'spawn_agent',
            'send_message',
            'stop_agent',
        ])
        expect(tools[0]?.parameters).toMatchObject({
            required: ['prompt', 'name'],
        })
        expect(tools[0]?.description).not.toContain('cannot spawn their own sub-agents')
    })

    it('executes spawn via coordinator forwarding options and context', async () => {
        const coordinator = createMockCoordinator()
        const spawnTool = createSpawnAgentTool(coordinator)
        const abortController = new AbortController()
        const onUpdate = vi.fn()

        const result = await spawnTool.execute(
            'call-1',
            {
                prompt: 'test prompt',
                name: 'Worker',
                model: 'gpt-4o',
                reasoning_effort: 'high',
            },
            {
                sessionId: 'session-parent-1',
                signal: abortController.signal,
                onUpdate,
            },
        )

        expect(result.content[0]).toEqual({ type: 'text', text: 'spawned' })
        expect(coordinator.spawn).toHaveBeenCalledWith('test prompt', {
            name: 'Worker',
            toolCallId: 'call-1',
            parentSessionId: 'session-parent-1',
            modelId: 'gpt-4o',
            reasoningEffort: 'high',
            signal: abortController.signal,
            onUpdate,
        })
    })

    it('validates and forwards role parameter to coordinator', async () => {
        const coordinator = createMockCoordinator()
        const spawnTool = createSpawnAgentTool(coordinator)

        const validated = spawnTool.validate({
            prompt: 'review changes',
            name: 'Reviewer',
            model: 'claude-sonnet-5',
            role: '代码审查员',
        })
        expect(validated.role).toBe('代码审查员')

        await spawnTool.execute('call-2', validated, { sessionId: 'session-parent-2' })
        expect(coordinator.spawn).toHaveBeenCalledWith('review changes', expect.objectContaining({
            name: 'Reviewer',
            role: '代码审查员',
            modelId: 'claude-sonnet-5',
            parentSessionId: 'session-parent-2',
        }))
    })

    it('allows omitting model when role is specified, but rejects when both are missing', () => {
        const coordinator = createMockCoordinator()
        const spawnTool = createSpawnAgentTool(coordinator)

        const validated = spawnTool.validate({
            prompt: 'review changes',
            name: 'Reviewer',
            role: '代码审查员',
        })
        expect(validated.role).toBe('代码审查员')
        expect(validated.model).toBeUndefined()

        expect(() =>
            spawnTool.validate({
                prompt: 'review changes',
                name: 'Reviewer',
            }),
        ).toThrow('model is required when role is not specified')
    })

    it('executes sendMessage and stopAgent via coordinator', async () => {
        const coordinator = createMockCoordinator()
        const sendTool = createSendMessageTool(coordinator)
        const stopTool = createStopAgentTool(coordinator)
        const abortController = new AbortController()

        const sendRes = await sendTool.execute(
            'call-send',
            { agent_id: 'agent-1', message: 'hello' },
            { sessionId: 'session-parent-1', signal: abortController.signal },
        )
        expect(sendRes.content[0]).toEqual({ type: 'text', text: 'sent' })
        expect(coordinator.sendMessage).toHaveBeenCalledWith(
            'agent-1',
            'hello',
            abortController.signal,
            { parentSessionId: 'session-parent-1', toolCallId: 'call-send' },
        )

        const stopRes = await stopTool.execute(
            'call-stop',
            { agent_id: 'agent-1' },
            { sessionId: 'session-parent-1' },
        )
        expect(stopRes.content[0]).toEqual({ type: 'text', text: 'stopped' })
        expect(coordinator.stop).toHaveBeenCalledWith('agent-1', {
            parentSessionId: 'session-parent-1',
        })

        // Fail closed when caller session context is missing or empty (prevents cross-session fallback)
        const noSessionSend = await sendTool.execute('call-no-sess-send', { agent_id: 'agent-1', message: 'hi' }, {})
        expect(noSessionSend.isError).toBe(true)
        const noSessionStop = await stopTool.execute('call-no-sess-stop', { agent_id: 'agent-1' }, { sessionId: '   ' })
        expect(noSessionStop.isError).toBe(true)
        expect(coordinator.sendMessage).toHaveBeenCalledTimes(1)
        expect(coordinator.stop).toHaveBeenCalledTimes(1)
    })

    it('documents exact context token metrics in spawn_agent and send_message descriptions', () => {
        const coordinator = createMockCoordinator()
        const [spawnTool, sendTool] = createSubAgentTools(coordinator)

        expect(spawnTool?.description).toContain('context_tokens')
        expect(spawnTool?.description).toContain('max_context_tokens')
        expect(spawnTool?.description).toContain('context_usage')
        expect(sendTool?.description).toContain('context_tokens')
        expect(sendTool?.description).toContain('max_context_tokens')
        expect(sendTool?.description).toContain('context_usage')
        expect(spawnTool?.description).toContain('unknown')
        expect(spawnTool?.description).toContain('estimated')
        expect(sendTool?.description).toContain('unknown')
        expect(sendTool?.description).toContain('estimated')
    })

    it('switches spawn_agent and send_message descriptions to async non-blocking mode when executionMode is async', () => {
        const coordinator = createMockCoordinator()
        const [syncSpawn, syncSend] = createSubAgentTools(coordinator, [], { executionMode: 'sync' })
        const [asyncSpawn, asyncSend] = createSubAgentTools(coordinator, [], { executionMode: 'async' })

        expect(syncSpawn?.description).toContain('Waits until the sub-agent finishes')
        expect(syncSend?.description).toContain('starts a new turn and waits for the last message')

        expect(asyncSpawn?.description).toContain('asynchronously in the background')
        expect(asyncSpawn?.description).toContain('delivered back to you automatically')
        expect(asyncSpawn?.description).toContain('never mention sub-agents')
        expect(asyncSpawn?.description).not.toContain('Waits until the sub-agent finishes')

        expect(asyncSend?.description).toContain('asynchronously without blocking')
        expect(asyncSend?.description).toContain('delivered back to you automatically')
        expect(asyncSend?.description).toContain('without mentioning sub-agents')
        expect(asyncSend?.description).not.toContain('starts a new turn and waits for the last message')
    })

    it('forwards toolCallId from send_message execute to coordinator.sendMessage for replay idempotency', async () => {
        const coordinator = createMockCoordinator()
        const [, sendTool] = createSubAgentTools(coordinator)
        await sendTool!.execute(
            'tc-send-forward-1',
            { agent_id: 'sa-1', message: 'Check status' },
            { sessionId: 'parent-1' } as any,
        )
        expect(coordinator.sendMessage).toHaveBeenCalledWith(
            'sa-1',
            'Check status',
            undefined,
            { parentSessionId: 'parent-1', toolCallId: 'tc-send-forward-1' },
        )
    })
})
