/**
 * Lightweight sliding-window repetition detector for streaming model outputs.
 * Detects pathological contiguous repetition loops (e.g. "`,1;`,1;`,1;...")
 * while ignoring benign whitespace, JSON-escaped whitespace, and formatting dividers.
 */

export const DEFAULT_MIN_PERIOD = 2
export const DEFAULT_MAX_PERIOD = 64
export const DEFAULT_MIN_RUN_CHARS = 256
export const DEFAULT_MIN_REPEATS = 8
export const DEFAULT_CHECK_STRIDE_CHARS = 64
export const DEFAULT_MAX_WINDOW_CHARS = 2048

export interface DegenerationDetectorOptions {
    minPeriod?: number
    maxPeriod?: number
    minRunChars?: number
    minRepeats?: number
    checkStrideChars?: number
    maxWindowChars?: number
    /** Minimum pushed chunks before using minRunChars (defaults to 1). */
    minChunks?: number
    /** Higher run-length threshold used while pushed chunk count is below minChunks. */
    singleChunkMinRunChars?: number
}

export interface RepetitionLoopMatch {
    period: number
    repeats: number
    runLength: number
    sample: string
}

function isBenignFormattingChar(ch: string): boolean {
    return (
        ch === ' ' ||
        ch === '\t' ||
        ch === '\n' ||
        ch === '\r' ||
        ch === '-' ||
        ch === '=' ||
        ch === '*' ||
        ch === '_' ||
        ch === '~' ||
        ch === '#' ||
        ch === '|' ||
        ch === ':' ||
        ch === '.' ||
        ch === '/' ||
        ch === '+'
    )
}

function isUnrotatedBenignFormattingUnit(text: string): boolean {
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]!
        if (ch === '\\') {
            const next = text[i + 1]
            if (next === 'n' || next === 'r' || next === 't') {
                i += 1
                continue
            }
            return false
        }
        if (!isBenignFormattingChar(ch)) {
            return false
        }
    }
    return true
}

/**
 * Returns true when a repeating unit (or any cyclic rotation of it) consists
 * exclusively of whitespace, JSON-escaped whitespace (\n, \r, \t), or
 * formatting/table separator characters.
 */
export function isBenignFormattingUnit(unit: string): boolean {
    if (unit.length === 0) {
        return true
    }
    if (isUnrotatedBenignFormattingUnit(unit)) {
        return true
    }
    // Rotation-invariant check: a 2-char escaped whitespace token (\n, \r, \t)
    // may be split across the suffix boundary when a delta ends on a backslash.
    if (
        unit.length >= 2 &&
        unit[unit.length - 1] === '\\' &&
        (unit[0] === 'n' || unit[0] === 'r' || unit[0] === 't')
    ) {
        return isUnrotatedBenignFormattingUnit(unit.slice(1, -1))
    }
    return false
}

/**
 * Inspect the suffix of `text` for a contiguous non-benign periodic repetition loop.
 * Uses an O(1) charCodeAt pre-filter per candidate period before scanning backwards,
 * keeping steady-state overhead negligible on normal code/JSON/text streams.
 */
export function detectRepetitionLoop(
    text: string,
    options?: DegenerationDetectorOptions,
): RepetitionLoopMatch | null {
    const minPeriod = options?.minPeriod ?? DEFAULT_MIN_PERIOD
    const maxPeriod = options?.maxPeriod ?? DEFAULT_MAX_PERIOD
    const minRunChars = options?.minRunChars ?? DEFAULT_MIN_RUN_CHARS
    const minRepeats = options?.minRepeats ?? DEFAULT_MIN_REPEATS

    const n = text.length
    if (n < minRunChars) {
        return null
    }

    const maxScan = Math.max(minRunChars, maxPeriod * minRepeats)

    for (let p = minPeriod; p <= maxPeriod; p += 1) {
        const requiredChars = Math.max(minRunChars, p * minRepeats)
        if (n < requiredChars) {
            continue
        }

        // Fast O(1) rejection before scanning backwards.
        const last = text.charCodeAt(n - 1)
        if (
            last !== text.charCodeAt(n - 1 - p) ||
            last !== text.charCodeAt(n - 1 - 2 * p) ||
            text.charCodeAt(n - p) !== text.charCodeAt(n - 2 * p)
        ) {
            continue
        }

        let matched = 0
        const maxMatched = Math.min(n - p, maxScan)
        while (
            matched < maxMatched &&
            text.charCodeAt(n - 1 - matched) === text.charCodeAt(n - 1 - p - matched)
        ) {
            matched += 1
        }

        const totalRunLen = matched + p
        if (totalRunLen < requiredChars) {
            continue
        }

        const repeats = Math.floor(totalRunLen / p)
        if (repeats < minRepeats) {
            continue
        }

        const unit = text.slice(n - p, n)
        if (isBenignFormattingUnit(unit)) {
            continue
        }

        return {
            period: p,
            repeats,
            runLength: totalRunLen,
            sample: unit,
        }
    }

    return null
}

/**
 * Incremental sliding-window detector suitable for per-slot streaming deltas.
 */
export class DegenerationDetector {
    private window = ''
    private charsSinceCheck = 0
    private chunkCount = 0
    private readonly minRunChars: number
    private readonly checkStrideChars: number
    private readonly maxWindowChars: number
    private readonly minChunks: number
    private readonly singleChunkMinRunChars: number
    private readonly options: DegenerationDetectorOptions

    constructor(options: DegenerationDetectorOptions = {}) {
        const minPeriod = options.minPeriod ?? DEFAULT_MIN_PERIOD
        const maxPeriod = options.maxPeriod ?? DEFAULT_MAX_PERIOD
        const minRunChars = options.minRunChars ?? DEFAULT_MIN_RUN_CHARS
        const minRepeats = options.minRepeats ?? DEFAULT_MIN_REPEATS
        const checkStrideChars = options.checkStrideChars ?? DEFAULT_CHECK_STRIDE_CHARS
        const minChunks = Math.max(1, options.minChunks ?? 1)
        const singleChunkMinRunChars = Math.max(
            minRunChars,
            options.singleChunkMinRunChars ?? minRunChars,
        )
        const maxWindowChars = Math.max(
            options.maxWindowChars ?? DEFAULT_MAX_WINDOW_CHARS,
            singleChunkMinRunChars,
            maxPeriod * minRepeats * 2,
        )

        this.minRunChars = minRunChars
        this.checkStrideChars = Math.max(1, checkStrideChars)
        this.maxWindowChars = maxWindowChars
        this.minChunks = minChunks
        this.singleChunkMinRunChars = singleChunkMinRunChars
        this.options = {
            minPeriod,
            maxPeriod,
            minRunChars,
            minRepeats,
        }
    }

    push(chunk: string): RepetitionLoopMatch | null {
        if (!chunk) {
            return null
        }

        this.chunkCount += 1
        this.window += chunk
        if (this.window.length > this.maxWindowChars * 2) {
            this.window = this.window.slice(-this.maxWindowChars)
        }

        const effectiveMinRunChars =
            this.chunkCount >= this.minChunks
                ? this.minRunChars
                : this.singleChunkMinRunChars

        this.charsSinceCheck += chunk.length
        if (
            this.charsSinceCheck < this.checkStrideChars ||
            this.window.length < effectiveMinRunChars
        ) {
            return null
        }

        this.charsSinceCheck = 0
        return detectRepetitionLoop(this.window, {
            ...this.options,
            minRunChars: effectiveMinRunChars,
        })
    }

    /** Force a check on any unexamined tail remaining in the sliding window. */
    check(): RepetitionLoopMatch | null {
        if (this.charsSinceCheck === 0) {
            return null
        }
        const effectiveMinRunChars =
            this.chunkCount >= this.minChunks
                ? this.minRunChars
                : this.singleChunkMinRunChars
        if (this.window.length < effectiveMinRunChars) {
            return null
        }
        this.charsSinceCheck = 0
        return detectRepetitionLoop(this.window, {
            ...this.options,
            minRunChars: effectiveMinRunChars,
        })
    }

    reset(): void {
        this.window = ''
        this.charsSinceCheck = 0
        this.chunkCount = 0
    }
}
