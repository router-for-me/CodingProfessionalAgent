/**
 * Canonical conversation entries for the standalone agent runtime.
 * These are the single source of truth for session history.
 */

import type {
    AssistantEntry,
    CompactionEntry,
    ContentBlock,
    ConversationEntry,
    EntryBase,
    EntryStatus,
    StopReason,
    ToolResultContentBlock,
    ToolResultEntry,
    Usage,
    UserEntry,
    UserPendingStatus,
    MemoryCitation,
    MemoryCitationEntry,
} from '@cpa/plugin-api'

export type {
    AssistantEntry,
    CompactionEntry,
    ContentBlock,
    ConversationEntry,
    EntryBase,
    EntryStatus,
    StopReason,
    ToolResultContentBlock,
    ToolResultEntry,
    Usage,
    UserEntry,
    UserPendingStatus,
    MemoryCitation,
    MemoryCitationEntry,
}

/** Display tool status kept compatible with current ToolCard expectations. */
export type DisplayToolStatus =
    | 'queued'
    | 'running'
    | 'awaiting_approval'
    | 'done'
    | 'rejected'
    | 'error'
    | 'aborted'

/** Canonical tool-result image block projected onto a tool_call card. */
export interface DisplayToolResultImage {
    data: string
    mimeType: string
}

/** Canonical image block attached to a user prompt (base64 data without a data-url prefix). */
export interface DisplayMessageImage {
    data: string
    mimeType: string
}

export type DisplayMessagePart =
    | { type: 'text'; text: string }
    | { type: 'thinking'; thinking: string }
    | {
          type: 'tool_call'
          id: string
          name: string
          args: Record<string, unknown>
          status: DisplayToolStatus
          result?: string
          details?: Record<string, unknown>
          isError?: boolean
          /** Wall-clock execution duration in milliseconds from canonical ToolResultEntry. */
          durationMs?: number
          /** Defensive copies of ToolResult image blocks (never dropped). */
          resultImages?: DisplayToolResultImage[]
      }

export interface DisplayChatMessage {
    kind: 'message'
    id: string
    sessionId: string
    role: 'user' | 'assistant'
    content: string
    skillReferences?: { start: number; name: string }[]
    /** Images sent with a user prompt, in prompt order. */
    images?: DisplayMessageImage[]
    parts?: DisplayMessagePart[]
    status?: EntryStatus
    pendingStatus?: UserPendingStatus
    errorMessage?: string
    createdAt: number
    completedAt?: number
    /** Unaggregated assistant generation completion timestamp from canonical AssistantEntry.completedAt. */
    assistantCompletedAt?: number
    pausedMs?: number
    citations?: MemoryCitation
    /** Optional boundary identifier separating turns whose triggering user entry was hidden. */
    turnBoundaryId?: string
}

export interface DisplayCompaction {
    kind: 'compaction'
    id: string
    sessionId: string
    createdAt: number
    firstKeptEntryId?: string
}

/** UI-consumable projection of canonical conversation entries. */
export type DisplayMessage = DisplayChatMessage | DisplayCompaction
