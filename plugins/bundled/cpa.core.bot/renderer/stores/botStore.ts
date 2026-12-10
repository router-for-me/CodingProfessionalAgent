import { create } from 'zustand'
import type { BotItem } from '@cpa/plugin-api'

export interface BotStoreState {
    bots: BotItem[]
    activeBotIds: string[]
    loaded: boolean
    modalOpen: boolean
    editingBot: BotItem | null
    deletingBot: BotItem | null
    setBots: (bots: BotItem[]) => void
    upsertBot: (bot: BotItem) => void
    removeBot: (botId: string) => void
    setBotRunning: (botId: string, running: boolean) => void
    openCreateModal: () => void
    openEditModal: (bot: BotItem) => void
    closeModal: () => void
    openDeleteModal: (bot: BotItem) => void
    closeDeleteModal: () => void
    reset: () => void
}

function sortBots(list: BotItem[]): BotItem[] {
    return [...list].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
}

/**
 * Pure state container for CPA Bot UI and runtime coordination.
 * Zero I/O, zero RPC calls, zero side effects.
 */
export const useBotStore = create<BotStoreState>((set) => ({
    bots: [],
    activeBotIds: [],
    loaded: false,
    modalOpen: false,
    editingBot: null,
    deletingBot: null,

    setBots: (bots) =>
        set({
            bots: sortBots(bots),
            loaded: true,
        }),

    upsertBot: (bot) =>
        set((state) => {
            const idx = state.bots.findIndex((item) => item.id === bot.id)
            const next =
                idx >= 0
                    ? state.bots.map((item, i) => (i === idx ? bot : item))
                    : [bot, ...state.bots]
            return {
                bots: sortBots(next),
                loaded: true,
                editingBot: state.editingBot?.id === bot.id ? bot : state.editingBot,
                deletingBot: state.deletingBot?.id === bot.id ? bot : state.deletingBot,
            }
        }),

    removeBot: (botId) =>
        set((state) => ({
            bots: state.bots.filter((item) => item.id !== botId),
            activeBotIds: state.activeBotIds.filter((id) => id !== botId),
            editingBot: state.editingBot?.id === botId ? null : state.editingBot,
            modalOpen: state.editingBot?.id === botId ? false : state.modalOpen,
            deletingBot: state.deletingBot?.id === botId ? null : state.deletingBot,
        })),

    setBotRunning: (botId, running) =>
        set((state) => {
            const exists = state.activeBotIds.includes(botId)
            if (running && !exists) {
                return { activeBotIds: [...state.activeBotIds, botId] }
            }
            if (!running && exists) {
                return { activeBotIds: state.activeBotIds.filter((id) => id !== botId) }
            }
            return state
        }),

    openCreateModal: () =>
        set({
            modalOpen: true,
            editingBot: null,
        }),

    openEditModal: (bot) =>
        set({
            modalOpen: true,
            editingBot: bot,
        }),

    closeModal: () =>
        set({
            modalOpen: false,
            editingBot: null,
        }),

    openDeleteModal: (bot) =>
        set({
            deletingBot: bot,
        }),

    closeDeleteModal: () =>
        set({
            deletingBot: null,
        }),

    reset: () =>
        set({
            bots: [],
            activeBotIds: [],
            loaded: false,
            modalOpen: false,
            editingBot: null,
            deletingBot: null,
        }),
}))
