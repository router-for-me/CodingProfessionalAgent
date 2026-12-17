import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { SessionItem, SubAgentRecord } from '@cpa/plugin-api'
import { HostServicesProvider } from '@cpa/plugin-ui'
import { SubAgentPanelContent } from './SubAgentPanelContent.js'

function createAgent(overrides: Partial<SubAgentRecord> = {}): SubAgentRecord {
    return {
        id: 'ag-1',
        name: 'Worker',
        color: '#9b7dff',
        icon: 'sparkle',
        parentSessionId: 'bot-sess-1',
        sessionId: 'ag-1',
        modelId: 'gpt-6.3-astra',
        status: 'completed',
        createdAt: 1000,
        updatedAt: 2000,
        ...overrides,
    }
}

const EMPTY_SESSIONS: readonly SessionItem[] = Object.freeze([])
const EMPTY_AGENTS: readonly SubAgentRecord[] = Object.freeze([])
const EMPTY_TAB_IDS: readonly string[] = Object.freeze([])
const EMPTY_ENTRIES: readonly any[] = Object.freeze([])
const EMPTY_MODELS: readonly any[] = Object.freeze([])
const EMPTY_SETTINGS = Object.freeze({})

function createServices(options?: {
    sessions?: readonly SessionItem[]
    agents?: readonly SubAgentRecord[]
    clearableCount?: number
    clearPreCompactionCompleted?: (sessionId: string) => Promise<readonly string[]>
}) {
    const sessions = options?.sessions ?? EMPTY_SESSIONS
    const agents = options?.agents ?? EMPTY_AGENTS
    const clearableCount = options?.clearableCount ?? 0
    return {
        sessions: {
            getSnapshot: () => sessions,
            subscribe: () => () => {},
        },
        subAgents: {
            getAgents: () => agents,
            getFocusedId: () => null,
            getOpenTabIds: () => EMPTY_TAB_IDS,
            openTab: vi.fn(),
            focusTab: vi.fn(),
            subscribe: () => () => {},
            getClearablePreCompactionCount: () => clearableCount,
            subscribeClearablePreCompaction: () => () => {},
            clearPreCompactionCompleted: options?.clearPreCompactionCompleted ?? vi.fn().mockResolvedValue([]),
        },
        chatMessages: {
            ensureSessionLoaded: vi.fn().mockResolvedValue(undefined),
            getEntries: () => EMPTY_ENTRIES,
            subscribeEntries: () => () => {},
        },
        models: {
            getModels: () => EMPTY_MODELS,
        },
        settings: {
            getSnapshot: () => EMPTY_SETTINGS,
            subscribe: () => () => {},
        },
    }
}

describe('SubAgentPanelContent', () => {
    beforeEach(async () => {
        await i18n.changeLanguage('zh-CN')
    })

    it('renders right-aligned Clear button next to Subagents label for Bot sessions and invokes clearPreCompactionCompleted', async () => {
        const clearMock = vi.fn().mockResolvedValue(['ag-1'])
        const botSession: SessionItem = {
            id: 'bot-sess-1',
            title: 'Monitor Bot',
            botId: 'bot-1',
            pinned: false,
            createdAt: 1,
            updatedAt: 1,
        }
        const agents = [
            createAgent({ id: 'ag-1', name: 'PreCompactionDone', status: 'completed' }),
            createAgent({ id: 'ag-2', name: 'AlreadyCleared', status: 'completed', clearedAt: 5000 }),
            createAgent({ id: 'ag-3', name: 'PostCompactionRunning', status: 'running' }),
        ]

        render(
            <HostServicesProvider
                services={
                    createServices({
                        sessions: [botSession],
                        agents,
                        clearableCount: 1,
                        clearPreCompactionCompleted: clearMock,
                    }) as any
                }
            >
                <SubAgentPanelContent sessionId="bot-sess-1" />
            </HostServicesProvider>,
        )

        const headerLabel = screen.getByText('子智能体')
        const clearBtn = screen.getByTestId('subagent-clear-button')
        expect(headerLabel.parentElement).toBe(clearBtn.parentElement)
        expect(headerLabel.parentElement?.className).toContain('justify-between')
        expect(clearBtn).toHaveTextContent('清空')
        expect(clearBtn).toBeEnabled()

        // Already-cleared subagents must not render even if passed through a mock service
        expect(screen.getByText('PreCompactionDone')).toBeInTheDocument()
        expect(screen.queryByText('AlreadyCleared')).not.toBeInTheDocument()
        expect(screen.getByText('PostCompactionRunning')).toBeInTheDocument()

        await userEvent.click(clearBtn)
        await waitFor(() => {
            expect(clearMock).toHaveBeenCalledWith('bot-sess-1')
        })
    })

    it('disables the Clear button in Bot sessions when there are no clearable pre-compaction subagents', () => {
        const botSession: SessionItem = {
            id: 'bot-sess-1',
            title: 'Monitor Bot',
            botId: 'bot-1',
            pinned: false,
            createdAt: 1,
            updatedAt: 1,
        }

        render(
            <HostServicesProvider
                services={
                    createServices({
                        sessions: [botSession],
                        agents: [createAgent({ id: 'ag-1', status: 'running' })],
                        clearableCount: 0,
                    }) as any
                }
            >
                <SubAgentPanelContent sessionId="bot-sess-1" />
            </HostServicesProvider>,
        )

        const clearBtn = screen.getByTestId('subagent-clear-button')
        expect(clearBtn).toBeDisabled()
    })

    it('does not render the Clear button for non-Bot sessions', async () => {
        await i18n.changeLanguage('en')
        const normalSession: SessionItem = {
            id: 'sess-normal-1',
            title: 'Normal Chat',
            pinned: false,
            createdAt: 1,
            updatedAt: 1,
        }

        render(
            <HostServicesProvider
                services={
                    createServices({
                        sessions: [normalSession],
                        agents: [createAgent({ parentSessionId: 'sess-normal-1' })],
                        clearableCount: 1,
                    }) as any
                }
            >
                <SubAgentPanelContent sessionId="sess-normal-1" />
            </HostServicesProvider>,
        )

        expect(screen.getByText('Subagents')).toBeInTheDocument()
        expect(screen.queryByTestId('subagent-clear-button')).not.toBeInTheDocument()
    })
})
