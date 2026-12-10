export interface LoadMemoryContextOptions {
    localMemoryEnabled?: boolean
    availableToolNames?: readonly string[]
}

export function buildMemoryInstructions(options?: { readOnly?: boolean }): string {
    if (options?.readOnly) {
        return `## Memory

Local memory is enabled in read-only mode. Memories are stored in a local database and identified by numeric ids. Tools: memories_search, memories_read.

Retrieval:
- At the start of each non-trivial task, call \`memories_search\` with keywords for the task topic, technologies, and general user preferences (e.g. \`queries: ["preferences", "conventions", "<topic>"]\`).
- Results contain only ids, titles, and short snippets. Call \`memories_read\` with the relevant ids in a single batch to fetch full content; skip clearly irrelevant ones.
- Skip retrieval only for clearly self-contained trivial requests (current time, simple translation, trivial formatting).
- Apply discovered user preferences, conventions, and prior decisions to your work.

Using memory facts:
- If you rely on a memory-derived fact you did not verify in this turn, say so briefly, and note it may be stale when it is drift-prone.`
    }

    return `## Memory

Local memory is enabled. Memories are stored in a local database and identified by numeric ids. Tools: memories_search, memories_read, memories_add.

Retrieval:
- At the start of each non-trivial task, call \`memories_search\` with keywords for the task topic, technologies, and general user preferences (e.g. \`queries: ["preferences", "conventions", "<topic>"]\`).
- Results contain only ids, titles, and short snippets. Call \`memories_read\` with the relevant ids in a single batch to fetch full content; skip clearly irrelevant ones.
- Skip retrieval only for clearly self-contained trivial requests (current time, simple translation, trivial formatting).
- Apply discovered user preferences, conventions, and prior decisions to your work.

Recording:
- When you complete a task or a non-trivial step, call \`memories_add\` with a short title and a Markdown note summarizing what was done and key decisions.
- Whenever the user expresses a preference or explicit instruction ("always do X", "never do Y"), record it under a \`## User Preferences\` heading.
- Memories are append-only; to update or correct something, add a new memory.

Using memory facts:
- If you rely on a memory-derived fact you did not verify in this turn, say so briefly, and note it may be stale when it is drift-prone.`
}

export function loadMemoryContext(options: LoadMemoryContextOptions = {}): string | null {
    if (options.localMemoryEnabled === false) {
        return null
    }
    if (Array.isArray(options.availableToolNames)) {
        const names = new Set(options.availableToolNames)
        const hasRead = names.has('memories_search') || names.has('memories_read')
        const hasWrite = names.has('memories_add')
        if (!hasRead && !hasWrite) {
            return null
        }
        if (!hasWrite) {
            return buildMemoryInstructions({ readOnly: true })
        }
    }
    return buildMemoryInstructions()
}
