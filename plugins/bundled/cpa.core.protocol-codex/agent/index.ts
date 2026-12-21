import { definePluginEntry } from '@cpa/plugin-sdk'
import type {
    PluginContext,
    ProtocolProviderContribution,
    ProtocolSessionContext,
} from '@cpa/plugin-api'
import { CodexProtocolSession } from './CodexProtocolSession.js'
import { createGeminiSearchTransport } from './geminiSearch.js'
import {
    CodexClient,
    DEFAULT_FIRST_EVENT_TIMEOUT_MS,
    DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    DEFAULT_WALL_CLOCK_CHECK_INTERVAL_MS,
    DEFAULT_CANCEL_TIMEOUT_MS,
    type CodexClientOptions,
    type CodexClientStreamInput,
    type CodexClientStreamOptions,
} from './codexClient.js'
import {
    canonicalizeBaseUrl,
    CodexConnectionManager,
    buildWebSocketHeaders,
    resolveCodexWebSocketUrl,
    DEFAULT_CONNECTION_NAMESPACE,
    IDLE_TTL_MS,
    MAX_AGE_MS,
    CONNECT_TIMEOUT_MS,
    MAX_CONNECT_RETRIES,
    CANCEL_CLEANUP_TIMEOUT_MS,
    type CodexConnectionLease,
    type CodexConnectionMode,
} from './codexConnectionManager.js'
import { buildCodexRequest, type CodexRequestSpeed, type BuildCodexRequestInput } from './codexRequest.js'
import { convertConversationToCodexInput, codexCallId } from './codexMessages.js'
import {
    DEFAULT_PERSISTENT_INSTRUCTIONS,
    DEFAULT_PERSISTENT_TURN_BUDGET,
    MAX_PERSISTENT_BUDGET_SECONDS,
    PERSISTENT_BUDGET_DEACTIVATION_NOTICE,
    PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX,
    PERSISTENT_REASONING_ID,
    PERSISTENT_REMOVAL_NOTICE,
    PERSISTENT_REPLACEMENT_NOTICE,
    PERSISTENT_STEP_TIME_REMINDER_INTERVAL_MS,
    PERSISTENT_WIRE_EFFORT,
    PersistentContextTracker,
    adaptPersistentBudgetInstructions,
    adaptPersistentInstructions,
    clonePersistentSessionState,
    createPersistentSessionState,
    formatCurrentTimeReminder,
    formatPersistentRemainingDuration,
    formatPersistentUtcTimestamp,
    isPersistentReasoningEffort,
    modelSupportsPersistentReasoning,
    renderPersistentDeadlineMessage,
    toCodexWireReasoningEffort,
    type PersistentBoundarySnapshot,
    type PersistentSessionState,
} from './persistentMode.js'
import {
    parseCodexEvents,
    CODEX_STREAM_CLOSED_BEFORE_COMPLETED,
    DEFAULT_MAX_TOOL_ARGUMENT_CHARS,
    FILE_CONTENT_MAX_TOOL_ARGUMENT_CHARS,
    resolveMaxToolArgumentChars,
} from './codexStream.js'
import {
    DegenerationDetector,
    detectRepetitionLoop,
    isBenignFormattingUnit,
    type DegenerationDetectorOptions,
    type RepetitionLoopMatch,
} from './degenerationDetector.js'
import { parseStreamingJson } from './streamingJson.js'
import {
    classifyCodexError,
    shouldRetryCodex,
    isCodexTransientError,
    isCodexContextOverflowError,
    readCodexStatus,
    readCodexCode,
    readCodexErrorMessage,
    CODEX_RETRY_DELAYS_MS,
} from './codexRetry.js'
import type { CodexResponseCreate, CodexToolDefinition, CodexInputItem, CodexFunctionTool } from './types.js'

export {
    canonicalizeBaseUrl,
    CodexClient,
    CodexConnectionManager,
    CodexProtocolSession,
    buildCodexRequest,
    convertConversationToCodexInput,
    codexCallId,
    DEFAULT_PERSISTENT_INSTRUCTIONS,
    DEFAULT_PERSISTENT_TURN_BUDGET,
    MAX_PERSISTENT_BUDGET_SECONDS,
    PERSISTENT_BUDGET_DEACTIVATION_NOTICE,
    PERSISTENT_DEADLINE_REPLACEMENT_SUFFIX,
    PERSISTENT_REASONING_ID,
    PERSISTENT_REMOVAL_NOTICE,
    PERSISTENT_REPLACEMENT_NOTICE,
    PERSISTENT_STEP_TIME_REMINDER_INTERVAL_MS,
    PERSISTENT_WIRE_EFFORT,
    PersistentContextTracker,
    adaptPersistentBudgetInstructions,
    adaptPersistentInstructions,
    clonePersistentSessionState,
    createPersistentSessionState,
    formatCurrentTimeReminder,
    formatPersistentRemainingDuration,
    formatPersistentUtcTimestamp,
    isPersistentReasoningEffort,
    modelSupportsPersistentReasoning,
    renderPersistentDeadlineMessage,
    toCodexWireReasoningEffort,
    parseCodexEvents,
    parseStreamingJson,
    classifyCodexError,
    shouldRetryCodex,
    isCodexTransientError,
    isCodexContextOverflowError,
    readCodexStatus,
    readCodexCode,
    readCodexErrorMessage,
    CODEX_RETRY_DELAYS_MS,
    buildWebSocketHeaders,
    resolveCodexWebSocketUrl,
    DEFAULT_CONNECTION_NAMESPACE,
    IDLE_TTL_MS,
    MAX_AGE_MS,
    CONNECT_TIMEOUT_MS,
    MAX_CONNECT_RETRIES,
    CANCEL_CLEANUP_TIMEOUT_MS,
    CODEX_STREAM_CLOSED_BEFORE_COMPLETED,
    DEFAULT_FIRST_EVENT_TIMEOUT_MS,
    DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    DEFAULT_WALL_CLOCK_CHECK_INTERVAL_MS,
    DEFAULT_CANCEL_TIMEOUT_MS,
    DEFAULT_MAX_TOOL_ARGUMENT_CHARS,
    FILE_CONTENT_MAX_TOOL_ARGUMENT_CHARS,
    resolveMaxToolArgumentChars,
    DegenerationDetector,
    detectRepetitionLoop,
    isBenignFormattingUnit,
}

export type {
    CodexClientOptions,
    CodexClientStreamInput,
    CodexClientStreamOptions,
    CodexConnectionLease,
    CodexConnectionMode,
    CodexRequestSpeed,
    BuildCodexRequestInput,
    CodexResponseCreate,
    CodexToolDefinition,
    CodexInputItem,
    CodexFunctionTool,
    DegenerationDetectorOptions,
    RepetitionLoopMatch,
    PersistentBoundarySnapshot,
    PersistentSessionState,
}

export const protocolCodexAgentEntry = definePluginEntry({
    runtime: 'agent',
    activate(context: PluginContext) {
        const geminiSearchTransport = createGeminiSearchTransport(context.capabilityClient)
        context.register<ProtocolProviderContribution>({
            kind: 'protocol',
            id: 'codex-responses-ws',
            value: {
                id: 'codex-responses-ws',
                name: 'CLIProxyAPI Codex Responses WebSocket',
                isDefault: true,
                createConnectionManager: (bridge: unknown) => {
                    return new CodexConnectionManager(bridge as any)
                },
                createSession: (options: ProtocolSessionContext) => {
                    return new CodexProtocolSession({ ...options, geminiSearchTransport })
                },
                createClient: (options: ProtocolSessionContext) => {
                    return new CodexProtocolSession({ ...options, geminiSearchTransport })
                },
            },
        })
    },
})

export const entry = protocolCodexAgentEntry
export default protocolCodexAgentEntry
