/**
 * HookProvider: unified agent lifecycle hook contribution execution and failure policies.
 * Dispatches hook events across all lifecycle points with configurable failure modes ('open' | 'closed'),
 * chaining input modifications, aggregating additional contexts, and managing permission decisions.
 */

import type {
    HookContribution,
    HookEventName,
    HookInput,
    HookResult,
    SessionRunPolicy,
} from '@cpa/plugin-api'
import {
    rendererRegistry,
    type RendererRegistry,
} from '@/plugins/platform/rendererRegistry'
import {
    agentPluginRuntime,
    agentRegistry,
} from '@/plugins/platform/AgentPluginRuntimeHost'

export type {
    HookContribution,
    HookEventName,
    HookInput,
    HookResult,
}

export interface HookExecutionResult {
    continue: boolean
    shouldStop?: boolean
    retryable?: boolean
    message?: string
    stopReason?: string
    additionalContexts: string[]
    additionalContext?: string
    updatedInput?: unknown
    systemMessage?: string
    decision?: 'allow' | 'deny' | 'ask'
    permissionMode?: 'allow' | 'deny' | 'ask'
    sessionRunPolicy?: SessionRunPolicy
    errors: Error[]
}

export interface HookProviderContext {
    extensionRegistry?: RendererRegistry
    hooks?: readonly HookContribution[]
    abortOnSignal?: boolean
}

/**
 * Execute a single hook contribution according to its failureMode ('open' vs 'closed').
 * If failureMode is 'closed' and execution throws, the error is re-thrown (fail-closed).
 * If failureMode is 'open' and execution throws, the error is captured and execution continues (fail-open).
 */
export async function runHook(
    hook: HookContribution,
    input: HookInput = { event: hook.event, sessionId: 'default-session', payload: {} }
): Promise<HookExecutionResult> {
    try {
        const result = await hook.execute(input)
        const additionalContexts: string[] = []
        if (result?.additionalContexts && Array.isArray(result.additionalContexts)) {
            additionalContexts.push(...result.additionalContexts.filter(Boolean))
        } else if (typeof result?.additionalContext === 'string' && result.additionalContext.trim()) {
            additionalContexts.push(result.additionalContext)
        }

        const shouldContinue = result?.continue ?? true

        return {
            continue: shouldContinue,
            shouldStop: !shouldContinue,
            ...(result?.retryable ? { retryable: true } : {}),
            message: result?.message ?? result?.stopReason,
            stopReason: result?.stopReason ?? result?.message,
            additionalContexts,
            additionalContext: additionalContexts.length > 0 ? additionalContexts.join('\n\n') : undefined,
            updatedInput: result?.updatedInput,
            systemMessage: result?.systemMessage,
            decision: result?.decision,
            permissionMode: result?.permissionMode,
            sessionRunPolicy: result?.sessionRunPolicy,
            errors: [],
        }
    } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        if (hook.failureMode === 'closed') {
            throw error
        }
        return {
            continue: true,
            shouldStop: false,
            additionalContexts: [],
            errors: [error],
        }
    }
}

/**
 * Run all matching hook contributions for a specific lifecycle event.
 * Chaining rules:
 * - Hooks are executed in order (sorted by order ASC).
 * - Contexts are accumulated across hooks.
 * - Updated inputs are passed to subsequent hooks in payload.
 * - Any hook returning continue: false or decision: 'deny' halts further processing.
 */
export async function executeHookContributions(
    event: HookEventName,
    input: HookInput,
    context: HookProviderContext = {}
): Promise<HookExecutionResult> {
    const registry = context.extensionRegistry ?? agentRegistry
    let allHooks = context.hooks ?? registry.getHookContributions(event)
    if (allHooks.length === 0 && registry !== rendererRegistry) {
        allHooks = rendererRegistry.getHookContributions(event)
    }
    const matchingHooks = allHooks
        .filter((hook) => hook.event === event)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))

    const errors: Error[] = []
    const additionalContexts: string[] = []
    let currentPayload = { ...(input.payload ?? {}) }
    let lastUpdatedInput: unknown = undefined
    let lastSystemMessage: string | undefined = undefined
    let lastDecision: 'allow' | 'deny' | 'ask' | undefined = undefined
    let lastPermissionMode: 'allow' | 'deny' | 'ask' | undefined = undefined

    for (const hook of matchingHooks) {
        if (context.abortOnSignal && input.signal?.aborted) {
            return {
                continue: false,
                shouldStop: true,
                message: 'Aborted',
                stopReason: 'Aborted',
                additionalContexts,
                additionalContext:
                    additionalContexts.length > 0 ? additionalContexts.join('\n\n') : undefined,
                updatedInput: lastUpdatedInput,
                systemMessage: lastSystemMessage,
                decision: lastDecision,
                permissionMode: lastPermissionMode,
                errors,
            }
        }
        const currentInput: HookInput = {
            ...input,
            event,
            payload: currentPayload,
        }

        const res = await runHook(hook, currentInput)

        if (res.errors.length > 0) {
            errors.push(...res.errors)
        }

        if (res.additionalContexts && res.additionalContexts.length > 0) {
            additionalContexts.push(...res.additionalContexts)
        }

        if (res.systemMessage) {
            lastSystemMessage = res.systemMessage
        }

        if (res.decision) {
            if (res.decision === 'deny' || !lastDecision) {
                lastDecision = res.decision
            }
        }

        if (res.permissionMode) {
            if (res.permissionMode === 'deny' || !lastPermissionMode) {
                lastPermissionMode = res.permissionMode
            }
        }

        if (res.updatedInput !== undefined) {
            lastUpdatedInput = res.updatedInput
            if (event === 'UserPromptSubmit' && typeof res.updatedInput === 'string') {
                currentPayload = { ...currentPayload, prompt: res.updatedInput }
            } else if (
                (event === 'PreToolUse' || event === 'PermissionRequest' || event === 'PostToolUse') &&
                typeof res.updatedInput === 'object' &&
                res.updatedInput !== null
            ) {
                currentPayload = {
                    ...currentPayload,
                    tool_input: res.updatedInput as Record<string, unknown>,
                }
            }
        }

        if (res.continue === false || res.decision === 'deny') {
            return {
                continue: false,
                shouldStop: true,
                ...(res.retryable ? { retryable: true } : {}),
                message: res.message ?? res.stopReason,
                stopReason: res.stopReason ?? res.message,
                additionalContexts,
                additionalContext:
                    additionalContexts.length > 0 ? additionalContexts.join('\n\n') : undefined,
                updatedInput: lastUpdatedInput,
                systemMessage: lastSystemMessage,
                decision: lastDecision ?? res.decision,
                permissionMode: lastPermissionMode ?? res.permissionMode,
                errors,
            }
        }
    }

    return {
        continue: true,
        shouldStop: false,
        additionalContexts,
        additionalContext:
            additionalContexts.length > 0 ? additionalContexts.join('\n\n') : undefined,
        updatedInput: lastUpdatedInput,
        systemMessage: lastSystemMessage,
        decision: lastDecision,
        permissionMode: lastPermissionMode,
        errors,
    }
}

/**
 * Execute capability-gated BeforeSessionRun hooks registered in the isolated Agent Registry.
 * Only plugins holding the 'agent.run' capability may participate in BeforeSessionRun policy hooks,
 * and hook inputs never include user message text or attachments.
 */
export async function executeBeforeSessionRunHooks(
    input: {
        sessionId: string
        payload: Record<string, unknown>
        signal?: AbortSignal
    },
    context?: {
        extensionRegistry?: RendererRegistry
        hooks?: readonly HookContribution[]
        hasCapability?: (pluginId: string, capability: string) => boolean
    },
): Promise<HookExecutionResult> {
    const targetRegistry = context?.extensionRegistry ?? agentRegistry
    const checkCap =
        context?.hasCapability ??
        ((pluginId: string, capability: string): boolean => {
            const pkg = agentPluginRuntime.catalog.getPackage(pluginId)
            const declared = pkg?.manifest?.capabilities
            return Array.isArray(declared) && declared.includes(capability)
        })

    let hooks: HookContribution[] = []
    if (context?.hooks) {
        hooks = context.hooks.filter((h) => h.event === 'BeforeSessionRun')
    } else if (typeof targetRegistry?.kernelRegistry?.list === 'function') {
        const records = targetRegistry.kernelRegistry.list<HookContribution>('hook')
        for (const rec of records) {
            if (rec.value?.event !== 'BeforeSessionRun') continue
            if (!checkCap(rec.owner.id, 'agent.run')) continue
            hooks.push(rec.value)
        }
    }

    hooks.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))

    const mergeSessionRunPolicies = (
        prev: SessionRunPolicy | undefined,
        next: SessionRunPolicy,
    ): SessionRunPolicy => {
        if (!prev) return { ...next }
        const mergedAllowedTools =
            prev.allowedToolNames && next.allowedToolNames
                ? prev.allowedToolNames.filter((name) => next.allowedToolNames!.includes(name))
                : (prev.allowedToolNames ?? next.allowedToolNames)
        const prevFinish = prev.onRunFinish
        const nextFinish = next.onRunFinish
        return {
            ...next,
            ...prev,
            // Restrictive fields may only tighten, never weaken an earlier authoritative policy
            ...(mergedAllowedTools !== undefined ? { allowedToolNames: mergedAllowedTools } : {}),
            ...(prev.clearProjectContext || next.clearProjectContext
                ? { clearProjectContext: true }
                : {}),
            ...(prev.ignoreGlobalSystemFiles || next.ignoreGlobalSystemFiles
                ? { ignoreGlobalSystemFiles: true }
                : {}),
            ...(prev.subagentExecutionMode ?? next.subagentExecutionMode
                ? { subagentExecutionMode: prev.subagentExecutionMode ?? next.subagentExecutionMode }
                : {}),
            ...(prev.ensureSubagentsEnabled || next.ensureSubagentsEnabled
                ? { ensureSubagentsEnabled: true }
                : {}),
            ...(prev.subagentRoles !== undefined || next.subagentRoles !== undefined
                ? { subagentRoles: prev.subagentRoles ?? next.subagentRoles }
                : {}),
            ...(prevFinish && nextFinish
                ? {
                      onRunFinish: (succeeded, errorMessage, meta) => {
                          let prevResult: void | Promise<void>
                          let nextResult: void | Promise<void>
                          try {
                              prevResult = prevFinish(succeeded, errorMessage, meta)
                          } finally {
                              nextResult = nextFinish(succeeded, errorMessage, meta)
                          }
                          const hasAsync =
                              Boolean(prevResult && typeof (prevResult as Promise<void>).then === 'function') ||
                              Boolean(nextResult && typeof (nextResult as Promise<void>).then === 'function')
                          if (hasAsync) {
                              return Promise.allSettled([
                                  Promise.resolve(prevResult),
                                  Promise.resolve(nextResult),
                              ]).then(() => undefined)
                          }
                          return undefined
                      },
                  }
                : { onRunFinish: prevFinish ?? nextFinish }),
        }
    }

    let mergedPolicy: SessionRunPolicy | undefined
    let rolledBack = false
    const rollbackAcquiredLeases = (reason: string): void => {
        if (rolledBack) return
        rolledBack = true
        try {
            mergedPolicy?.onRunFinish?.(false, reason, { aborted: true })
        } catch {
            // Best-effort lease rollback
        }
    }

    const errors: Error[] = []
    const additionalContexts: string[] = []

    for (const hook of hooks) {
        if (input.signal?.aborted) {
            rollbackAcquiredLeases('Aborted before session run')
            return {
                continue: false,
                shouldStop: true,
                message: 'Aborted before session run',
                stopReason: 'aborted',
                additionalContexts,
                errors,
            }
        }
        let res: HookExecutionResult
        try {
            res = await runHook(hook, {
                event: 'BeforeSessionRun',
                sessionId: input.sessionId,
                payload: input.payload,
                signal: input.signal,
            })
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err ?? 'BeforeSessionRun hook failed')
            rollbackAcquiredLeases(reason)
            throw err
        }
        if (res.errors.length > 0) {
            errors.push(...res.errors)
        }
        if (res.additionalContexts.length > 0) {
            additionalContexts.push(...res.additionalContexts)
        }
        if (res.sessionRunPolicy) {
            mergedPolicy = mergeSessionRunPolicies(mergedPolicy, res.sessionRunPolicy)
        }
        if (input.signal?.aborted) {
            rollbackAcquiredLeases('Aborted before session run')
            return {
                continue: false,
                shouldStop: true,
                message: 'Aborted before session run',
                stopReason: 'aborted',
                additionalContexts,
                errors,
            }
        }
        if (res.continue === false || res.decision === 'deny') {
            const denyReason = res.message ?? res.stopReason ?? 'Session run denied by policy'
            rollbackAcquiredLeases(denyReason)
            return {
                continue: false,
                shouldStop: true,
                ...(res.retryable ? { retryable: true } : {}),
                message: res.message ?? res.stopReason,
                stopReason: res.stopReason ?? res.message,
                additionalContexts,
                errors,
            }
        }
    }

    if (input.signal?.aborted) {
        rollbackAcquiredLeases('Aborted before session run')
        return {
            continue: false,
            shouldStop: true,
            message: 'Aborted before session run',
            stopReason: 'aborted',
            additionalContexts,
            errors,
        }
    }

    return {
        continue: true,
        shouldStop: false,
        additionalContexts,
        sessionRunPolicy: mergedPolicy,
        errors,
    }
}

export function hasBeforeSessionRunHooks(context?: {
    extensionRegistry?: RendererRegistry
    hasCapability?: (pluginId: string, capability: string) => boolean
}): boolean {
    const targetRegistry = context?.extensionRegistry ?? agentRegistry
    if (typeof targetRegistry?.kernelRegistry?.list !== 'function') {
        return false
    }
    const checkCap =
        context?.hasCapability ??
        ((pluginId: string, capability: string): boolean => {
            const pkg = agentPluginRuntime.catalog.getPackage(pluginId)
            const declared = pkg?.manifest?.capabilities
            return Array.isArray(declared) && declared.includes(capability)
        })
    const records = targetRegistry.kernelRegistry.list<HookContribution>('hook')
    return records.some(
        (rec) => rec.value?.event === 'BeforeSessionRun' && checkCap(rec.owner.id, 'agent.run'),
    )
}

/**
 * Facade class for HookProvider.
 */
export class HookProvider {
    static runHook = runHook
    static execute = executeHookContributions
    static hasBeforeSessionRunHooks = hasBeforeSessionRunHooks
    static executeBeforeSessionRun = executeBeforeSessionRunHooks
}
