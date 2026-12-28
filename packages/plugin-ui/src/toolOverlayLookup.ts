/** Share one lazy alias index per immutable overlay snapshot and ID convention. */
export function createToolOverlayLookup(normalizeId: (id: string) => string) {
    const aliasesBySnapshot = new WeakMap<object, Map<string, string>>()

    return function findOverlay<T extends { toolCallId?: string }>(
        overlays: Readonly<Record<string, T>> | undefined,
        id?: string,
    ): T | undefined {
        if (!overlays || !id) return undefined
        const exact = overlays[id]
        if (exact != null) return exact
        const normalized = normalizeId(id)
        const direct = overlays[normalized] ?? overlays[`call_${normalized}`]
        if (direct != null) return direct

        let aliases = aliasesBySnapshot.get(overlays)
        if (!aliases) {
            aliases = new Map()
            for (const key of Object.keys(overlays)) {
                const callId = overlays[key]?.toolCallId || ''
                if (typeof callId !== 'string') continue
                const primary = normalizeId(callId)
                // Canonical keys already hit above. For legacy keys the first match wins.
                if (key !== primary && !aliases.has(primary)) aliases.set(primary, key)
            }
            aliasesBySnapshot.set(overlays, aliases)
        }
        const key = aliases.get(normalized)
        return key === undefined ? undefined : overlays[key]
    }
}

export const findToolOverlay = createToolOverlayLookup((id) => id.split('|', 1)[0] ?? id)
