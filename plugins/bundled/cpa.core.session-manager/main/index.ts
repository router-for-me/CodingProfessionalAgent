import { definePluginEntry } from '@cpa/plugin-sdk'
import type { AgentRunStatus, PluginContext, RpcDescriptor, ServiceDescriptor } from '@cpa/plugin-api'
import { SessionService, type SessionReadOptions, type SessionServiceOptions } from './sessionService.js'
import { SessionRunRegistry } from './sessionRunRegistry.js'
import type {
    QueryMetricsOptions,
    ResumePromptSyncState,
    SessionDelegateRunRequest,
    SessionItem,
    SessionSetSystemPromptOptions,
} from '../../../../src/shared/types.js'

const STRING_CHUNK_SIZE = 512 * 1024

async function encodeStreamSnapshot(sessionId: unknown, runId: unknown, header: unknown, batches: unknown): Promise<string> {
    if (typeof sessionId !== 'string' || typeof runId !== 'string' || !header || typeof header !== 'object' ||
        Array.isArray(header) || !('type' in header) || header.type !== 'agent-end' || 'entries' in header ||
        !Array.isArray(batches) || !batches.length) throw new Error('Invalid terminal snapshot')

    let start = performance.now()
    const yieldIfBusy = async () => {
        if (performance.now() - start < 5) return
        await new Promise<void>((resolve) => setImmediate(resolve))
        start = performance.now()
    }

    // JSON-escape native strings in slices. Splitting even a surrogate pair preserves both code units.
    const encodeFields = async (fields: unknown, content?: string): Promise<string> => {
        if (!fields || typeof fields !== 'object' || Array.isArray(fields) ||
            (content !== undefined && 'content' in fields)) throw new Error('Invalid terminal snapshot fields')
        let data = '{'
        let separator = ''
        for (const [key, value] of Object.entries(fields)) {
            if (value === undefined) continue
            data += separator + JSON.stringify(key) + ':'
            separator = ','
            if (typeof value !== 'string' || value.length <= STRING_CHUNK_SIZE) {
                data += JSON.stringify(value)
                continue
            }
            data += '"'
            for (let i = 0; i < value.length; i += STRING_CHUNK_SIZE) {
                await yieldIfBusy()
                data += JSON.stringify(value.slice(i, i + STRING_CHUNK_SIZE)).slice(1, -1)
            }
            data += '"'
        }
        if (content !== undefined) data += separator + '"content":[' + content + ']'
        return data + '}'
    }

    // Reuse the interiors of validated arrays. Native records only occur at the entry or block level.
    const encodeBatches = async (parts: unknown, entries: boolean): Promise<string> => {
        if (!Array.isArray(parts)) throw new Error('Invalid terminal snapshot batches')
        let data = ''
        let separator = ''
        for (const part of parts) {
            await yieldIfBusy()
            if (typeof part === 'string') {
                const rows = JSON.parse(part)
                if (!Array.isArray(rows)) throw new Error('Invalid terminal snapshot batch')
                if (!rows.length) continue
                data += separator + part.trim().slice(1, -1)
            } else if (entries) {
                const content = part?.content === undefined ? undefined : await encodeBatches(part.content, false)
                data += separator + await encodeFields(part?.fields, content)
            } else {
                data += separator + await encodeFields(part)
            }
            separator = ','
        }
        return data
    }
    const envelope = JSON.stringify({ sessionId, runId, event: header })
    return envelope.slice(0, -2) + ',"entries":[' + await encodeBatches(batches, true) + ']}}'
}

export const sessionManagerMainEntry = definePluginEntry({
    runtime: 'main',
    activate(context: PluginContext) {
        const emitEvent = (event: any, rpcCtx?: any) => {
            if (typeof rpcCtx?.emitEvent === 'function') {
                rpcCtx.emitEvent(event)
            } else if (typeof rpcCtx?.emitNativeEvent === 'function') {
                rpcCtx.emitNativeEvent(event)
            } else if (typeof (context as any)?.emitEvent === 'function') {
                (context as any).emitEvent(event)
            }
            void context.events?.emit?.(event.kind, event)
        }

        const options = (context as any).options as SessionServiceOptions | undefined
        const sessionService = new SessionService(options)
        const sessionRunRegistry = new SessionRunRegistry(emitEvent)

        // 1. Register Services
        context.register<ServiceDescriptor<SessionService>>({
            kind: 'service',
            id: 'sessionService',
            value: {
                id: 'sessionService',
                dependencies: [],
                create: () => sessionService,
                dispose: (service) => {
                    service.close()
                },
            },
        })

        context.register<ServiceDescriptor<SessionRunRegistry>>({
            kind: 'service',
            id: 'sessionRunRegistry',
            value: {
                id: 'sessionRunRegistry',
                dependencies: [],
                create: () => sessionRunRegistry,
                dispose: (service) => {
                    service.cleanupClientRuns('desktop-main')
                },
            },
        })

        const sessionWriter = (delta: boolean): RpcDescriptor => {
            const method = delta ? 'session:setDelta' : 'session:set'
            return {
                method,
                aliases: [delta ? 'SessionSetDelta' : 'SessionSet'],
                ipcChannel: method,
                capability: 'sessions.write',
                invoke: async (rpcCtx, args) => {
                    const sessionId = args[0] as string
                    const result = delta
                        ? await sessionService.setDelta(sessionId, args[1])
                        : await sessionService.set(sessionId, args[1])
                    emitEvent({
                        operationId: `entries-${sessionId}`,
                        sequence: Date.now(),
                        kind: 'session:entries-updated',
                        data: JSON.stringify({ sessionId }),
                    }, rpcCtx)
                    return result
                },
            }
        }

        const broadcastStreamEvent = (snapshot: boolean): RpcDescriptor => {
            const method = snapshot ? 'session:broadcastStreamSnapshot' : 'session:broadcastStreamEvent'
            return {
                method,
                aliases: [snapshot ? 'SessionBroadcastStreamSnapshot' : 'SessionBroadcastStreamEvent'],
                ipcChannel: method,
                capability: 'sessions.manage',
                invoke: async (rpcCtx, [sessionId, runId, value, batches]) => {
                    const data = snapshot
                        ? await encodeStreamSnapshot(sessionId, runId, value, batches)
                        : JSON.stringify({ sessionId, runId, event: value })
                    // Compact clients reconcile entries via paged reads after idle. Other
                    // clients still need the authoritative terminal snapshot in this event.
                    const compactData = value && typeof value === 'object' && 'type' in value && value.type === 'agent-end'
                        && (snapshot || 'entries' in value)
                        ? JSON.stringify({ sessionId, runId, event: { ...value, entries: undefined } })
                        : undefined
                    emitEvent({
                        operationId: 'stream-' + sessionId,
                        sequence: Date.now(),
                        kind: 'session:stream-event',
                        sourceClientId: rpcCtx.clientId,
                        data,
                        ...(compactData !== undefined ? { compactData } : {}),
                    }, rpcCtx)
                },
            }
        }

        // 2. Register RPC Descriptors
        const rpcList: RpcDescriptor[] = [
            {
                method: 'session:get',
                aliases: ['SessionGet'],
                ipcChannel: 'session:get',
                capability: 'sessions.read',
                invoke: async (_ctx, args) =>
                    sessionService.getForClient(args[0] as string, args[1] as SessionReadOptions | undefined),
            },
            sessionWriter(false),
            sessionWriter(true),
            {
                method: 'session:getSystemPrompt',
                aliases: ['SessionGetSystemPrompt'],
                ipcChannel: 'session:getSystemPrompt',
                capability: 'sessions.read',
                invoke: async (_rpcCtx, args) => sessionService.getSystemPrompt(args[0] as string),
            },
            {
                method: 'session:setSystemPrompt',
                aliases: ['SessionSetSystemPrompt'],
                ipcChannel: 'session:setSystemPrompt',
                capability: 'sessions.write',
                invoke: async (_rpcCtx, args) =>
                    sessionService.setSystemPrompt(
                        args[0] as string,
                        args[1] as string,
                        args[2] as SessionSetSystemPromptOptions | undefined,
                    ),
            },
            {
                method: 'session:delete',
                aliases: ['SessionDelete'],
                ipcChannel: 'session:delete',
                capability: 'sessions.write',
                invoke: async (rpcCtx, args) => {
                    const sessionId = args[0] as string
                    sessionRunRegistry.removePendingDelegateRunsForSession(sessionId)
                    const result = await sessionService.delete(sessionId)
                    emitEvent(
                        {
                            operationId: `delete-${sessionId}`,
                            sequence: Date.now(),
                            kind: 'session:deleted',
                            data: JSON.stringify({ sessionId }),
                        },
                        rpcCtx,
                    )
                    return result
                },
            },
            {
                method: 'session:list',
                aliases: ['SessionList'],
                ipcChannel: 'session:list',
                capability: 'sessions.read',
                invoke: async () => sessionService.list(),
            },
            {
                method: 'session:listSessions',
                aliases: ['SessionListSessions'],
                ipcChannel: 'session:listSessions',
                capability: 'sessions.read',
                invoke: async () => sessionService.listSessions(),
            },
            {
                method: 'session:listSessionsByScheduleId',
                aliases: ['SessionListSessionsByScheduleId'],
                ipcChannel: 'session:listSessionsByScheduleId',
                capability: 'sessions.read',
                invoke: async (_rpcCtx, args) =>
                    sessionService.listSessionsByScheduleId(args[0] as string),
            },
            {
                method: 'session:setMeta',
                aliases: ['SessionSetMeta'],
                ipcChannel: 'session:setMeta',
                capability: 'sessions.write',
                invoke: async (rpcCtx, args) => {
                    const session = args[0] as Partial<SessionItem> & { id: string }
                    const result = await sessionService.setMeta(session)
                    const fullList = await sessionService.listSessions()
                    const fullItem = fullList.find((s) => s.id === session.id) ?? session
                    emitEvent(
                        {
                            operationId: `meta-${session.id}`,
                            sequence: Date.now(),
                            kind: 'session:meta-updated',
                            data: JSON.stringify(fullItem),
                        },
                        rpcCtx,
                    )
                    return result
                },
            },
            {
                method: 'session:broadcastRunStatus',
                aliases: ['SessionBroadcastRunStatus'],
                ipcChannel: 'session:broadcastRunStatus',
                capability: 'sessions.manage',
                invoke: async (rpcCtx, args) => {
                    return sessionRunRegistry.registerOrUpdate({
                        sessionId: args[0] as string,
                        status: args[1] as AgentRunStatus,
                        runId: args[2] as string,
                        clientId: rpcCtx.clientId || (args[3] as string) || 'desktop-main',
                    })
                },
            },
            broadcastStreamEvent(false),
            broadcastStreamEvent(true),
            {
                method: 'session:broadcastSubAgentState',
                aliases: ['SessionBroadcastSubAgentState'],
                ipcChannel: 'session:broadcastSubAgentState',
                capability: 'sessions.manage',
                invoke: async (rpcCtx, args) => {
                    emitEvent(
                        {
                            operationId: `subagent-state-${args[0] as string}`,
                            sequence: Date.now(),
                            kind: 'session:subagent-state',
                            sourceClientId: rpcCtx.clientId,
                            data: JSON.stringify({
                                parentSessionId: args[0],
                                agents: args[1],
                            }),
                        },
                        rpcCtx,
                    )
                },
            },
            {
                method: 'session:updateSubAgent',
                aliases: ['SessionUpdateSubAgent'],
                ipcChannel: 'session:updateSubAgent',
                capability: 'sessions.write',
                invoke: async (_rpcCtx, args) =>
                    sessionService.updateSubAgent(
                        args[0] as Parameters<SessionService['updateSubAgent']>[0],
                    ),
            },
            {
                method: 'session:clearSubAgents',
                aliases: ['SessionClearSubAgents'],
                ipcChannel: 'session:clearSubAgents',
                capability: 'sessions.write',
                invoke: async (rpcCtx, args) => {
                    const parentSessionId = args[0] as string
                    const subAgentIds = args[1] as string[]
                    const clearedAt = args[2] as number | undefined
                    const updatedAgents = await sessionService.clearSubAgents(
                        parentSessionId,
                        subAgentIds,
                        clearedAt,
                    )
                    if (updatedAgents.length > 0) {
                        emitEvent(
                            {
                                operationId: `subagent-state-${parentSessionId}`,
                                sequence: Date.now(),
                                kind: 'session:subagent-state',
                                sourceClientId: rpcCtx.clientId,
                                data: JSON.stringify({
                                    parentSessionId,
                                    agents: updatedAgents,
                                }),
                            },
                            rpcCtx,
                        )
                    }
                    return updatedAgents
                },
            },
            {
                method: 'session:abortRun',
                aliases: ['SessionAbortRun'],
                ipcChannel: 'session:abortRun',
                capability: 'sessions.manage',
                invoke: async (rpcCtx, args) => {
                    emitEvent(
                        {
                            operationId: `abort-${args[0] as string}`,
                            sequence: Date.now(),
                            kind: 'session:abort-run',
                            data: JSON.stringify({
                                sessionId: args[0],
                                reason: args[1],
                            }),
                        },
                        rpcCtx,
                    )
                },
            },
            {
                method: 'session:getActiveRuns',
                aliases: ['SessionGetActiveRuns'],
                ipcChannel: 'session:getActiveRuns',
                capability: 'sessions.read',
                invoke: async () => sessionRunRegistry.getActiveRuns(),
            },
            {
                method: 'session:getResumePromptState',
                aliases: ['SessionGetResumePromptState'],
                ipcChannel: 'session:getResumePromptState',
                capability: 'sessions.read',
                invoke: async () => sessionRunRegistry.getResumePromptState(),
            },
            {
                method: 'session:broadcastResumePromptState',
                aliases: ['SessionBroadcastResumePromptState'],
                ipcChannel: 'session:broadcastResumePromptState',
                capability: 'sessions.manage',
                invoke: async (_rpcCtx, args) =>
                    sessionRunRegistry.broadcastResumePromptState(
                        args[0] as ResumePromptSyncState,
                    ),
            },
            {
                method: 'session:resumePromptAction',
                aliases: ['SessionResumePromptAction'],
                ipcChannel: 'session:resumePromptAction',
                capability: 'sessions.manage',
                invoke: async (_rpcCtx, args) =>
                    sessionRunRegistry.dispatchResumePromptAction(
                        args[0] as 'continue' | 'abort',
                    ),
            },
            {
                method: 'session:delegateRun',
                aliases: ['SessionDelegateRun'],
                ipcChannel: 'session:delegateRun',
                capability: 'sessions.manage',
                invoke: async (rpcCtx, args) => {
                    const req = args[0] as SessionDelegateRunRequest
                    if (req) {
                        sessionRunRegistry.addPendingDelegateRun(req)
                    }
                    emitEvent(
                        {
                            operationId: req?.requestId || `delegate-${Date.now()}`,
                            sequence: Date.now(),
                            kind: 'session:delegate-run',
                            data: JSON.stringify(req),
                        },
                        rpcCtx,
                    )
                    return (req?.sessionId as string) || ''
                },
            },
            {
                method: 'session:claimPendingDelegateRuns',
                aliases: ['SessionClaimPendingDelegateRuns'],
                ipcChannel: 'session:claimPendingDelegateRuns',
                capability: 'sessions.manage',
                invoke: async () => sessionRunRegistry.claimPendingDelegateRuns(),
            },
            {
                method: 'session:ackDelegateRun',
                aliases: ['SessionAckDelegateRun'],
                ipcChannel: 'session:ackDelegateRun',
                capability: 'sessions.manage',
                invoke: async (_rpcCtx, args) => {
                    sessionRunRegistry.ackDelegateRun(args[0] as string)
                },
            },
            {
                method: 'session:queryMetrics',
                aliases: ['SessionQueryMetrics'],
                ipcChannel: 'session:queryMetrics',
                capability: 'sessions.read',
                invoke: async (_rpcCtx, args) =>
                    sessionService.queryMetrics(args[0] as QueryMetricsOptions),
            },
            {
                method: 'session:search',
                aliases: ['SessionSearch'],
                ipcChannel: 'session:search',
                capability: 'sessions.read',
                invoke: async (_rpcCtx, args) =>
                    sessionService.search(
                        args[0] as string,
                        args[1] as number | undefined,
                    ),
            },
            {
                method: 'session:findUnfinished',
                aliases: ['SessionFindUnfinished'],
                ipcChannel: 'session:findUnfinished',
                capability: 'sessions.read',
                invoke: async () => sessionService.findUnfinished(),
            },
        ]

        for (const rpc of rpcList) {
            context.register<RpcDescriptor>({
                kind: 'rpc',
                id: rpc.method,
                value: rpc,
            })
        }
    },
})

export const entry = sessionManagerMainEntry
export default sessionManagerMainEntry
