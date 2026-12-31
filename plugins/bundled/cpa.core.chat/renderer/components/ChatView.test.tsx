import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { HostServicesProvider } from '@cpa/plugin-ui'
import type { DisplayMessage, HostServices } from '@cpa/plugin-api'
import { ChatView } from './ChatView.js'

describe('ChatView', () => {
    let mockServices: any
    let mockMessages: any[]
    let mockEntries: any[]
    let mockSessions: any[]
    let mockAgentRunState: any
    const EMPTY_OBJ = {}

    beforeEach(async () => {
        await i18n.changeLanguage('en')
        mockMessages = []
        mockEntries = []
        mockSessions = [
            {
                id: 'test-session-1',
                title: 'Test Session',
                pinned: false,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            },
        ]
        mockAgentRunState = { isStreaming: false, activeRunId: null }
        mockServices = {
            sessions: {
                getSnapshot: () => mockSessions,
                subscribe: () => () => {},
                getCurrentSessionId: () => 'test-session-1',
                setCurrentSessionId: vi.fn(),
                markRead: vi.fn(),
                isManuallyMarkedUnread: () => false,
                getActiveRun: () => null,
                subscribeRuns: () => () => {},
            },
            chatMessages: {
                getDisplayMessages: () => mockMessages,
                getEntries: () => mockEntries,
                replaceSessionEntries: vi.fn(),
                subscribeMessages: () => () => {},
                ensureSessionLoaded: vi.fn().mockResolvedValue(undefined),
                schedulePersist: vi.fn(),
                forkSession: vi.fn().mockResolvedValue('forked-session-1'),
                executeHook: vi.fn().mockResolvedValue(undefined),
                getToolOverlays: () => EMPTY_OBJ,
                subscribeToolOverlays: () => () => {},
                isCompacting: () => false,
                subscribeCompaction: () => () => {},
                getWorktreeSetup: () => null,
                subscribeWorktreeSetup: () => () => {},
                retryWorktreeSetup: vi.fn().mockResolvedValue({ ok: true }),
                continueAnywayWorktreeSetup: vi.fn().mockResolvedValue(undefined),
                autoFixWorktreeSetup: vi.fn().mockResolvedValue(undefined),
                toggleWorktreeSetupDetails: vi.fn(),
                approveTool: vi.fn(),
                rejectTool: vi.fn(),
                send: vi.fn().mockResolvedValue('test-session-1'),
                retrySession: vi.fn().mockResolvedValue(undefined),
                getAgentRunState: () => mockAgentRunState,
                subscribeAgentRunState: () => () => {},
            },
            ui: {
                pushToast: vi.fn(),
                emitEvent: vi.fn(),
            },
            navigation: {
                navigate: vi.fn(),
            },
        }
    })

    it('renders message list in a container and syncs session', () => {
        mockServices.chatMessages.getEntriesSnapshot = vi.fn(() => mockEntries)
        mockServices.chatMessages.getEntries = vi.fn(() => mockEntries)
        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="test-session-1" />
            </HostServicesProvider>,
        )

        expect(screen.getByTestId('message-list-scroller')).toBeInTheDocument()
        expect(mockServices.sessions.setCurrentSessionId).toHaveBeenCalledWith('test-session-1')
        expect(mockServices.chatMessages.ensureSessionLoaded).toHaveBeenCalledWith('test-session-1')
        expect(mockServices.chatMessages.getEntriesSnapshot).toHaveBeenCalledWith('test-session-1')
        expect(mockServices.chatMessages.getEntries).not.toHaveBeenCalled()
    })

    it('subscribes to actual prompt building and clears the status without writing history', () => {
        let building = false
        const listeners = new Set<() => void>()
        mockServices.chatMessages.isBuildingSystemPrompt = () => building
        mockServices.chatMessages.subscribeSystemPromptBuild = (_sessionId: string, listener: () => void) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
        }
        mockAgentRunState = { isStreaming: true, activeRunId: 'run-1' }
        const { unmount } = render(
            <HostServicesProvider services={mockServices}>
                <ChatView sessionId="test-session-1" />
            </HostServicesProvider>,
        )
        expect(screen.queryByTestId('system-prompt-build-status')).not.toBeInTheDocument()

        act(() => {
            building = true
            listeners.forEach((listener) => listener())
        })
        expect(screen.getByRole('status')).toHaveTextContent('Building enhanced system prompt')
        expect(screen.queryByTestId('tool-activity')).not.toBeInTheDocument()

        act(() => {
            building = false
            listeners.forEach((listener) => listener())
        })
        expect(screen.queryByTestId('system-prompt-build-status')).not.toBeInTheDocument()
        expect(mockMessages).toEqual([])
        expect(mockEntries).toEqual([])
        expect(mockServices.chatMessages.replaceSessionEntries).not.toHaveBeenCalled()
        expect(mockServices.chatMessages.schedulePersist).not.toHaveBeenCalled()
        unmount()
        expect(listeners.size).toBe(0)
    })

    it('shows retries only on visible turns and clears the hint without writing history', () => {
        let run = { status: 'retrying', runId: 'run-1' }
        mockServices.sessions.getActiveRun = () => run
        const view = () => (
            <HostServicesProvider services={mockServices}>
                <ChatView sessionId="test-session-1" />
            </HostServicesProvider>
        )
        const { rerender, unmount } = render(view())
        expect(screen.getByRole('status')).toHaveTextContent('Retrying…')
        run = { ...run, status: 'running' }
        rerender(view())
        expect(screen.queryByText('Retrying…')).not.toBeInTheDocument()
        mockEntries = [{ kind: 'user', visibility: 'internal', content: [{ type: 'text', text: 'background' }] }]
        run = { ...run, status: 'retrying' }
        rerender(view())
        expect(screen.queryByText('Retrying…')).not.toBeInTheDocument()
        expect(mockServices.chatMessages.replaceSessionEntries).not.toHaveBeenCalled()
        expect(mockServices.chatMessages.schedulePersist).not.toHaveBeenCalled()
        unmount()
    })

    it('reflects active running status from agent run state', () => {
        mockServices.chatMessages.getAgentRunState = () => ({
            isStreaming: true,
            activeRunId: 'run-1',
        })

        mockMessages = [
            {
                kind: 'message',
                id: 'u1',
                sessionId: 'test-session-1',
                role: 'user',
                content: 'hello',
                parts: [{ type: 'text', text: 'hello' }],
                createdAt: 100,
            } as any,
        ]

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="test-session-1" />
            </HostServicesProvider>,
        )

        expect(screen.getByTestId('turn-header')).toBeInTheDocument()
    })

    it('triggers retrySession when retry button is clicked', async () => {
        mockMessages = [
            {
                kind: 'message',
                id: 'u1',
                sessionId: 'test-session-1',
                role: 'user',
                content: 'Write a binary search',
                parts: [{ type: 'text', text: 'Write a binary search' }],
                createdAt: 100,
            } as any,
            {
                kind: 'message',
                id: 'a1',
                sessionId: 'test-session-1',
                role: 'assistant',
                content: '',
                status: 'error',
                errorMessage: 'Rate limit exceeded',
                createdAt: 105,
            } as any,
        ]

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="test-session-1" />
            </HostServicesProvider>,
        )

        const retryButton = screen.getByRole('button', { name: /Retry/i })
        fireEvent.click(retryButton)

        await waitFor(() => {
            expect(mockServices.chatMessages.retrySession).toHaveBeenCalledWith('test-session-1')
        })
    })

    it('triggers forkSession when fork action is clicked', async () => {
        mockMessages = [
            {
                kind: 'message',
                id: 'a1',
                sessionId: 'test-session-1',
                role: 'assistant',
                content: 'Here is the binary search code',
                status: 'done',
                createdAt: 105,
            } as any,
        ]

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="test-session-1" />
            </HostServicesProvider>,
        )

        const forkButton = screen.getByTestId('message-fork-btn')
        fireEvent.click(forkButton)

        await waitFor(() => {
            expect(mockServices.chatMessages.forkSession).toHaveBeenCalledWith('test-session-1', 'a1')
            expect(mockServices.navigation.navigate).toHaveBeenCalledWith('/chat/forked-session-1')
        })
    })

    it('triggers chatMessages.send with editMessageId when editing and sending user message', async () => {
        mockMessages = [
            {
                kind: 'message',
                id: 'u1',
                sessionId: 'test-session-1',
                role: 'user',
                content: 'original message',
                parts: [{ type: 'text', text: 'original message' }],
                createdAt: 100,
            } as any,
        ]

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="test-session-1" />
            </HostServicesProvider>,
        )

        const editButton = screen.getByRole('button', { name: /Edit/i })
        fireEvent.click(editButton)

        const editor = screen.getByRole('textbox')
        fireEvent.input(editor, { target: { textContent: 'updated message' } })

        const sendButton = screen.getByRole('button', { name: /Send/i })
        fireEvent.click(sendButton)

        await waitFor(() => {
            expect(mockServices.chatMessages.send).toHaveBeenCalledWith({
                text: 'updated message',
                sessionId: 'test-session-1',
                editMessageId: 'u1',
                skillReferences: [],
            })
        })
    })

    it('renders Bot session replies in left-aligned bubbles and hides assistant-message-actions', () => {
        mockSessions = [
            {
                id: 'bot-session-1',
                botId: 'bot-1',
                title: 'Release Monitor',
                pinned: false,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            },
        ]
        mockMessages = [
            {
                kind: 'message',
                id: 'u1',
                sessionId: 'bot-session-1',
                role: 'user',
                content: 'How is the build?',
                parts: [{ type: 'text', text: 'How is the build?' }],
                createdAt: 100,
            } as any,
            {
                kind: 'message',
                id: 'a1',
                sessionId: 'bot-session-1',
                role: 'assistant',
                content: 'All CI jobs are green.',
                parts: [{ type: 'text', text: 'All CI jobs are green.' }],
                status: 'done',
                createdAt: 105,
                completedAt: 110,
            } as any,
        ]

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="bot-session-1" />
            </HostServicesProvider>,
        )

        expect(screen.getByTestId('user-message-bubble')).toHaveTextContent('How is the build?')
        expect(screen.getByTestId('bot-message-bubble')).toHaveTextContent('All CI jobs are green.')
        expect(screen.queryByTestId('assistant-message-actions')).not.toBeInTheDocument()
    })

    it('keeps active waiting indicator visible during a normal user turn even after an internal [System notice] entry is appended', () => {
        mockAgentRunState = { isStreaming: true, activeRunId: 'run-notice-1' }
        mockSessions = [
            {
                id: 'normal-session-1',
                title: 'Normal Chat',
                pinned: false,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            },
        ]
        mockMessages = [
            {
                kind: 'message',
                id: 'u-visible-1',
                sessionId: 'normal-session-1',
                role: 'user',
                content: 'Run diagnostics',
                parts: [{ type: 'text', text: 'Run diagnostics' }],
                createdAt: 100,
            } as any,
        ]
        mockServices.chatMessages.getEntries = vi.fn(() => [
            {
                id: 'u-visible-1',
                sessionId: 'normal-session-1',
                kind: 'user',
                createdAt: 100,
                content: [{ type: 'text', text: 'Run diagnostics' }],
            },
            {
                id: 'u-prep-notice',
                sessionId: 'normal-session-1',
                kind: 'user',
                visibility: 'internal',
                createdAt: 101,
                content: [{ type: 'text', text: '[System notice] Code Mode unavailable; using direct tools.' }],
            },
        ])

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="normal-session-1" />
            </HostServicesProvider>,
        )

        expect(screen.getByTestId('turn-header')).toBeInTheDocument()
    })

    it('renders queued Bot user messages like normal sent messages and hides message edit while Bot is running', () => {
        mockAgentRunState = { isStreaming: true, activeRunId: 'run-bot-active' }
        mockSessions = [
            {
                id: 'bot-session-queued',
                botId: 'bot-1',
                title: 'Ops Bot',
                pinned: false,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            },
        ]
        mockMessages = [
            {
                kind: 'message',
                id: 'u-bot-sent-1',
                sessionId: 'bot-session-queued',
                role: 'user',
                content: 'Already sent message',
                parts: [{ type: 'text', text: 'Already sent message' }],
                createdAt: 100,
            } as any,
            {
                kind: 'message',
                id: 'u-bot-queued-2',
                sessionId: 'bot-session-queued',
                role: 'user',
                content: 'Queued follow-up message',
                parts: [{ type: 'text', text: 'Queued follow-up message' }],
                createdAt: 110,
                pendingStatus: 'queue',
            } as any,
        ]

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="bot-session-queued" />
            </HostServicesProvider>,
        )

        const bubbles = screen.getAllByTestId('user-message-bubble')
        expect(bubbles).toHaveLength(2)
        // Both already-sent and queued user bubbles share identical className without queued styling
        expect(bubbles[1].className).toBe(bubbles[0].className)
        expect(bubbles[1].className).not.toContain('border-dashed')
        expect(bubbles[1].className).not.toContain('animate-pulse')
        expect(screen.queryByText('Queued')).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /recall/i })).not.toBeInTheDocument()
        // Edit button is suppressed while Bot is actively running so dialog cannot abort it
        expect(screen.queryByRole('button', { name: /^Edit$/i })).not.toBeInTheDocument()
    })

    it('waits for ensureSessionLoaded, flashes unread Bot replies, consumes the reveal request, and records last-read baseline', async () => {
        let pendingReveal: { nonce: number; afterMessageId?: string } | undefined = {
            nonce: 11,
            afterMessageId: 'a-bot-read',
        }
        const sessionListeners = new Set<() => void>()
        const notifySessionListeners = () => {
            for (const listener of sessionListeners) listener()
        }
        let resolveLoad!: () => void
        const loadPromise = new Promise<void>((resolve) => {
            resolveLoad = resolve
        })
        const setLastReadAssistantMessageId = vi.fn()
        const consumeUnreadRevealRequest = vi.fn((_sid: string, nonce: number) => {
            if (pendingReveal?.nonce === nonce) {
                pendingReveal = undefined
                notifySessionListeners()
            }
        })

        mockSessions = [
            {
                id: 'bot-session-unread',
                botId: 'bot-unread-1',
                title: 'Deploy Bot',
                pinned: false,
                createdAt: 100,
                updatedAt: 200,
            },
        ]
        mockMessages = [
            {
                kind: 'message',
                id: 'a-bot-read',
                sessionId: 'bot-session-unread',
                role: 'assistant',
                content: 'Earlier seen message',
                parts: [{ type: 'text', text: 'Earlier seen message' }],
                status: 'done',
                createdAt: 110,
                completedAt: 115,
                turnBoundaryId: 'turn-read',
            } as any,
            {
                kind: 'message',
                id: 'a-bot-unread-new',
                sessionId: 'bot-session-unread',
                role: 'assistant',
                content: 'Brand new Bot alert',
                parts: [{ type: 'text', text: 'Brand new Bot alert' }],
                status: 'done',
                createdAt: 150,
                completedAt: 155,
                turnBoundaryId: 'turn-unread-new',
            } as any,
        ]
        mockServices.sessions.subscribe = (listener: () => void) => {
            sessionListeners.add(listener)
            return () => sessionListeners.delete(listener)
        }
        mockServices.sessions.getUnreadRevealRequest = () => pendingReveal
        mockServices.sessions.consumeUnreadRevealRequest = consumeUnreadRevealRequest
        mockServices.sessions.setLastReadAssistantMessageId = setLastReadAssistantMessageId
        mockServices.chatMessages.ensureSessionLoaded = vi.fn(() => loadPromise)

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="bot-session-unread" />
            </HostServicesProvider>,
        )

        // Before ensureSessionLoaded finishes, reveal is not consumed and baseline is not overwritten
        expect(consumeUnreadRevealRequest).not.toHaveBeenCalled()
        expect(setLastReadAssistantMessageId).not.toHaveBeenCalled()

        await act(async () => {
            resolveLoad()
            await loadPromise
        })

        await waitFor(() => {
            expect(consumeUnreadRevealRequest).toHaveBeenCalledWith('bot-session-unread', 11)
        })
        const bubbles = screen.getAllByTestId('bot-message-bubble')
        expect(bubbles).toHaveLength(2)
        expect(bubbles[0]).not.toHaveClass('animate-bot-unread-flash')
        expect(bubbles[1]).toHaveClass('animate-bot-unread-flash')
        await waitFor(() => {
            expect(setLastReadAssistantMessageId).toHaveBeenCalledWith(
                'bot-session-unread',
                'a-bot-unread-new',
            )
        })
    })

    it('keeps Bot session compaction completely hidden in the background during an active user turn', () => {
        mockAgentRunState = { isStreaming: true, activeRunId: 'run-bot-compact' }
        mockSessions = [
            {
                id: 'bot-session-compact',
                botId: 'bot-compact-1',
                title: 'Ops Bot',
                pinned: false,
                createdAt: 100,
                updatedAt: 200,
            },
        ]
        mockMessages = [
            {
                kind: 'message',
                id: 'u-bot-compact-1',
                sessionId: 'bot-session-compact',
                role: 'user',
                content: 'Inspect long logs',
                parts: [{ type: 'text', text: 'Inspect long logs' }],
                createdAt: 110,
            },
        ]
        mockServices.chatMessages.isCompacting = () => true

        render(
            <HostServicesProvider services={mockServices as any}>
                <ChatView sessionId="bot-session-compact" />
            </HostServicesProvider>,
        )

        expect(screen.queryByTestId('compaction-progress')).not.toBeInTheDocument()
        expect(screen.queryByTestId('compaction-divider')).not.toBeInTheDocument()
        expect(screen.getByTestId('bot-processing-indicator')).toBeInTheDocument()
    })
})
