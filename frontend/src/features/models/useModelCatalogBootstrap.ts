import { useEffect, useRef } from 'react'
import { useModelCatalogStore } from '@/stores/modelCatalogStore'
import { useSettingsStore } from '@/stores/settingsStore'
import {
    invalidateActiveModelCatalog,
    refreshModelCatalog,
    resetActiveModelCatalog,
} from '@/features/models/modelCatalogService'

const MODEL_CATALOG_REFRESH_DEBOUNCE_MS = 400

export function useModelCatalogBootstrap(): void {
    const cliProxyApi = useSettingsStore((state) => state.settings.cliProxyApi)
    const lastConfigRef = useRef<{ baseUrl: string; apiKey: string } | null>(null)

    useEffect(() => {
        const baseUrl = cliProxyApi.baseUrl.trim()
        const apiKey = cliProxyApi.apiKey.trim()

        if (!baseUrl || !apiKey) {
            lastConfigRef.current = null
            resetActiveModelCatalog()
            return
        }

        const isSameConfig =
            lastConfigRef.current?.baseUrl === baseUrl &&
            lastConfigRef.current?.apiKey === apiKey
        const currentStatus = useModelCatalogStore.getState().status

        // If this exact config was already successfully loaded and ready, skip redundant re-fetch
        if (isSameConfig && currentStatus === 'ready') {
            return
        }

        // On initial startup when no catalog has been fetched yet, fetch immediately
        // instead of waiting for the settings-typing debounce window.
        if (lastConfigRef.current === null && currentStatus === 'idle') {
            lastConfigRef.current = { baseUrl, apiKey }
            void refreshModelCatalog({ baseUrl, apiKey })
            return
        }

        if (!isSameConfig && lastConfigRef.current !== null) {
            // Immediately bump requestGeneration and strip endpoint-scoped capabilities/instructions
            // so in-flight responses for the old config cannot land during debounce and fast A->B->A re-fetches A.
            lastConfigRef.current = { baseUrl, apiKey }
            invalidateActiveModelCatalog()
        }

        const timer = window.setTimeout(() => {
            lastConfigRef.current = { baseUrl, apiKey }
            void refreshModelCatalog({ baseUrl, apiKey })
        }, MODEL_CATALOG_REFRESH_DEBOUNCE_MS)

        return () => {
            window.clearTimeout(timer)
        }
    }, [cliProxyApi.baseUrl, cliProxyApi.apiKey])
}
