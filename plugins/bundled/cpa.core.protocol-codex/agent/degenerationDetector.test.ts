import { describe, expect, it } from 'vitest'
import {
    DegenerationDetector,
    detectRepetitionLoop,
    isBenignFormattingUnit,
} from './degenerationDetector.js'

describe('degenerationDetector', () => {
    it('detects pathological short-unit repetition loops like `,1;` quickly', () => {
        const detector = new DegenerationDetector()
        const unit = '`,1;'
        let detectedAtChars = -1
        let totalChars = 0

        for (let i = 0; i < 500; i += 1) {
            totalChars += unit.length
            const match = detector.push(unit)
            if (match) {
                detectedAtChars = totalChars
                expect(match.period).toBe(4)
                expect(match.repeats).toBeGreaterThanOrEqual(64)
                break
            }
        }

        expect(detectedAtChars).toBeGreaterThan(0)
        expect(detectedAtChars).toBeLessThanOrEqual(512)
    })

    it('detects repetition loops even when delta boundaries split the repeating unit', () => {
        const detector = new DegenerationDetector()
        const full = '{"source":"const x = 1; ' + '`,1;'.repeat(120)
        let match = null
        // Chunk by 5 chars (coprime to period 4) so every delta splits the unit differently.
        for (let i = 0; i < full.length; i += 5) {
            match = detector.push(full.slice(i, i + 5))
            if (match) break
        }
        expect(match).not.toBeNull()
        expect(match?.period).toBe(4)
    })

    it('detects longer phrase loops up to 64 chars', () => {
        const phrase = 'const repeatedStatement = computeNextValue(item, index);\n'
        expect(phrase.length).toBeLessThanOrEqual(64)
        const text = 'prefix\n' + phrase.repeat(10)
        const match = detectRepetitionLoop(text)
        expect(match).not.toBeNull()
        expect(match?.period).toBe(phrase.length)
        expect(match?.repeats).toBeGreaterThanOrEqual(8)
    })

    it('ignores benign whitespace, JSON-escaped whitespace, dividers, and markdown table separators', () => {
        expect(isBenignFormattingUnit('    ')).toBe(true)
        expect(isBenignFormattingUnit('\\n\\n')).toBe(true)
        expect(isBenignFormattingUnit('\\t\\t')).toBe(true)
        expect(isBenignFormattingUnit('----')).toBe(true)
        expect(isBenignFormattingUnit('====')).toBe(true)
        expect(isBenignFormattingUnit('****')).toBe(true)
        expect(isBenignFormattingUnit('| --- ')).toBe(true)
        expect(isBenignFormattingUnit('| :---: | ---: ')).toBe(true)
        expect(isBenignFormattingUnit('`,1;')).toBe(false)

        const benignSamples = [
            ' '.repeat(600),
            '\t'.repeat(600),
            '\n'.repeat(600),
            '\\n'.repeat(300),
            '\\t'.repeat(300),
            '-'.repeat(600),
            '='.repeat(600),
            '*'.repeat(600),
            '| --- | --- | --- | '.repeat(40),
            '| :--- | :---: | ---: |\\n'.repeat(30),
            '// ' + '='.repeat(400),
        ]

        for (const sample of benignSamples) {
            expect(detectRepetitionLoop(sample)).toBeNull()
        }
    })

    it('does not false-positive on realistic Go, TypeScript, JSON, diffs, or small zero arrays', () => {
        const tsCode = Array.from(
            { length: 60 },
            (_, i) =>
                `export function handler${i}(input: string): string {\n    return input.trim() + '_${i}'\n}\n`,
        ).join('\n')

        const goCode = Array.from(
            { length: 60 },
            (_, i) =>
                `func ProcessItem${i}(ctx context.Context, id int) error {\n\tif id < 0 {\n\t\treturn fmt.Errorf("invalid id %d", id)\n\t}\n\treturn nil\n}\n`,
        ).join('\n')

        const smallZeroArray = 'const matrix = [' + '0, '.repeat(30) + '0]'

        for (const sample of [tsCode, goCode, smallZeroArray]) {
            const detector = new DegenerationDetector()
            for (let i = 0; i < sample.length; i += 32) {
                expect(detector.push(sample.slice(i, i + 32))).toBeNull()
            }
        }
    })

    it('detects degeneration that starts after a long valid prefix', () => {
        const detector = new DegenerationDetector()
        const validPrefix = Array.from(
            { length: 120 },
            (_, i) => `line ${String(i).padStart(4, '0')}: valid payload content here\n`,
        ).join('')

        for (let i = 0; i < validPrefix.length; i += 64) {
            expect(detector.push(validPrefix.slice(i, i + 64))).toBeNull()
        }

        let match = null
        for (let i = 0; i < 200; i += 1) {
            match = detector.push('`,1;')
            if (match) break
        }
        expect(match).not.toBeNull()
        expect(match?.period).toBe(4)
    })

    it('supports minChunks/singleChunkMinRunChars to distinguish streamed text loops from one-shot payloads', () => {
        const detector = new DegenerationDetector({
            minChunks: 4,
            singleChunkMinRunChars: 2048,
        })
        // Single one-shot payload under 2048 chars does not false-trigger.
        expect(detector.push('old answer '.repeat(100))).toBeNull()

        // Incremental streaming loop across >= 4 chunks still triggers within ~256 chars.
        detector.reset()
        let streamedMatch = null
        for (let i = 0; i < 80; i += 1) {
            streamedMatch = detector.push('`,1;')
            if (streamedMatch) break
        }
        expect(streamedMatch).not.toBeNull()
        expect(streamedMatch?.period).toBe(4)
    })

    it('treats rotated escaped whitespace units (\\n, \\t, \\r\\n split on backslash) as benign', () => {
        expect(isBenignFormattingUnit('n\\')).toBe(true)
        expect(isBenignFormattingUnit('t\\')).toBe(true)
        expect(isBenignFormattingUnit('r\\')).toBe(true)
        expect(isBenignFormattingUnit('n\\n\\')).toBe(true)
        expect(isBenignFormattingUnit('r\\n\\')).toBe(true)
        expect(isBenignFormattingUnit('n\\r\\')).toBe(true)
        expect(isBenignFormattingUnit('n  \\')).toBe(true)

        // Non-benign patterns with backslashes must still be rejected.
        expect(isBenignFormattingUnit('\\n\\')).toBe(false)
        expect(isBenignFormattingUnit('\\\\n')).toBe(false)
        expect(isBenignFormattingUnit('   \\')).toBe(false)
        expect(isBenignFormattingUnit('not\\')).toBe(false)
        expect(isBenignFormattingUnit('`,1;')).toBe(false)

        // 140 escaped newlines followed by a trailing backslash split across chunks must NOT trigger.
        const escapedNewlinesWithSplit = '{"content":"' + '\\n'.repeat(140) + '\\'
        expect(detectRepetitionLoop(escapedNewlinesWithSplit)).toBeNull()
        const newlineDetector = new DegenerationDetector()
        for (let i = 0; i < escapedNewlinesWithSplit.length; i += 7) {
            expect(newlineDetector.push(escapedNewlinesWithSplit.slice(i, i + 7))).toBeNull()
        }
        expect(newlineDetector.check()).toBeNull()

        // Rotated \t and \r\n splits across every chunk boundary must also NOT trigger.
        const rotatedSamples = [
            '{"content":"' + '\\t'.repeat(140) + '\\',
            '{"content":"' + '\\r\\n'.repeat(80) + '\\',
            '{"content":"' + '\\r\\n'.repeat(80) + '\\r',
            '{"content":"' + '\\r\\n'.repeat(80) + '\\r\\',
        ]
        for (const sample of rotatedSamples) {
            expect(detectRepetitionLoop(sample)).toBeNull()
            const detector = new DegenerationDetector()
            for (let i = 0; i < sample.length; i += 5) {
                expect(detector.push(sample.slice(i, i + 5))).toBeNull()
            }
            expect(detector.check()).toBeNull()
        }

        // Real pathological loops like `,1; still trigger promptly.
        const loopDetector = new DegenerationDetector()
        let detected = null
        for (let i = 0; i < 120; i += 1) {
            detected = loopDetector.push('`,1;')
            if (detected) break
        }
        expect(detected).not.toBeNull()
        expect(detected?.period).toBe(4)
    })
})
