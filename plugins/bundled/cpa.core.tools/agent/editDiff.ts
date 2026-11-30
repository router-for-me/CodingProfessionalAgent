/**
 * Browser-safe exact/fuzzy multi-edit + diff helpers.
 * Algorithm semantics ported independently (no Pi runtime / Node fs/path/Buffer).
 */

import * as Diff from 'diff'

export type TextEdit = {
    oldText: string
    newText: string
    lineHint?: number
}

export type FuzzyFindResult = {
    found: boolean
    index: number
    matchLength: number
    usedFuzzyMatch: boolean
    contentForReplacement: string
}

export type ApplyEditsResult = {
    baseContent: string
    newContent: string
}

export type DiffStringResult = {
    diff: string
    firstChangedLine?: number
}

export type Replacement = {
    matchIndex: number
    matchLength: number
    newText: string
}

export type MatchedEdits = {
    usedFuzzyMatch: boolean
    replacementBaseContent: string
    replacements: readonly Replacement[]
}

type MatchedEdit = Replacement & {
    editIndex: number
}

export function detectLineEnding(content: string): '\n' | '\r\n' {
    const crlfIdx = content.indexOf('\r\n')
    const lfIdx = content.indexOf('\n')
    if (lfIdx === -1) {
        return '\n'
    }
    if (crlfIdx === -1) {
        return '\n'
    }
    return crlfIdx < lfIdx ? '\r\n' : '\n'
}

export function normalizeToLF(text: string): string {
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

export function restoreLineEndings(text: string, ending: '\n' | '\r\n'): string {
    return ending === '\r\n' ? text.replace(/\n/g, '\r\n') : text
}

/**
 * Normalize text for fuzzy matching:
 * NFKC, trim trailing whitespace per line, map smart quotes/dashes/spaces.
 */
export function normalizeForFuzzyMatch(text: string): string {
    return (
        text
            .normalize('NFKC')
            .split('\n')
            .map((line) => line.trimEnd())
            .join('\n')
            // Smart single quotes → '
            .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
            // Smart double quotes → "
            .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
            // Various dashes/hyphens → -
            .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
            // Special spaces → regular space
            .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')
    )
}

export function fuzzyFindText(content: string, oldText: string): FuzzyFindResult {
    const exactIndex = content.indexOf(oldText)
    if (exactIndex !== -1) {
        return {
            found: true,
            index: exactIndex,
            matchLength: oldText.length,
            usedFuzzyMatch: false,
            contentForReplacement: content,
        }
    }

    const fuzzyContent = normalizeForFuzzyMatch(content)
    const fuzzyOldText = normalizeForFuzzyMatch(oldText)
    if (fuzzyOldText.length === 0) {
        return {
            found: false,
            index: -1,
            matchLength: 0,
            usedFuzzyMatch: false,
            contentForReplacement: content,
        }
    }
    const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText)
    if (fuzzyIndex === -1) {
        return {
            found: false,
            index: -1,
            matchLength: 0,
            usedFuzzyMatch: false,
            contentForReplacement: content,
        }
    }

    return {
        found: true,
        index: fuzzyIndex,
        matchLength: fuzzyOldText.length,
        usedFuzzyMatch: true,
        contentForReplacement: fuzzyContent,
    }
}

/** Split LF content into lines that retain their trailing `\n` when present. */
function splitLinesWithEndings(content: string): string[] {
    return content.match(/[^\n]*\n|[^\n]+/g) ?? []
}

/**
 * Split mixed-EOL content into logical lines, preserving each line's original
 * ending bytes (`\n`, `\r\n`, `\r`, or empty for a final line without newline).
 */
export function splitLogicalLines(
    content: string,
): Array<{ text: string; ending: '' | '\n' | '\r\n' | '\r' }> {
    const lines: Array<{ text: string; ending: '' | '\n' | '\r\n' | '\r' }> = []
    let start = 0
    let i = 0
    while (i < content.length) {
        const ch = content[i]
        if (ch === '\r' && content[i + 1] === '\n') {
            lines.push({ text: content.slice(start, i), ending: '\r\n' })
            i += 2
            start = i
            continue
        }
        if (ch === '\n') {
            lines.push({ text: content.slice(start, i), ending: '\n' })
            i += 1
            start = i
            continue
        }
        if (ch === '\r') {
            lines.push({ text: content.slice(start, i), ending: '\r' })
            i += 1
            start = i
            continue
        }
        i += 1
    }
    if (start < content.length) {
        lines.push({ text: content.slice(start), ending: '' })
    } else if (content.length === 0) {
        // Empty file: zero lines.
    }
    return lines
}

function getLineSpans(content: string): Array<{ start: number; end: number }> {
    let offset = 0
    return splitLinesWithEndings(content).map((line) => {
        const span = { start: offset, end: offset + line.length }
        offset = span.end
        return span
    })
}

function getReplacementLineRange(
    lines: Array<{ start: number; end: number }>,
    replacement: Replacement,
): { startLine: number; endLine: number } {
    const replacementStart = replacement.matchIndex
    const replacementEnd = replacement.matchIndex + replacement.matchLength
    let startLine = -1
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (replacementStart >= line.start && replacementStart < line.end) {
            startLine = i
            break
        }
    }
    if (startLine === -1) {
        throw new Error('Replacement range is outside the base content.')
    }

    let endLine = startLine
    while (endLine < lines.length && lines[endLine].end < replacementEnd) {
        endLine++
    }
    if (endLine >= lines.length) {
        throw new Error('Replacement range is outside the base content.')
    }
    return { startLine, endLine: endLine + 1 }
}

function applyReplacements(
    content: string,
    replacements: readonly Replacement[],
    offset = 0,
): string {
    let result = content
    for (let i = replacements.length - 1; i >= 0; i--) {
        const replacement = replacements[i]
        const matchIndex = replacement.matchIndex - offset
        result =
            result.substring(0, matchIndex) +
            replacement.newText +
            result.substring(matchIndex + replacement.matchLength)
    }
    return result
}

function groupReplacementsByLines(
    baseLines: Array<{ start: number; end: number }>,
    replacements: readonly Replacement[],
): Array<{ startLine: number; endLine: number; replacements: Replacement[] }> {
    const groups: Array<{
        startLine: number
        endLine: number
        replacements: Replacement[]
    }> = []
    const sortedReplacements = [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)
    for (const replacement of sortedReplacements) {
        const range = getReplacementLineRange(baseLines, replacement)
        const current = groups[groups.length - 1]
        if (current && range.startLine < current.endLine) {
            current.endLine = Math.max(current.endLine, range.endLine)
            current.replacements.push(replacement)
            continue
        }
        groups.push({ ...range, replacements: [replacement] })
    }
    return groups
}

/**
 * Apply replacements matched against `baseContent` to `originalContent` while
 * preserving unchanged line blocks from the original (LF form).
 */
export function applyReplacementsPreservingUnchangedLines(
    originalContent: string,
    baseContent: string,
    replacements: readonly Replacement[],
): string {
    const originalLines = splitLinesWithEndings(originalContent)
    const baseLines = getLineSpans(baseContent)
    if (originalLines.length !== baseLines.length) {
        throw new Error(
            'Cannot preserve unchanged lines because the base content has a different line count.',
        )
    }

    const groups = groupReplacementsByLines(baseLines, replacements)
    let originalLineIndex = 0
    let result = ''
    for (const group of groups) {
        result += originalLines.slice(originalLineIndex, group.startLine).join('')
        const groupStartOffset = baseLines[group.startLine].start
        const groupEndOffset = baseLines[group.endLine - 1].end
        result += applyReplacements(
            baseContent.slice(groupStartOffset, groupEndOffset),
            group.replacements,
            groupStartOffset,
        )
        originalLineIndex = group.endLine
    }
    result += originalLines.slice(originalLineIndex).join('')
    return result
}

/**
 * Apply matched replacements onto the original mixed-EOL content.
 * Untouched lines keep their exact original ending bytes; touched line groups
 * are rebuilt from the match-base slice and only those lines use preferredEnding.
 * Reuses the already-matched replacement ranges (no re-search by text).
 */
export function applyMatchedEditsToOriginalContent(
    originalContent: string,
    matched: MatchedEdits,
    preferredEnding: '\n' | '\r\n',
): string {
    const originalLines = splitLogicalLines(originalContent)
    const baseLines = getLineSpans(matched.replacementBaseContent)
    if (originalLines.length !== baseLines.length) {
        throw new Error(
            'Cannot preserve mixed EOL lines because the base content has a different line count.',
        )
    }

    const groups = groupReplacementsByLines(baseLines, matched.replacements)
    let originalLineIndex = 0
    let result = ''
    for (const group of groups) {
        for (let i = originalLineIndex; i < group.startLine; i++) {
            result += originalLines[i].text + originalLines[i].ending
        }
        const groupStartOffset = baseLines[group.startLine].start
        const groupEndOffset = baseLines[group.endLine - 1].end
        const replaced = applyReplacements(
            matched.replacementBaseContent.slice(groupStartOffset, groupEndOffset),
            group.replacements,
            groupStartOffset,
        )
        // Only touched/new lines adopt the preferred ending style.
        result += restoreLineEndings(replaced, preferredEnding)
        originalLineIndex = group.endLine
    }
    for (let i = originalLineIndex; i < originalLines.length; i++) {
        result += originalLines[i].text + originalLines[i].ending
    }
    return result
}

const MAX_LINE_HINT_DISTANCE = 50
const MAX_PREVIEW_OCCURRENCES = 10
const PREVIEW_CONTEXT_LINES = 2
const MAX_PREVIEW_LINE_LENGTH = 160
const MAX_PREVIEW_SPAN_LINES = 5

type MatchCandidate = {
    matchIndex: number
    matchLength: number
    startLine: number
    endLine: number
    startColumn: number
}

type LineHintResolution =
    | { status: 'resolved'; candidate: MatchCandidate }
    | { status: 'ambiguous'; bestDistance: number }
    | { status: 'too-far'; bestDistance: number }

/**
 * Count occurrences with overlapping matches (advance by 1 after each hit).
 * `aaa` contains two overlapping occurrences of `aa`.
 */
export function countOccurrences(content: string, needle: string): number {
    if (needle.length === 0) {
        return 0
    }
    let count = 0
    let pos = 0
    while (pos <= content.length - needle.length) {
        const idx = content.indexOf(needle, pos)
        if (idx === -1) {
            break
        }
        count++
        pos = idx + 1
    }
    return count
}

type MultiMatchScanResult = {
    totalOccurrences: number
    previewCandidates: MatchCandidate[]
    previewStartLineCounts: Map<number, number>
    lineHintResolution?: LineHintResolution
}

function computeLineDistance(lineHint: number, startLine: number, endLine: number): number {
    if (lineHint >= startLine && lineHint <= endLine) {
        return 0
    }
    return lineHint < startLine ? startLine - lineHint : lineHint - endLine
}

/**
 * Stream all overlapping matches of `needle` in O(1) extra memory and O(N) time:
 * - retains only the first MAX_PREVIEW_OCCURRENCES candidates for error previews
 * - tracks per-line counts only for those retained preview lines
 * - computes incremental line numbers via a single forward cursor (no full lineOffsets array)
 * - resolves the closest lineHint candidate online when lineHint is provided
 */
function scanMultipleMatches(
    content: string,
    needle: string,
    firstMatchIndex: number,
    lineHint?: number,
): MultiMatchScanResult {
    const matchLength = needle.length
    // Every occurrence matches the exact same needle bytes, so its line span delta is constant.
    let needleLineSpanDelta = 0
    for (let k = 0; k < matchLength - 1; k++) {
        if (needle.charCodeAt(k) === 10) {
            needleLineSpanDelta++
        }
    }

    const previewCandidates: MatchCandidate[] = []
    const previewStartLineCounts = new Map<number, number>()

    let totalOccurrences = 0
    let currentLine = 1
    let currentLineStart = 0
    let nextNewlineOffset = content.indexOf('\n', 0)
    let lastPreviewLine = -1
    let pastLastPreviewLine = false

    let bestDistance = Number.POSITIVE_INFINITY
    let bestCandidate: MatchCandidate | undefined
    let bestCount = 0

    const advanceToOffset = (targetOffset: number): void => {
        while (nextNewlineOffset !== -1 && nextNewlineOffset < targetOffset) {
            currentLine++
            currentLineStart = nextNewlineOffset + 1
            nextNewlineOffset = content.indexOf('\n', currentLineStart)
        }
    }

    let idx = firstMatchIndex
    while (idx !== -1) {
        totalOccurrences++
        const needPreview = previewCandidates.length < MAX_PREVIEW_OCCURRENCES
        const needLineTracking =
            needPreview || lineHint !== undefined || !pastLastPreviewLine

        if (needLineTracking) {
            advanceToOffset(idx)
            const startLine = currentLine
            const endLine = startLine + needleLineSpanDelta

            if (needPreview) {
                const candidate: MatchCandidate = {
                    matchIndex: idx,
                    matchLength,
                    startLine,
                    endLine,
                    startColumn: idx - currentLineStart + 1,
                }
                previewCandidates.push(candidate)
                previewStartLineCounts.set(
                    startLine,
                    (previewStartLineCounts.get(startLine) ?? 0) + 1,
                )
                lastPreviewLine = startLine
            } else if (startLine === lastPreviewLine) {
                const updatedCount = (previewStartLineCounts.get(startLine) ?? 0) + 1
                previewStartLineCounts.set(startLine, updatedCount)
                if (updatedCount >= 2) {
                    // Already know multiple occurrences share lastPreviewLine; stop tracking
                    // unless lineHint still needs per-match line numbers.
                    pastLastPreviewLine = true
                }
            } else {
                pastLastPreviewLine = true
            }

            if (lineHint !== undefined) {
                const distance = computeLineDistance(lineHint, startLine, endLine)
                if (distance < bestDistance) {
                    bestDistance = distance
                    bestCandidate = {
                        matchIndex: idx,
                        matchLength,
                        startLine,
                        endLine,
                        startColumn: idx - currentLineStart + 1,
                    }
                    bestCount = 1
                } else if (distance === bestDistance) {
                    bestCount++
                }
            }
        }

        const nextPos = idx + 1
        if (nextPos > content.length - matchLength) {
            break
        }
        idx = content.indexOf(needle, nextPos)
    }

    let lineHintResolution: LineHintResolution | undefined
    if (lineHint !== undefined) {
        if (bestDistance > MAX_LINE_HINT_DISTANCE) {
            lineHintResolution = { status: 'too-far', bestDistance }
        } else if (bestCount > 1 || !bestCandidate) {
            lineHintResolution = { status: 'ambiguous', bestDistance }
        } else {
            lineHintResolution = { status: 'resolved', candidate: bestCandidate }
        }
    }

    return {
        totalOccurrences,
        previewCandidates,
        previewStartLineCounts,
        lineHintResolution,
    }
}

/**
 * Extract only the lines covered by the <= MAX_PREVIEW_OCCURRENCES preview ranges
 * without splitting the entire file into an unbounded array.
 */
function extractPreviewLines(
    normalizedContent: string,
    ranges: ReadonlyArray<{ start: number; end: number }>,
): { linesByNumber: Map<number, string>; maxLineNumber: number } {
    const linesByNumber = new Map<number, string>()
    let maxNeededLine = 0
    for (const range of ranges) {
        if (range.end > maxNeededLine) {
            maxNeededLine = range.end
        }
    }
    if (maxNeededLine === 0 || normalizedContent.length === 0) {
        return { linesByNumber, maxLineNumber: 0 }
    }

    let pos = 0
    let lineNum = 0
    while (pos < normalizedContent.length && lineNum < maxNeededLine) {
        lineNum++
        const nl = normalizedContent.indexOf('\n', pos)
        const lineEnd = nl === -1 ? normalizedContent.length : nl
        for (const range of ranges) {
            if (lineNum >= range.start && lineNum <= range.end) {
                linesByNumber.set(lineNum, normalizedContent.slice(pos, lineEnd))
                break
            }
        }
        if (nl === -1) {
            break
        }
        pos = nl + 1
    }
    return { linesByNumber, maxLineNumber: lineNum }
}

function truncatePreviewLine(line: string): string {
    if (line.length <= MAX_PREVIEW_LINE_LENGTH) {
        return line
    }
    return `${line.slice(0, MAX_PREVIEW_LINE_LENGTH - 3)}...`
}

function formatMatchPreviews(
    normalizedContent: string,
    previewCandidates: readonly MatchCandidate[],
    totalOccurrences: number,
    startLineCounts: ReadonlyMap<number, number>,
): string {
    const previewPlans = previewCandidates.map((candidate) => {
        const isLongSpan = candidate.endLine - candidate.startLine + 1 > MAX_PREVIEW_SPAN_LINES
        const start = Math.max(1, candidate.startLine - PREVIEW_CONTEXT_LINES)
        const desiredEnd =
            (isLongSpan ? candidate.startLine : candidate.endLine) + PREVIEW_CONTEXT_LINES
        return { candidate, isLongSpan, start, end: desiredEnd }
    })

    const { linesByNumber, maxLineNumber } = extractPreviewLines(normalizedContent, previewPlans)

    const blocks: string[] = []
    for (let i = 0; i < previewPlans.length; i++) {
        const { candidate, isLongSpan, start, end } = previewPlans[i]
        const spanLabel =
            candidate.startLine === candidate.endLine
                ? `line ${candidate.startLine}`
                : `lines ${candidate.startLine}-${candidate.endLine}`
        const colSuffix =
            (startLineCounts.get(candidate.startLine) ?? 0) > 1
                ? `, col ${candidate.startColumn}`
                : ''
        const previewEnd = Math.min(maxLineNumber, end)
        const lineWidth = String(previewEnd).length
        const lines: string[] = [`Match ${i + 1} (${spanLabel}${colSuffix}):`]
        for (let lineNum = start; lineNum <= previewEnd; lineNum++) {
            const isMatchedLine = lineNum >= candidate.startLine && lineNum <= candidate.endLine
            const marker = isMatchedLine ? '>' : ' '
            const paddedLineNum = String(lineNum).padStart(lineWidth, ' ')
            const lineText = truncatePreviewLine(linesByNumber.get(lineNum) ?? '')
            const suffix = lineText.length > 0 ? ` ${lineText}` : ''
            lines.push(`${marker} ${paddedLineNum} |${suffix}`)
        }
        if (isLongSpan && previewEnd < candidate.endLine) {
            lines.push(
                `  ${''.padStart(lineWidth, ' ')} | ... (match continues through line ${candidate.endLine})`,
            )
        }
        blocks.push(lines.join('\n'))
    }

    if (totalOccurrences > MAX_PREVIEW_OCCURRENCES) {
        const remaining = totalOccurrences - MAX_PREVIEW_OCCURRENCES
        blocks.push(`... and ${remaining} more occurrence(s)`)
    }

    return blocks.join('\n\n')
}

function getNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
    if (totalEdits === 1) {
        return new Error(
            `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`,
        )
    }
    return new Error(
        `Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`,
    )
}

function getDuplicateError(
    path: string,
    editIndex: number,
    totalEdits: number,
    normalizedContent: string,
    scan: MultiMatchScanResult,
    lineHintFailure?: {
        lineHint: number
        reason: 'ambiguous' | 'too-far'
        bestDistance: number
    },
): Error {
    const occurrences = scan.totalOccurrences
    const subject = totalEdits === 1 ? 'the text' : `edits[${editIndex}]`
    let detail: string
    if (lineHintFailure?.reason === 'ambiguous') {
        detail = `lineHint=${lineHintFailure.lineHint} is ambiguous (multiple matches are equidistant at distance ${lineHintFailure.bestDistance}). Provide more context or a more specific lineHint to disambiguate.`
    } else if (lineHintFailure?.reason === 'too-far') {
        detail = `lineHint=${lineHintFailure.lineHint} is too far from all matches (closest is ${lineHintFailure.bestDistance} lines away; maximum allowed distance is ${MAX_LINE_HINT_DISTANCE}). Provide more context or an accurate lineHint to disambiguate.`
    } else if (totalEdits === 1) {
        detail = 'The text must be unique. Provide more context or pass lineHint to disambiguate.'
    } else {
        detail = 'Each oldText must be unique. Provide more context or pass lineHint to disambiguate.'
    }
    const previews = formatMatchPreviews(
        normalizedContent,
        scan.previewCandidates,
        scan.totalOccurrences,
        scan.previewStartLineCounts,
    )
    return new Error(
        `Found ${occurrences} occurrences of ${subject} in ${path}. ${detail}\n\n${previews}`,
    )
}

function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
    if (totalEdits === 1) {
        return new Error(`oldText must not be empty in ${path}.`)
    }
    return new Error(`edits[${editIndex}].oldText must not be empty in ${path}.`)
}

function getNoChangeError(path: string, totalEdits: number): Error {
    if (totalEdits === 1) {
        return new Error(
            `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`,
        )
    }
    return new Error(`No changes made to ${path}. The replacements produced identical content.`)
}

/**
 * Match every edit against the same original LF-normalized snapshot.
 * Returns replacement ranges for both the normalized apply path and the
 * mixed-EOL write path (no re-search by text later).
 */
export function matchEditsAgainstContent(
    normalizedContent: string,
    edits: readonly TextEdit[],
    path: string,
): MatchedEdits {
    const normalizedEdits = edits.map((edit) => ({
        oldText: normalizeToLF(edit.oldText),
        newText: normalizeToLF(edit.newText),
        lineHint: edit.lineHint,
    }))

    for (let i = 0; i < normalizedEdits.length; i++) {
        const edit = normalizedEdits[i]
        if (edit.oldText.length === 0) {
            throw getEmptyOldTextError(path, i, normalizedEdits.length)
        }
        // Reject oldText that collapses to empty under fuzzy normalize so we
        // never perform a zero-length insert via fuzzy matching.
        if (normalizeForFuzzyMatch(edit.oldText) === '') {
            throw getEmptyOldTextError(path, i, normalizedEdits.length)
        }
        if (
            edit.lineHint !== undefined &&
            (typeof edit.lineHint !== 'number' ||
                !Number.isSafeInteger(edit.lineHint) ||
                edit.lineHint < 1)
        ) {
            const field = normalizedEdits.length === 1 ? 'lineHint' : `edits[${i}].lineHint`
            throw new Error(`${field} must be a positive integer`)
        }
    }

    const initialMatches = normalizedEdits.map((edit) =>
        fuzzyFindText(normalizedContent, edit.oldText),
    )
    const usedFuzzyMatch = initialMatches.some((match) => match.usedFuzzyMatch)
    const replacementBaseContent = usedFuzzyMatch
        ? normalizeForFuzzyMatch(normalizedContent)
        : normalizedContent

    const matchedEdits: MatchedEdit[] = []
    for (let i = 0; i < normalizedEdits.length; i++) {
        const edit = normalizedEdits[i]
        const needle = usedFuzzyMatch
            ? normalizeForFuzzyMatch(edit.oldText)
            : edit.oldText
        const firstMatchIndex = replacementBaseContent.indexOf(needle)
        if (firstMatchIndex === -1) {
            throw getNotFoundError(path, i, normalizedEdits.length)
        }

        let matchIndex = firstMatchIndex
        const matchLength = needle.length
        const secondMatchIndex =
            firstMatchIndex + 1 <= replacementBaseContent.length - matchLength
                ? replacementBaseContent.indexOf(needle, firstMatchIndex + 1)
                : -1

        if (secondMatchIndex !== -1) {
            const scan = scanMultipleMatches(
                replacementBaseContent,
                needle,
                firstMatchIndex,
                edit.lineHint,
            )

            if (edit.lineHint !== undefined && scan.lineHintResolution) {
                const resolution = scan.lineHintResolution
                if (resolution.status === 'resolved') {
                    matchIndex = resolution.candidate.matchIndex
                } else {
                    throw getDuplicateError(
                        path,
                        i,
                        normalizedEdits.length,
                        normalizedContent,
                        scan,
                        {
                            lineHint: edit.lineHint,
                            reason: resolution.status,
                            bestDistance: resolution.bestDistance,
                        },
                    )
                }
            } else {
                throw getDuplicateError(
                    path,
                    i,
                    normalizedEdits.length,
                    normalizedContent,
                    scan,
                )
            }
        }

        matchedEdits.push({
            editIndex: i,
            matchIndex,
            matchLength,
            newText: edit.newText,
        })
    }

    matchedEdits.sort((a, b) => a.matchIndex - b.matchIndex)
    for (let i = 1; i < matchedEdits.length; i++) {
        const previous = matchedEdits[i - 1]
        const current = matchedEdits[i]
        if (previous.matchIndex + previous.matchLength > current.matchIndex) {
            throw new Error(
                `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
            )
        }
    }

    // Drop editIndex from the public replacement list (not part of Replacement).
    const replacements: Replacement[] = matchedEdits.map(({ matchIndex, matchLength, newText }) => ({
        matchIndex,
        matchLength,
        newText,
    }))

    return {
        usedFuzzyMatch,
        replacementBaseContent,
        replacements,
    }
}

/**
 * Apply already-matched replacements onto LF-normalized original content.
 * Public apply result shape stays `{ baseContent, newContent }` only.
 */
export function applyMatchedEditsToNormalizedContent(
    normalizedContent: string,
    matched: MatchedEdits,
): string {
    return matched.usedFuzzyMatch
        ? applyReplacementsPreservingUnchangedLines(
              normalizedContent,
              matched.replacementBaseContent,
              matched.replacements,
          )
        : applyReplacements(matched.replacementBaseContent, matched.replacements)
}

/**
 * Apply one or more exact-text replacements to LF-normalized content.
 *
 * All edits are matched against the same original content. Replacements are
 * then applied in reverse order so offsets remain stable. If any edit needs
 * fuzzy matching, the operation runs in fuzzy-normalized content space and then
 * overlays those line-level changes onto the original content so unchanged line
 * blocks keep their original bytes.
 */
export function applyEditsToNormalizedContent(
    normalizedContent: string,
    edits: readonly TextEdit[],
    path: string,
): ApplyEditsResult {
    const matched = matchEditsAgainstContent(normalizedContent, edits, path)
    const baseContent = normalizedContent
    const newContent = applyMatchedEditsToNormalizedContent(normalizedContent, matched)

    if (baseContent === newContent) {
        throw getNoChangeError(path, edits.length)
    }

    return { baseContent, newContent }
}

/** Generate a standard unified patch without undefined timestamps. */
export function generateUnifiedPatch(
    path: string,
    oldContent: string,
    newContent: string,
    contextLines = 4,
): string {
    return Diff.createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
        context: contextLines,
        headerOptions: Diff.FILE_HEADERS_ONLY,
    })
}

const LINE_DIFF_CACHE_MAX = 2000
const lineDiffCache = new Map<string, { additions: number; deletions: number }>()

/**
 * Compute line-level additions and deletions between oldContent and newContent.
 */
export function computeLineDiffStats(
    oldContent: string,
    newContent: string,
): { additions: number; deletions: number } {
    if (oldContent === newContent) {
        return { additions: 0, deletions: 0 }
    }
    // Fast cache lookup for repeated diff calculations
    const cacheKey = `${oldContent.length}:${newContent.length}:${oldContent}\0${newContent}`
    if (cacheKey.length < 200_000) {
        const cached = lineDiffCache.get(cacheKey)
        if (cached) {
            return cached
        }
    }
    const parts = Diff.diffLines(oldContent, newContent)
    let additions = 0
    let deletions = 0
    for (const part of parts) {
        if (part.added) {
            additions += part.count ?? part.value.split('\n').filter(Boolean).length
        } else if (part.removed) {
            deletions += part.count ?? part.value.split('\n').filter(Boolean).length
        }
    }
    const result = { additions, deletions }
    if (cacheKey.length < 200_000) {
        if (lineDiffCache.size >= LINE_DIFF_CACHE_MAX) {
            const firstKey = lineDiffCache.keys().next().value
            if (firstKey !== undefined) {
                lineDiffCache.delete(firstKey)
            }
        }
        lineDiffCache.set(cacheKey, result)
    }
    return result
}

/**
 * Generate a display-oriented diff string with line numbers and context.
 * Context lines represent the new/current file and use newLineNum.
 * Removed lines keep oldLineNum. Returns firstChangedLine in the new file.
 */
export function generateDiffString(
    oldContent: string,
    newContent: string,
    contextLines = 4,
): DiffStringResult {
    const parts = Diff.diffLines(oldContent, newContent)
    const output: string[] = []
    const oldLines = oldContent.split('\n')
    const newLines = newContent.split('\n')
    const maxLineNum = Math.max(oldLines.length, newLines.length)
    const lineNumWidth = String(maxLineNum).length

    let oldLineNum = 1
    let newLineNum = 1
    let lastWasChange = false
    let firstChangedLine: number | undefined

    for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        const raw = part.value.split('\n')
        if (raw[raw.length - 1] === '') {
            raw.pop()
        }

        if (part.added || part.removed) {
            if (firstChangedLine === undefined) {
                firstChangedLine = newLineNum
            }
            for (const line of raw) {
                if (part.added) {
                    const lineNum = String(newLineNum).padStart(lineNumWidth, ' ')
                    output.push(`+${lineNum} ${line}`)
                    newLineNum++
                } else {
                    const lineNum = String(oldLineNum).padStart(lineNumWidth, ' ')
                    output.push(`-${lineNum} ${line}`)
                    oldLineNum++
                }
            }
            lastWasChange = true
        } else {
            const nextPartIsChange =
                i < parts.length - 1 && (parts[i + 1].added || parts[i + 1].removed)
            const hasLeadingChange = lastWasChange
            const hasTrailingChange = nextPartIsChange

            if (hasLeadingChange && hasTrailingChange) {
                if (raw.length <= contextLines * 2) {
                    for (const line of raw) {
                        // Context = current/new file line numbers.
                        const lineNum = String(newLineNum).padStart(lineNumWidth, ' ')
                        output.push(` ${lineNum} ${line}`)
                        oldLineNum++
                        newLineNum++
                    }
                } else {
                    const leadingLines = raw.slice(0, contextLines)
                    const trailingLines = raw.slice(raw.length - contextLines)
                    const skippedLines = raw.length - leadingLines.length - trailingLines.length
                    for (const line of leadingLines) {
                        const lineNum = String(newLineNum).padStart(lineNumWidth, ' ')
                        output.push(` ${lineNum} ${line}`)
                        oldLineNum++
                        newLineNum++
                    }
                    output.push(` ${''.padStart(lineNumWidth, ' ')} ...`)
                    oldLineNum += skippedLines
                    newLineNum += skippedLines
                    for (const line of trailingLines) {
                        const lineNum = String(newLineNum).padStart(lineNumWidth, ' ')
                        output.push(` ${lineNum} ${line}`)
                        oldLineNum++
                        newLineNum++
                    }
                }
            } else if (hasLeadingChange) {
                const shownLines = raw.slice(0, contextLines)
                const skippedLines = raw.length - shownLines.length
                for (const line of shownLines) {
                    const lineNum = String(newLineNum).padStart(lineNumWidth, ' ')
                    output.push(` ${lineNum} ${line}`)
                    oldLineNum++
                    newLineNum++
                }
                if (skippedLines > 0) {
                    output.push(` ${''.padStart(lineNumWidth, ' ')} ...`)
                    oldLineNum += skippedLines
                    newLineNum += skippedLines
                }
            } else if (hasTrailingChange) {
                const skippedLines = Math.max(0, raw.length - contextLines)
                if (skippedLines > 0) {
                    output.push(` ${''.padStart(lineNumWidth, ' ')} ...`)
                    oldLineNum += skippedLines
                    newLineNum += skippedLines
                }
                for (const line of raw.slice(skippedLines)) {
                    const lineNum = String(newLineNum).padStart(lineNumWidth, ' ')
                    output.push(` ${lineNum} ${line}`)
                    oldLineNum++
                    newLineNum++
                }
            } else {
                oldLineNum += raw.length
                newLineNum += raw.length
            }
            lastWasChange = false
        }
    }

    return { diff: output.join('\n'), firstChangedLine }
}

/** Strip at most one UTF-8 BOM code point from the start of content. */
export function stripBom(content: string): { bom: string; text: string } {
    return content.startsWith('\uFEFF')
        ? { bom: '\uFEFF', text: content.slice(1) }
        : { bom: '', text: content }
}

/** Byte-for-byte equality for snapshot guards (same-size replacements included). */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.byteLength !== b.byteLength) {
        return false
    }
    for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i]) {
            return false
        }
    }
    return true
}
