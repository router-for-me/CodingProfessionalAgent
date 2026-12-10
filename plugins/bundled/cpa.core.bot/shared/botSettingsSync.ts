/**
 * Lightweight in-process coordination between Bot settings writes (renderer)
 * and Bot runtime policy resolution (agent) so an immediate Bot run right after
 * editing subagent roles waits for the authoritative Main save to settle first.
 */
let pendingSaveChain: Promise<void> = Promise.resolve()

export function trackBotSettingsSave<T>(promise: Promise<T>): Promise<T> {
    const settled = promise.then(
        () => undefined,
        () => undefined,
    )
    pendingSaveChain = pendingSaveChain.then(
        () => settled,
        () => settled,
    )
    return promise
}

export async function waitForPendingBotSettingsSave(): Promise<void> {
    await pendingSaveChain
}
